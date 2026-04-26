import { useContext, useEffect, useMemo, useState, useRef } from "react";
import {
  Calendar,
  ExternalLink,
  Video,
  Info,
  X,
  FileVideo,
  List,
  LayoutDashboard,
} from "lucide-react";
import { VideoContext } from "@/context/VideoContext";
import { Video as VideoType } from "@repo/types";
import Hls from "hls.js";
import * as dashjs from "dashjs";
import { axiosInstance } from "@/instance/axios.instance";

const VideoLibraryTable = () => {
  const [videos, setVideos] = useState<VideoType[]>([]);
  const videoContext = useContext(VideoContext);
  const [currentVideo, setCurrentVideo] = useState<VideoType | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [detailsModalOpen, setDetailsModalOpen] = useState(false);
  const [playbackType, setPlaybackType] = useState<"dash" | "hls" | "mp4">(
    "mp4"
  );
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const dashRef = useRef<dashjs.MediaPlayerClass | null>(null);
  const [dashFailed, setDashFailed] = useState(false);

  useEffect(() => {
    if (videoContext?.userVideos?.videos) {
      setVideos(videoContext.userVideos.videos);
    }
  }, [videoContext?.userVideos]);

  const hasHlsStream = (video: VideoType) => {
    return video.shareableLink?.includes(".m3u8");
  };

  const hasRawVideo = (video: VideoType) => {
    return !!video.presignedUrl || !!video.rawVideoUrl;
  };

  const dashUrl = useMemo(() => {
    if (!currentVideo?.shareableLink) return null;
    // Storage convention: `.../video/{id}/master.m3u8` + `.../video/{id}/manifest.mpd`
    if (!currentVideo.shareableLink.includes("/master.m3u8")) return null;
    const dashKey = currentVideo.shareableLink
      .split(".amazonaws.com/")[1]
      ?.replace("master.m3u8", "manifest.mpd");
    if (!dashKey) return null;
    // Use backend proxy to avoid S3 403 / CORS issues.
    return `${axiosInstance.defaults.baseURL}/dash/proxy/${dashKey}`;
  }, [currentVideo?.shareableLink]);

  const hlsUrl = useMemo(() => {
    if (!currentVideo) return null;
    if (!hasHlsStream(currentVideo)) return null;
    return currentVideo.hlsPresignedUrl || currentVideo.shareableLink || null;
  }, [currentVideo]);

  // Set up / destroy DASH or HLS instance when modal + source changes
  useEffect(() => {
    if (!modalOpen || !currentVideo) return;

    // Clean up previous HLS instance if it exists
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    // Clean up previous DASH instance if it exists
    if (dashRef.current) {
      try {
        dashRef.current.reset();
      } finally {
        dashRef.current = null;
      }
    }

    if (!videoRef.current) return;

    // DASH first (preferred); fallback to HLS if DASH errors.
    if (playbackType === "dash" && dashUrl) {
      setDashFailed(false);

      const player = dashjs.MediaPlayer().create();
      dashRef.current = player;

      const onDashError = (e: unknown) => {
        console.error("DASH playback error:", e);
        setDashFailed(true);
        if (hlsUrl) setPlaybackType("hls");
        else if (hasRawVideo(currentVideo)) setPlaybackType("mp4");
      };

      // dash.js v4/v5 error event
      player.on(dashjs.MediaPlayer.events.ERROR, onDashError);

      // Attach + autoplay
      player.initialize(videoRef.current, dashUrl, true);

      return () => {
        player.off(dashjs.MediaPlayer.events.ERROR, onDashError);
        player.reset();
        if (dashRef.current === player) dashRef.current = null;
      };
    }

    // HLS fallback
    if (playbackType === "hls" && hlsUrl) {
      if (Hls.isSupported()) {
        const hls = new Hls({
          debug: false,
          enableWorker: true,
          lowLatencyMode: false,
          backBufferLength: 90,

          // Adaptive bitrate settings
          abrEwmaDefaultEstimate: 500000, // Start with 500kbps estimate
          abrEwmaFastLive: 3.0,
          abrEwmaSlowLive: 9.0,
          abrEwmaFastVoD: 3.0,
          abrEwmaSlowVoD: 9.0,
          abrBandWidthFactor: 0.95, // Use 95% of bandwidth
          abrBandWidthUpFactor: 0.7, // Be conservative when upgrading

          // Buffer settings for better adaptation
          maxBufferLength: 30,
          maxMaxBufferLength: 60,
          maxBufferSize: 60 * 1000 * 1000, // 60MB
          maxBufferHole: 0.5,

          // Fragment loading
          fragLoadingTimeOut: 20000,
          fragLoadingMaxRetry: 6,
          fragLoadingRetryDelay: 1000,
          fragLoadingMaxRetryTimeout: 64000,

          // Level switching
          startLevel: -1, // Auto start level
          capLevelToPlayerSize: true, // Don't load higher quality than player size
        });

        hls.loadSource(hlsUrl);
        hls.attachMedia(videoRef.current);

        // Log level switches for debugging
        hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
          console.log(`Quality switched to level ${data.level}`);
        });

        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          console.log(`HLS manifest loaded with ${hls.levels.length} quality levels`);
          if (videoRef.current) {
            videoRef.current.play().catch((error) => {
              console.error("Error auto-playing video:", error);
            });
          }
        });

        hlsRef.current = hls;
      } else if (
        videoRef.current.canPlayType("application/vnd.apple.mpegurl")
      ) {
        // For Safari which has native HLS support
        videoRef.current.src = hlsUrl;
        videoRef.current.addEventListener("loadedmetadata", function () {
          videoRef.current?.play().catch((error) => {
            console.error("Error auto-playing video:", error);
          });
        });
      }
    }

    // Clean up on unmount / type change
    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      if (dashRef.current) {
        dashRef.current.reset();
        dashRef.current = null;
      }
    };
  }, [modalOpen, currentVideo, playbackType, dashUrl, hlsUrl]);

  if (!videoContext) {
    return <div>Loading video context...</div>;
  }

  const formatDate = (dateString: string) => {
    const date = new Date(dateString);
    return date.toLocaleString();
  };

  const openVideoModal = (video: VideoType) => {
    setCurrentVideo(video);
    setDashFailed(false);

    // Prefer DASH (then HLS) for processed streams; otherwise fallback to MP4.
    if (hasHlsStream(video)) setPlaybackType("dash");
    else setPlaybackType("mp4");

    setModalOpen(true);
  };

  const openDetailsModal = (video: VideoType) => {
    setCurrentVideo(video);
    setDetailsModalOpen(true);
  };

  const closeModal = () => {
    setModalOpen(false);
    setCurrentVideo(null);
    setDashFailed(false);
  };

  const closeDetailsModal = () => {
    setDetailsModalOpen(false);
  };

  const openInNewWindow = (videoUrl: string) => {
    window.open(videoUrl, "_blank", "noopener,noreferrer");
  };

  const getStatusStyles = (status: string) => {
    switch (status) {
      case "PROCESSED":
      case "COMPLETED":
        return "bg-green-100 text-green-800";
      case "FAILED":
        return "bg-red-100 text-red-800";
      default:
        return "bg-yellow-100 text-yellow-800";
    }
  };

  return (
    <div className="p-4">
      <div className="overflow-x-auto rounded-lg shadow">
        <table className="w-full text-sm text-left">
          <thead className="text-xs uppercase bg-gray-100">
            <tr>
              <th className="px-6 py-3">Name</th>
              <th className="px-6 py-3">Status</th>
              <th className="px-6 py-3">Uploaded</th>
              <th className="px-6 py-3">Actions</th>
            </tr>
          </thead>
          <tbody>
            {videos.map((video) => (
              <tr key={video.id} className="bg-white border-b hover:bg-gray-50">
                <td className="px-6 py-4 font-medium">{video.name}</td>
                <td className="px-6 py-4">
                  <span
                    className={`px-2 py-1 rounded-full text-xs ${getStatusStyles(video.status)}`}
                  >
                    {video.status}
                  </span>
                </td>
                <td className="px-6 py-4 flex items-center gap-1">
                  <Calendar className="w-4 h-4" />
                  {formatDate(video.uploadedAt)}
                </td>
                <td className="px-6 py-4">
                  <div className="flex space-x-2">
                    <button
                      onClick={() => openVideoModal(video)}
                      className="px-3 py-1 cursor-pointer bg-blue-600 text-white rounded flex items-center gap-1 hover:bg-blue-700"
                      disabled={!hasRawVideo(video) && !hasHlsStream(video)}
                    >
                      <Video className="w-4 h-4" /> Play
                    </button>
                    {hasRawVideo(video) && (
                      <button
                        onClick={() => openInNewWindow(video.presignedUrl || video.rawVideoUrl)}
                        className="px-3 py-1 bg-gray-200 text-gray-700 rounded flex items-center gap-1 hover:bg-gray-300"
                      >
                        <ExternalLink className="w-4 h-4" /> Open
                      </button>
                    )}
                    <button
                      onClick={() => openDetailsModal(video)}
                      className="px-3 py-1 bg-gray-200 text-gray-700 rounded flex items-center gap-1 hover:bg-gray-300"
                    >
                      <Info className="w-4 h-4" /> Details
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Video Player Modal */}
      {modalOpen && currentVideo && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg max-w-4xl w-full max-h-screen overflow-hidden">
            <div className="p-4 flex justify-between items-center border-b">
              <h3 className="font-medium">{currentVideo.name}</h3>
              <div className="flex items-center gap-3">
                {/* Toggle only when multiple sources make sense */}
                {(hasRawVideo(currentVideo) || hasHlsStream(currentVideo)) && (
                  <div className="flex border rounded overflow-hidden text-sm">
                    {hasHlsStream(currentVideo) && (
                      <button
                        onClick={() => setPlaybackType("dash")}
                        className={`px-3 py-1 flex items-center gap-1 ${
                          playbackType === "dash"
                            ? "bg-blue-100 text-blue-800"
                            : "bg-gray-50"
                        }`}
                        title="Preferred: DASH"
                      >
                        <LayoutDashboard className="w-4 h-4" /> DASH
                      </button>
                    )}
                    {hasHlsStream(currentVideo) && (
                      <button
                        onClick={() => setPlaybackType("hls")}
                        className={`px-3 py-1 flex items-center gap-1 ${
                          playbackType === "hls"
                            ? "bg-blue-100 text-blue-800"
                            : "bg-gray-50"
                        }`}
                        title="Fallback: HLS"
                      >
                        <List className="w-4 h-4" /> HLS
                      </button>
                    )}
                    {hasRawVideo(currentVideo) && (
                      <button
                        onClick={() => setPlaybackType("mp4")}
                        className={`px-3 py-1 flex items-center gap-1 ${
                          playbackType === "mp4"
                            ? "bg-blue-100 text-blue-800"
                            : "bg-gray-50"
                        }`}
                      >
                        <FileVideo className="w-4 h-4" /> MP4
                      </button>
                    )}
                  </div>
                )}
                <button
                  onClick={closeModal}
                  className="p-1 cursor-pointer hover:bg-gray-100 rounded"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>
            <div className="p-4 bg-black">
              <video
                ref={videoRef}
                controls
                autoPlay
                className="w-full max-h-96 mx-auto"
                src={
                  playbackType === "mp4"
                    ? currentVideo.presignedUrl || currentVideo.rawVideoUrl
                    : undefined
                }
              >
                Your browser does not support the video tag.
              </video>
            </div>
            <div className="p-4 border-t">
              <p className="text-sm text-gray-600">
                {currentVideo.description || "No description"}
              </p>
              <div className="mt-2 text-xs text-gray-500">
                Uploaded: {formatDate(currentVideo.uploadedAt)}
                {currentVideo.status === "COMPLETED" && (
                  <span className="ml-4 px-2 py-0.5 rounded text-xs bg-green-100 text-green-800">
                    {playbackType === "dash"
                      ? dashFailed
                        ? "DASH failed (fallback)"
                        : "Playing DASH"
                      : playbackType === "hls"
                      ? "Playing HLS Stream"
                      : "Playing MP4"}
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Video Details Modal */}
      {detailsModalOpen && currentVideo && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg max-w-md w-full max-h-screen overflow-hidden">
            <div className="p-4 flex justify-between items-center border-b">
              <h3 className="font-medium">Video Details</h3>
              <button
                onClick={closeDetailsModal}
                className="p-1 cursor-pointer hover:bg-gray-100 rounded"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-4 overflow-y-auto max-h-96">
              <div className="space-y-4">
                <div>
                  <h4 className="text-sm font-medium text-gray-700">Name</h4>
                  <p className="text-gray-600">{currentVideo.name}</p>
                </div>

                <div>
                  <h4 className="text-sm font-medium text-gray-700">
                    Description
                  </h4>
                  <p className="text-gray-600">
                    {currentVideo.description || "No description"}
                  </p>
                </div>

                <div>
                  <h4 className="text-sm font-medium text-gray-700">Status</h4>
                  <span
                    className={`px-2 py-1 inline-block rounded-full text-xs ${getStatusStyles(currentVideo.status)}`}
                  >
                    {currentVideo.status}
                  </span>
                </div>

                <div>
                  <h4 className="text-sm font-medium text-gray-700">
                    Uploaded At
                  </h4>
                  <p className="text-gray-600">
                    {formatDate(currentVideo.uploadedAt)}
                  </p>
                </div>

                {currentVideo.processedAt && (
                  <div>
                    <h4 className="text-sm font-medium text-gray-700">
                      Processed At
                    </h4>
                    <p className="text-gray-600">
                      {formatDate(currentVideo.processedAt)}
                    </p>
                  </div>
                )}

                <div>
                  <h4 className="text-sm font-medium text-gray-700">
                    Video ID
                  </h4>
                  <p className="text-gray-600 font-mono text-xs break-all">
                    {currentVideo.id}
                  </p>
                </div>

                <div>
                  <h4 className="text-sm font-medium text-gray-700">User ID</h4>
                  <p className="text-gray-600 font-mono text-xs break-all">
                    {currentVideo.userId}
                  </p>
                </div>

                <div>
                  <h4 className="text-sm font-medium text-gray-700">
                    Available Formats
                  </h4>
                  <div className="space-y-2 mt-1">
                    {hasRawVideo(currentVideo) ? (
                      <div>
                        <div className="flex items-center gap-2 mb-1">
                          <span className="text-xs bg-blue-100 text-blue-800 px-2 py-0.5 rounded">
                            MP4
                          </span>
                          <span className="text-green-600 text-xs">
                            Available
                          </span>
                        </div>
                        <p className="text-gray-500 text-xs break-all pl-2">
                          {currentVideo.rawVideoUrl}
                        </p>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <span className="text-xs bg-gray-100 text-gray-800 px-2 py-0.5 rounded">
                          MP4
                        </span>
                        <span className="text-gray-500 text-xs">
                          Not available
                        </span>
                      </div>
                    )}

                    {hasHlsStream(currentVideo) ? (
                      <div>
                        <div className="flex items-center gap-2 mb-1">
                          <span className="text-xs bg-green-100 text-green-800 px-2 py-0.5 rounded">
                            HLS
                          </span>
                          <span className="text-green-600 text-xs">
                            Available
                          </span>
                        </div>
                        <p className="text-gray-500 text-xs break-all pl-2">
                          {currentVideo.shareableLink}
                        </p>
                      </div>
                    ) : currentVideo.shareableLink &&
                      !hasHlsStream(currentVideo) ? (
                      <div className="flex items-center gap-2">
                        <span className="text-xs bg-purple-100 text-purple-800 px-2 py-0.5 rounded">
                          Share ID
                        </span>
                        <span className="text-gray-600 text-xs">
                          {currentVideo.shareableLink}
                        </span>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <span className="text-xs bg-gray-100 text-gray-800 px-2 py-0.5 rounded">
                          HLS
                        </span>
                        <span className="text-gray-500 text-xs">
                          Not available
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
            <div className="p-4 bg-gray-50 border-t flex justify-end gap-2">
              {hasRawVideo(currentVideo) && (
                <button
                  onClick={() => {
                    setPlaybackType("mp4");
                    openVideoModal(currentVideo);
                    closeDetailsModal();
                  }}
                  className="px-3 py-1 bg-blue-600 text-white rounded flex items-center gap-1 hover:bg-blue-700"
                >
                  <FileVideo className="w-4 h-4" /> Play MP4
                </button>
              )}
              {hasHlsStream(currentVideo) && (
                <button
                  onClick={() => {
                    setPlaybackType("dash");
                    openVideoModal(currentVideo);
                    closeDetailsModal();
                  }}
                  className="px-3 py-1 bg-green-600 text-white rounded flex items-center gap-1 hover:bg-green-700"
                >
                  <LayoutDashboard className="w-4 h-4" /> Play DASH
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default VideoLibraryTable;
