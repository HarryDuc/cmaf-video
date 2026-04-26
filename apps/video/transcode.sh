#!/bin/bash
set -euo pipefail

# ══════════════════════════════════════════════════════════════════════════════
#  S3 output layout
#
#  video/{VIDEO_ID}/
#  ├── source.mp4
#  ├── thumbnail.webp
#  ├── master.m3u8          ← HLS entry point
#  ├── manifest.mpd         ← DASH entry point
#  ├── 360p/
#  │   ├── init.mp4
#  │   ├── playlist.m3u8
#  │   └── seg_00001.m4s … seg_NNNNN.m4s
#  ├── 480p/
#  │   ├── init.mp4
#  │   ├── playlist.m3u8
#  │   └── seg_00001.m4s …
#  ├── 720p/  …
#  └── 1080p/ …
#
# ══════════════════════════════════════════════════════════════════════════════

echo "Starting video transcoding..."
echo "Video URL  : ${VIDEO_URL:-unset}"
echo "AWS Region : ${AWS_REGION:-unset}"
echo "Bucket     : ${AWS_BUCKET_NAME:-unset}"
echo "Video ID   : ${VIDEO_ID:-unset}"

if [[ -z "${VIDEO_URL:-}" || -z "${AWS_REGION:-}" || -z "${AWS_BUCKET_NAME:-}" || -z "${VIDEO_ID:-}" ]]; then
  echo "ERROR: Missing required env vars: VIDEO_URL, AWS_REGION, AWS_BUCKET_NAME, VIDEO_ID"
  exit 1
fi

# ─── Config ───────────────────────────────────────────────────────────────────

HLS_SEGMENT_DURATION_SECONDS="${HLS_SEGMENT_DURATION_SECONDS:-4}"

WORK_DIR="/tmp/work"
OUTPUT_DIR="/tmp/output"
INPUT_PATH="${WORK_DIR}/source.mp4"
TARGET_PREFIX="video/${VIDEO_ID}"   # root prefix in S3

CPU_COUNT="$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)"
FFMPEG_THREADS=$(( CPU_COUNT > 2 ? CPU_COUNT - 1 : CPU_COUNT ))

# label:width:height:video_kbps:maxrate_kbps:bufsize_kbps:audio_kbps
RENDITIONS=(
  "360p:640:360:800:950:1400:96"
  "480p:854:480:1400:1700:2500:128"
  "720p:1280:720:2800:3300:5000:128"
  "1080p:1920:1080:5000:6000:9000:192"
)

mkdir -p "${WORK_DIR}" "${OUTPUT_DIR}"

# ─── Helpers ──────────────────────────────────────────────────────────────────

extract_s3_key() {
  local input="$1"
  if [[ "$input" == s3://* ]]; then
    echo "${input}" | sed 's|s3://[^/]*/||'
    return 0
  fi
  if [[ "$input" == https://*".amazonaws.com/"* ]]; then
    local without_host="${input#*amazonaws.com/}"
    echo "${without_host%%\?*}"
    return 0
  fi
  echo "$input"
}

detect_fps() {
  local fps_raw
  fps_raw="$(ffprobe -v error -select_streams v:0 \
    -show_entries stream=avg_frame_rate \
    -of default=nk=1:nw=1 "${INPUT_PATH}" | head -n 1 || true)"
  if [[ -z "${fps_raw}" || "${fps_raw}" == "0/0" ]]; then
    fps_raw="$(ffprobe -v error -select_streams v:0 \
      -show_entries stream=r_frame_rate \
      -of default=nk=1:nw=1 "${INPUT_PATH}" | head -n 1 || true)"
  fi
  [[ -z "${fps_raw}" ]] && { echo "24"; return 0; }
  if [[ "${fps_raw}" == */* ]]; then
    awk -v r="${fps_raw}" 'BEGIN{split(r,a,"/"); if(a[2]==0){print 24}else{printf "%.3f\n",a[1]/a[2]}}'
    return 0
  fi
  echo "${fps_raw}"
}

# upload_async <label> <local_dir> <s3_prefix>  — runs in background, prints PID
upload_async() {
  local label="$1"
  local local_dir="$2"
  local s3_prefix="$3"
  (
    echo "[upload] ${label} → s3://${AWS_BUCKET_NAME}/${s3_prefix}/"
    aws s3 sync "${local_dir}/" "s3://${AWS_BUCKET_NAME}/${s3_prefix}/" \
      --region "${AWS_REGION}" \
      --storage-class STANDARD \
      --only-show-errors
    echo "[upload] ${label} ✓"
  ) &
  echo $!
}

# ─── Download source ──────────────────────────────────────────────────────────

S3_KEY="$(extract_s3_key "$VIDEO_URL")"
[[ -z "$S3_KEY" ]] && { echo "ERROR: Cannot parse S3 key from VIDEO_URL: $VIDEO_URL"; exit 1; }

echo "Downloading s3://${AWS_BUCKET_NAME}/${S3_KEY} ..."
aws s3 cp "s3://${AWS_BUCKET_NAME}/${S3_KEY}" "${INPUT_PATH}" --region "${AWS_REGION}"

# ─── Probe ────────────────────────────────────────────────────────────────────

FPS="$(detect_fps)"
GOP="$(awk -v fps="${FPS}" -v seg="${HLS_SEGMENT_DURATION_SECONDS}" \
  'BEGIN{g=fps*seg; if(g<1)g=1; printf "%d\n",(g+0.5)}')"
echo "FPS: ${FPS} → GOP: ${GOP} (${HLS_SEGMENT_DURATION_SECONDS}s segments)"

HAS_AUDIO="false"
if ffprobe -v error -select_streams a:0 -show_entries stream=index \
     -of csv=p=0 "${INPUT_PATH}" 2>/dev/null | grep -q .; then
  HAS_AUDIO="true"
fi
echo "Audio: ${HAS_AUDIO} | CPU threads: ${FFMPEG_THREADS}"

# ─── Thumbnail + source ───────────────────────────────────────────────────────

echo "──────────────────────────────────────────"
echo "Creating thumbnail..."
mkdir -p "${OUTPUT_DIR}/assets"
cp "${INPUT_PATH}" "${OUTPUT_DIR}/assets/source.mp4"
ffmpeg -y -threads "${FFMPEG_THREADS}" \
  -ss 00:00:01 -i "${INPUT_PATH}" \
  -frames:v 1 -vf "scale=640:-1" \
  -c:v libwebp "${OUTPUT_DIR}/assets/thumbnail.webp"

UPLOAD_PIDS=()
UPLOAD_PIDS+=( "$(upload_async "assets" "${OUTPUT_DIR}/assets" "${TARGET_PREFIX}")" )

# Keep per-rendition DASH manifests to merge later.
PER_RENDITION_MPDS=()

# ─── Per-rendition: encode → stage → upload (background) ─────────────────────
#
# Each rendition writes into its own folder:
#   /tmp/output/{label}/
#       init.mp4
#       playlist.m3u8
#       seg_00001.m4s … seg_NNNNN.m4s
#
# After encoding, the folder is uploaded to s3://.../video/{id}/{label}/
# and encoding of the next rendition starts immediately (uploads overlap).

for rendition in "${RENDITIONS[@]}"; do
  IFS=":" read -r label width height v_bitrate max_rate buf_size a_bitrate <<< "$rendition"

  STAGE="${OUTPUT_DIR}/${label}"
  mkdir -p "${STAGE}"

  echo "══════════════════════════════════════════"
  echo "Encoding ${label}  (${width}×${height} @ ${v_bitrate}k video / ${a_bitrate}k audio)"
  echo "  init      → ${label}/init.mp4"
  echo "  segments  → ${label}/seg_%05d.m4s"
  echo "  playlist  → ${label}/${label}.m3u8"

  AUDIO_ARGS=()
  if [[ "${HAS_AUDIO}" == "true" ]]; then
    AUDIO_ARGS=(
      -map 0:a:0
      -c:a aac
      -b:a "${a_bitrate}k"
      -ar 48000 -ac 2
    )
  fi

  ffmpeg -y \
    -threads "${FFMPEG_THREADS}" \
    -i "${INPUT_PATH}" \
    -map 0:v:0 \
    -c:v libx264 \
    -profile:v main \
    -preset fast \
    -tune fastdecode \
    -x264-params "ref=2:me=hex:subme=6:trellis=0:8x8dct=0:weightb=0:no-mbtree=1" \
    -sc_threshold 0 \
    -g "${GOP}" \
    -keyint_min "${GOP}" \
    -force_key_frames "expr:gte(t,n_forced*${HLS_SEGMENT_DURATION_SECONDS})" \
    -vf "scale=w=${width}:h=${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2" \
    -b:v "${v_bitrate}k" \
    -maxrate "${max_rate}k" \
    -bufsize "${buf_size}k" \
    "${AUDIO_ARGS[@]}" \
    -seg_duration "${HLS_SEGMENT_DURATION_SECONDS}" \
    -use_template 1 \
    -use_timeline 1 \
    -init_seg_name   "${label}/init.mp4" \
    -media_seg_name  "${label}/seg_\$Number%05d\$.m4s" \
    -hls_playlist 1 \
    -hls_master_name "master_${label}_tmp.m3u8" \
    -adaptation_sets "$(
      [[ "${HAS_AUDIO}" == "true" ]] \
        && echo "id=0,streams=v id=1,streams=a" \
        || echo "id=0,streams=v"
    )" \
    -f dash "${OUTPUT_DIR}/manifest_${label}_tmp.mpd"

  # ffmpeg emits per-rendition HLS as "media_<n>.m3u8" at OUTPUT_DIR root.
  # Move it into the rendition folder and give it a clean name.
  find "${OUTPUT_DIR}" -maxdepth 1 -name "media_*.m3u8" \
    -exec mv {} "${STAGE}/${label}.m3u8" \; 2>/dev/null || true

  # The playlist is now inside /{label}/, so segment URIs must be relative to that folder.
  # ffmpeg writes them as "{label}/seg_00001.m4s" and 'URI="{label}/init.mp4"' — strip the prefix.
  if [[ -f "${STAGE}/${label}.m3u8" ]]; then
    sed -i \
      -e "s|URI=\\\"${label}/|URI=\\\"|g" \
      -e "s|^${label}/||g" \
      "${STAGE}/${label}.m3u8"
  fi

  # Keep per-rendition DASH manifest for later merge; discard per-rendition HLS master.
  rm -f "${OUTPUT_DIR}/master_${label}_tmp.m3u8"
  if [[ -f "${OUTPUT_DIR}/manifest_${label}_tmp.mpd" ]]; then
    PER_RENDITION_MPDS+=( "${OUTPUT_DIR}/manifest_${label}_tmp.mpd" )
  fi

  echo "Encoding ${label} done ✓ — queuing upload to ${TARGET_PREFIX}/${label}/ ..."
  UPLOAD_PIDS+=( "$(upload_async "${label}" "${STAGE}" "${TARGET_PREFIX}/${label}")" )
done

# ─── HLS master playlist ──────────────────────────────────────────────────────
#
# The dash muxer generates a master that points at root-level media_*.m3u8.
# We want a clean layout where master points at per-rendition playlists:
#   {label}/{label}.m3u8
#
echo "══════════════════════════════════════════"
echo "Generating HLS master playlist..."

MASTER_HLS_PATH="${OUTPUT_DIR}/master.m3u8"
{
  echo "#EXTM3U"
  echo "#EXT-X-VERSION:7"
  for rendition in "${RENDITIONS[@]}"; do
    IFS=":" read -r label width height v_bitrate _ _ a_bitrate <<< "$rendition"
    bw_kbps="${v_bitrate}"
    if [[ "${HAS_AUDIO}" == "true" ]]; then
      bw_kbps=$(( v_bitrate + a_bitrate ))
    fi
    bw_bps=$(( bw_kbps * 1000 ))
    echo "#EXT-X-STREAM-INF:BANDWIDTH=${bw_bps},RESOLUTION=${width}x${height}"
    echo "${label}/${label}.m3u8"
    echo ""
  done
} > "${MASTER_HLS_PATH}"

# ─── DASH manifest merge (no extra encoding) ──────────────────────────────────
#
# We already produced DASH segments + a manifest per rendition.
# Merge them into one manifest.mpd without re-encoding (saves CPU and avoids 0..3 folders).
#
echo "══════════════════════════════════════════"
echo "Merging DASH manifests (manifest.mpd)..."

python3 - "${OUTPUT_DIR}/manifest.mpd" "${PER_RENDITION_MPDS[@]}" <<'PY'
import sys
import xml.etree.ElementTree as ET

out_path = sys.argv[1]
inputs = sys.argv[2:]
if not inputs:
    raise SystemExit("No per-rendition MPDs to merge")

def parse(path):
    tree = ET.parse(path)
    root = tree.getroot()
    return tree, root

def ns_uri(tag):
    if tag.startswith("{") and "}" in tag:
        return tag[1:].split("}", 1)[0]
    return ""

tree0, root0 = parse(inputs[0])
ns = ns_uri(root0.tag)
def q(name):
    return f"{{{ns}}}{name}" if ns else name

period0 = root0.find(q("Period"))
if period0 is None:
    raise SystemExit("Invalid MPD: missing Period")

def pick_sets(period):
    video = None
    audio = None
    for aset in period.findall(q("AdaptationSet")):
        mt = (aset.get("mimeType") or "").lower()
        ct = (aset.get("contentType") or "").lower()
        if video is None and ("video" in mt or ct == "video"):
            video = aset
        if audio is None and ("audio" in mt or ct == "audio"):
            audio = aset
    return video, audio

v0, a0 = pick_sets(period0)
if v0 is None:
    raise SystemExit("Invalid MPD: missing video AdaptationSet")

# Create new clean adaptation sets
period0.clear()
period0.attrib.clear()

video_out = ET.Element(v0.tag, v0.attrib)
audio_out = ET.Element(a0.tag, a0.attrib) if a0 is not None else None

def append_reps(src_aset, dst_aset, rep_prefix):
    for rep in src_aset.findall(q("Representation")):
        # clone Representation + children
        rep_new = ET.fromstring(ET.tostring(rep, encoding="utf-8"))
        rep_id = rep_new.get("id") or ""
        rep_new.set("id", f"{rep_prefix}-{rep_id}" if rep_id else rep_prefix)
        dst_aset.append(rep_new)
    # Keep SegmentTemplate/SegmentList if present at AdaptationSet level
    for child_name in ("SegmentTemplate", "SegmentList", "BaseURL"):
        child = src_aset.find(q(child_name))
        if child is not None and dst_aset.find(q(child_name)) is None:
            dst_aset.insert(0, ET.fromstring(ET.tostring(child, encoding="utf-8")))

for idx, mpd_path in enumerate(inputs):
    _, r = parse(mpd_path)
    p = r.find(q("Period"))
    if p is None:
        continue
    v, a = pick_sets(p)
    if v is None:
        continue
    append_reps(v, video_out, f"v{idx}")
    if audio_out is not None and a is not None:
        append_reps(a, audio_out, f"a{idx}")

period0.append(video_out)
if audio_out is not None:
    period0.append(audio_out)

tree0.write(out_path, encoding="utf-8", xml_declaration=True)
PY

# Collect only the manifest files (segments already uploaded)
MANIFEST_STAGE="${OUTPUT_DIR}/manifests"
mkdir -p "${MANIFEST_STAGE}"
mv "${OUTPUT_DIR}/manifest.mpd" "${MANIFEST_STAGE}/"
mv "${MASTER_HLS_PATH}" "${MANIFEST_STAGE}/master.m3u8"

UPLOAD_PIDS+=( "$(upload_async "manifests" "${MANIFEST_STAGE}" "${TARGET_PREFIX}")" )

# ─── Wait for all uploads ─────────────────────────────────────────────────────

echo "══════════════════════════════════════════"
echo "Waiting for all background uploads to complete..."
FAILED=0
for pid in "${UPLOAD_PIDS[@]}"; do
  if ! wait "${pid}"; then
    echo "WARNING: upload PID ${pid} failed"
    FAILED=$(( FAILED + 1 ))
  fi
done

[[ "${FAILED}" -gt 0 ]] && { echo "ERROR: ${FAILED} upload(s) failed."; exit 1; }

# ─── Done ─────────────────────────────────────────────────────────────────────

echo ""
echo "══════════════════════════════════════════"
echo "Transcoding complete!  S3 layout:"
echo ""
echo "  s3://${AWS_BUCKET_NAME}/${TARGET_PREFIX}/"
echo "  ├── source.mp4"
echo "  ├── thumbnail.webp"
echo "  ├── master.m3u8"
echo "  ├── manifest.mpd"
for rendition in "${RENDITIONS[@]}"; do
  IFS=":" read -r label _ <<< "$rendition"
  echo "  ├── ${label}/"
  echo "  │   ├── init.mp4"
  echo "  │   ├── playlist.m3u8"
  echo "  │   └── seg_*.m4s"
done
echo ""
echo "HLS  : https://${AWS_BUCKET_NAME}.s3.${AWS_REGION}.amazonaws.com/${TARGET_PREFIX}/master.m3u8"
echo "DASH : https://${AWS_BUCKET_NAME}.s3.${AWS_REGION}.amazonaws.com/${TARGET_PREFIX}/manifest.mpd"