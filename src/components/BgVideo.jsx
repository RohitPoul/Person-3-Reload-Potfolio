import { memo, useEffect, useRef } from "react";
import {
  MAX_FATAL_RETRIES,
  loadHls,
  prefersNativeHls,
  warmHlsLibrary,
} from "../utils/hlsLoader";

export { warmHlsLibrary };

/**
 * Standalone 1080p CMAF fMP4 HLS background video player.
 * The primary app uses BackgroundVideoManager (double-buffered persistent slots);
 * this component remains available for standalone routes or custom forks.
 */
const BgVideo = memo(function BgVideo({ src, poster, onFirstFrame }) {
  const videoRef = useRef(null);
  const firstFrameCbRef = useRef(onFirstFrame);
  firstFrameCbRef.current = onFirstFrame;

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !src) return undefined;

    let hls = null;
    let cancelled = false;
    let frameReported = false;
    let rvfcHandle = null;
    let fatalRetries = 0;

    const reportFirstFrame = () => {
      if (cancelled || frameReported) return;
      frameReported = true;
      firstFrameCbRef.current?.();
    };

    const hasRvfc = typeof video.requestVideoFrameCallback === "function";

    const onPlayingFallback = () => {
      if (!hasRvfc && video.readyState >= 2) {
        requestAnimationFrame(reportFirstFrame);
      }
    };

    const tryPlay = () => {
      if (cancelled || document.hidden) return;
      if (!frameReported && hasRvfc && rvfcHandle === null) {
        // Register requestVideoFrameCallback BEFORE calling play()
        rvfcHandle = video.requestVideoFrameCallback(() => {
          rvfcHandle = null;
          reportFirstFrame();
        });
      }
      const p = video.play();
      if (p && typeof p.catch === "function") {
        p.catch(() => {});
      }
    };

    const onVisibility = () => {
      if (document.hidden) {
        video.pause();
      } else {
        tryPlay();
      }
    };

    if (!hasRvfc) {
      video.addEventListener("playing", onPlayingFallback);
    }
    document.addEventListener("visibilitychange", onVisibility);

    const isHls = src.endsWith(".m3u8");
    const useNative = isHls && prefersNativeHls();
    const onNativeMeta = () => tryPlay();

    if (useNative) {
      video.src = src;
      video.addEventListener("loadedmetadata", onNativeMeta, { once: true });
      tryPlay();
    } else if (isHls) {
      loadHls()
        .then((Hls) => {
          if (cancelled || !videoRef.current) return;
          if (!Hls.isSupported()) {
            video.src = src;
            tryPlay();
            return;
          }
          hls = new Hls({
            enableWorker: true,
            lowLatencyMode: false,
            startPosition: 0,
            maxBufferLength: 4,
            maxMaxBufferLength: 6,
            backBufferLength: 60,
            startFragPrefetch: true,
          });
          hls.loadSource(src);
          hls.attachMedia(video);
          hls.on(Hls.Events.MANIFEST_PARSED, tryPlay);
          hls.on(Hls.Events.ERROR, (_, data) => {
            if (!data.fatal || cancelled) return;
            const status = data.response?.code;
            const isTerminalHttp = typeof status === "number" && status >= 400 && status < 500;
            const isManifestFatal =
              data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
              data.details === Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT ||
              data.details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR;
            fatalRetries += 1;
            if (isTerminalHttp || isManifestFatal || fatalRetries > MAX_FATAL_RETRIES) {
              hls?.destroy();
              hls = null;
              return;
            }
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
              hls.startLoad();
            } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
              hls.recoverMediaError();
            } else {
              hls.destroy();
              hls = null;
            }
          });
        })
        .catch(() => {});
    } else {
      video.src = src;
      tryPlay();
    }

    return () => {
      cancelled = true;
      if (rvfcHandle !== null && typeof video.cancelVideoFrameCallback === "function") {
        video.cancelVideoFrameCallback(rvfcHandle);
        rvfcHandle = null;
      }
      if (!hasRvfc) {
        video.removeEventListener("playing", onPlayingFallback);
      }
      video.removeEventListener("loadedmetadata", onNativeMeta);
      document.removeEventListener("visibilitychange", onVisibility);
      if (hls) {
        hls.destroy();
        hls = null;
      }
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
  }, [src]);

  return (
    <video
      ref={videoRef}
      poster={poster}
      loop
      muted
      playsInline
    />
  );
});

export default BgVideo;
