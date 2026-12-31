let hlsModulePromise = null;
let nativeHlsPreferred = null;

export const MAX_FATAL_RETRIES = 3;

/**
 * Returns true ONLY when the browser supports native HLS AND lacks MediaSource
 * (e.g., iOS Safari). Browsers with MSE (Chrome/Edge/Firefox, including modern
 * Chromium builds that report "maybe" for application/vnd.apple.mpegurl) should
 * use hls.js so pauseBuffering() strictly caps speculative staging to seg_000.m4s
 * without duplicate fetches or internal aborts.
 */
export function prefersNativeHls() {
  if (nativeHlsPreferred !== null) return nativeHlsPreferred;
  if (typeof document === "undefined" || typeof window === "undefined") return false;

  const probe = document.createElement("video");
  const canPlayNative = Boolean(probe.canPlayType("application/vnd.apple.mpegurl"));
  if (!canPlayNative) {
    nativeHlsPreferred = false;
    return false;
  }

  const ms = window.MediaSource || window.ManagedMediaSource;
  const hasMse = Boolean(
    ms &&
      typeof ms.isTypeSupported === "function" &&
      ms.isTypeSupported('video/mp4; codecs="avc1.42E01E"')
  );

  nativeHlsPreferred = !hasMse;
  return nativeHlsPreferred;
}

export function loadHls() {
  if (!hlsModulePromise) {
    hlsModulePromise = import("hls.js/dist/hls.light.min.mjs")
      .then((m) => m.default || m)
      .catch((err) => {
        // Clear rejected promise so subsequent mounts can retry cleanly
        hlsModulePromise = null;
        throw err;
      });
  }
  return hlsModulePromise;
}

/**
 * Begin warming the dynamic hls.js chunk early on MSE-capable browsers
 * so the landing route doesn't wait for React mount to start fetching it.
 */
export function warmHlsLibrary() {
  if (typeof window === "undefined" || prefersNativeHls()) return;
  loadHls().catch(() => {});
}

export function isConstrainedNetwork() {
  const conn = typeof navigator !== "undefined" ? navigator.connection : null;
  if (!conn) return false;
  return Boolean(conn.saveData || conn.effectiveType === "slow-2g" || conn.effectiveType === "2g");
}
