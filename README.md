# 🎬 CMAF Video Streaming Service

A **production-grade video transcoding pipeline** built with **TurboRepo**, **NestJS**, **React**, **Docker**, and **FFmpeg**.
The system uses **CMAF (Common Media Application Format)** to generate **dual HLS + DASH manifests** from a single encode, enabling adaptive bitrate streaming across all modern devices and browsers.

---

## 🧱 Monorepo Structure (TurboRepo)

```
cmaf-video/
├── apps/
│   ├── backend/        # NestJS REST APIs (Auth, Upload, HLS/DASH Proxy)
│   ├── frontend/       # React app with dash.js & hls.js playback
│   └── video/          # Worker service for CMAF transcoding
│
├── packages/
│   ├── queue/          # BullMQ job queue
│   ├── database/       # Prisma + PostgreSQL
│   ├── types/          # Shared TypeScript types
│   ├── utils/          # S3 utilities
│   ├── eslint-config/  # Shared ESLint config
│   └── typescript-config/  # Shared tsconfig
```

---

## 🛠️ Tech Stack

| Layer         | Tech                                      |
|--------------|-------------------------------------------|
| **Monorepo** | TurboRepo                                 |
| **Backend**  | NestJS, BullMQ, Redis, Prisma             |
| **Frontend** | React + Tailwind + dash.js + hls.js       |
| **Database** | PostgreSQL                                |
| **Storage**  | AWS S3 (input + output)                   |
| **Worker**   | Node.js + Docker + FFmpeg (CMAF encoding) |
| **Streaming**| CMAF (fmp4) with HLS & DASH manifests     |

---

## 🧪 How It Works

> From upload to CMAF streaming — fully automated.

1. **Frontend** uploads video via drag-and-drop interface.
2. **Backend API** receives video → stores on **S3** → enqueues transcoding job in **BullMQ**.
3. **Worker Service** picks the job and:
   - Launches a **Docker container** with FFmpeg.
   - Downloads the raw video from S3.
   - Transcodes to **CMAF format** (fragmented MP4):
     - 4 renditions: **360p, 480p, 720p, 1080p**
     - Generates `init.mp4` + `.m4s` segments per rendition
     - Creates `master.m3u8` (HLS) and `manifest.mpd` (DASH)
   - Uploads all segments and manifests to S3.
   - Logs `HLS_READY:<URL>` to stdout.
4. **Worker** extracts URL from logs → updates database with playback link.
5. **Frontend** plays video using:
   - **DASH** (preferred) via dash.js
   - **HLS** (fallback) via hls.js
   - Adaptive bitrate switching based on network conditions

---

## 📦 CMAF Output Structure

Each video generates a CMAF-compliant folder on S3:

```
video/{VIDEO_ID}/
├── source.mp4              # Original upload
├── thumbnail.webp          # Auto-generated thumbnail
├── master.m3u8             # HLS master playlist
├── manifest.mpd            # DASH manifest
├── 360p/
│   ├── init.mp4            # Initialization segment
│   ├── playlist.m3u8       # Rendition playlist
│   └── seg_*.m4s           # Media segments (4s each)
├── 480p/ ... 720p/ ... 1080p/
```

**Key Features:**
- Single encode, dual manifests (HLS + DASH)
- ISO Base Media File Format (ISOBMFF) compliance
- 4-second segments for low latency
- Adaptive bitrate with 4 quality levels

---

## 🎥 Dockerized CMAF Transcoder

Custom FFmpeg Docker image with CMAF encoding:

```bash
docker run --rm \
  -e INPUT_URL=s3://bucket/video.mp4 \
  -e OUTPUT_BUCKET=my-bucket \
  -e VIDEO_ID=abc123 \
  -e AWS_ACCESS_KEY_ID=... \
  -e AWS_SECRET_ACCESS_KEY=... \
  your-ffmpeg-image
```

**What it does:**
- Downloads source video from S3
- Generates CMAF segments (init.mp4 + .m4s files)
- Creates HLS and DASH manifests
- Uploads all outputs to S3
- Logs shareable URL for tracking

---

## 🎮 Dual-Protocol Playback

The frontend intelligently selects the best streaming protocol:

1. **DASH (Primary)** - Modern browsers with dash.js
   - Lower latency
   - Better ABR algorithms
   - Industry standard for OTT

2. **HLS (Fallback)** - Safari and older browsers with hls.js
   - Native iOS/Safari support
   - Wide compatibility

3. **MP4 (Last Resort)** - Direct file playback

**Adaptive Features:**
- Automatic quality switching based on bandwidth
- Manual quality selection
- Buffer management
- Error recovery and fallback

---

## 🔄 Backend Proxy Architecture

Both HLS and DASH controllers proxy content from S3:

- **HLS Controller** (`/api/hls/*`)
  - Serves `.m3u8` playlists and `.m4s` segments
  - Rewrites URLs to use proxy endpoints
  - MIME types: `application/x-mpegURL`, `video/iso.segment`

- **DASH Controller** (`/api/dash/*`)
  - Serves `.mpd` manifests and `.m4s` segments
  - Rewrites BaseURL in MPD XML
  - MIME type: `application/dash+xml`

**Benefits:**
- CORS handling
- CDN integration ready
- Access control
- Analytics tracking

---

## 💻 Local Dev Setup

```bash
pnpm install
pnpm dev
```

**Prerequisites:**
- Redis (for BullMQ)
- PostgreSQL (for Prisma)
- Docker (for FFmpeg worker)
- AWS credentials (S3 access)

Configure via `.env` files in each app.

---

## 📜 License

MIT © Harry Duc
