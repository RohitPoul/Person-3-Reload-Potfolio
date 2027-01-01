import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { getRouteMeta } from "../data/routes";
import {
  MAX_FATAL_RETRIES,
  isConstrainedNetwork,
  loadHls,
  prefersNativeHls,
} from "../utils/hlsLoader";
import "./BackgroundVideoManager.css";

function createSlotState(index) {
  return {
    index,
    gen: 0,
    routeKey: null,
    src: null,
    mode: "idle", // "idle" | "staging" | "promoting" | "active" | "retiring"
    hls: null,
    ready: false,
    failed: false,
    firstFrameFired: false,
    fatalRetries: 0,
    rvfcHandle: null,
    cleanupListeners: null,
    readyPromise: null,
    resolveReady: null,
  };
}

function raceTimeout(promise, timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, timedOut: true });
    }, timeoutMs);

    promise
      .then((res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      })
      .catch(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, failed: true });
      });
  });
}

/**
 * Double-buffered background video stage mounted persistently above React routes.
 *
 * - Owns strictly 2 <video> elements: one Active (visible) and one Staging (pre-decoding).
 * - Speculative staging loads only init.mp4 + seg_000.m4s paused at t = 0.00s and pauses HLS buffering.
 * - Confirmed navigation transfers ownership of the staged slot without cancelling downloads,
 *   registers requestVideoFrameCallback BEFORE play(), and swaps slots atomically on Frame 0.
 * - Immediately releases the previous slot's hls.js decoder on commit so steady-state runs 1 decoder.
 * - Reserves AVIF posters strictly for playback failure or stall fallback (never shown on normal cuts).
 */
const BackgroundVideoManager = forwardRef(function BackgroundVideoManager(
  { initialRouteKey = "menu", onActiveFirstFrame },
  ref
) {
  const [activeSlotIndex, setActiveSlotIndex] = useState(0);
  const [activeRouteKey, setActiveRouteKey] = useState(initialRouteKey);
  const [slotRoutes, setSlotRoutes] = useState(() => [initialRouteKey, null]);
  const [showPosterFallback, setShowPosterFallback] = useState(false);

  const videoRefs = useRef([null, null]);
  const slotsRef = useRef([createSlotState(0), createSlotState(1)]);
  const activeSlotRef = useRef(0);
  const initialRouteRef = useRef(initialRouteKey);
  const onActiveFirstFrameRef = useRef(onActiveFirstFrame);
  onActiveFirstFrameRef.current = onActiveFirstFrame;

  const unmountedRef = useRef(false);
  const externalSyncIdRef = useRef(0);
  const retiringSlotRef = useRef(null);

  const setSlotRouteState = useCallback((slotIndex, routeKey) => {
    if (unmountedRef.current) return;
    setSlotRoutes((prev) => {
      if (prev[slotIndex] === routeKey) return prev;
      const next = [...prev];
      next[slotIndex] = routeKey;
      return next;
    });
  }, []);

  const cancelSlotRvfc = useCallback((slot) => {
    const video = videoRefs.current[slot.index];
    if (
      slot.rvfcHandle !== null &&
      video &&
      typeof video.cancelVideoFrameCallback === "function"
    ) {
      video.cancelVideoFrameCallback(slot.rvfcHandle);
    }
    slot.rvfcHandle = null;
  }, []);

  const teardownSlot = useCallback(
    (slot) => {
      slot.gen += 1;
      cancelSlotRvfc(slot);

      if (slot.cleanupListeners) {
        slot.cleanupListeners();
        slot.cleanupListeners = null;
      }

      if (slot.resolveReady) {
        const resolve = slot.resolveReady;
        slot.resolveReady = null;
        resolve({ ok: false, cancelled: true });
      }
      slot.readyPromise = null;

      const hadHls = Boolean(slot.hls);
      const hadSource = Boolean(slot.src);

      if (slot.hls) {
        try {
          slot.hls.destroy();
        } catch {
          // ignore destroy errors on already torn-down instances
        }
        slot.hls = null;
      }

      const video = videoRefs.current[slot.index];
      if (video) {
        if (!video.paused) video.pause();
        // hls.destroy() already detaches MediaSource and resets src/load(); only reset native/raw sources here
        if (!hadHls && (hadSource || video.getAttribute("src"))) {
          video.removeAttribute("src");
          video.load();
        }
      }

      slot.routeKey = null;
      slot.src = null;
      slot.mode = "idle";
      slot.ready = false;
      slot.failed = false;
      slot.firstFrameFired = false;
      slot.fatalRetries = 0;

      setSlotRouteState(slot.index, null);
    },
    [cancelSlotRvfc, setSlotRouteState]
  );

  /**
   * Register first-frame observer BEFORE calling play() (W3C rVFC spec order).
   * Falls back to `playing` event ONLY when requestVideoFrameCallback is unavailable.
   */
  const playAndAwaitFrame = useCallback(
    (slot, expectedGen, { timeoutMs = 350, seekToStart = false, onFrame } = {}) => {
      const video = videoRefs.current[slot.index];
      if (!video || slot.gen !== expectedGen) {
        return Promise.resolve({ ok: false, cancelled: true });
      }

      if (seekToStart) {
        const startAt =
          video.buffered && video.buffered.length > 0 && video.buffered.start(0) < 0.25
            ? video.buffered.start(0)
            : 0;
        if (Math.abs(video.currentTime - startAt) > 0.05) {
          try {
            video.currentTime = startAt;
          } catch {
            // ignore seek error
          }
        }
      }

      if (document.hidden) {
        return Promise.resolve({ ok: true, hidden: true });
      }

      cancelSlotRvfc(slot);

      return new Promise((resolve) => {
        let settled = false;
        let timer = null;
        let fallbackCleanup = null;

        const finish = (result) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          fallbackCleanup?.();
          fallbackCleanup = null;
          resolve(result);
        };

        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            cancelSlotRvfc(slot);
            finish({ ok: false, timedOut: true });
          }, timeoutMs);
        }

        if (typeof video.requestVideoFrameCallback === "function") {
          const handle = video.requestVideoFrameCallback((_, metadata) => {
            if (slot.rvfcHandle === handle) slot.rvfcHandle = null;
            if (unmountedRef.current || slot.gen !== expectedGen) {
              finish({ ok: false, cancelled: true });
              return;
            }
            slot.firstFrameFired = true;
            onFrame?.(metadata);
            finish({ ok: true, mediaTime: metadata?.mediaTime ?? video.currentTime });
          });
          slot.rvfcHandle = handle;
        } else {
          // Compatibility fallback only for browsers lacking requestVideoFrameCallback
          const onPlaying = () => {
            if (unmountedRef.current || slot.gen !== expectedGen) {
              finish({ ok: false, cancelled: true });
              return;
            }
            requestAnimationFrame(() => {
              if (unmountedRef.current || slot.gen !== expectedGen) {
                finish({ ok: false, cancelled: true });
                return;
              }
              slot.firstFrameFired = true;
              onFrame?.(null);
              finish({ ok: true, mediaTime: video.currentTime });
            });
          };
          video.addEventListener("playing", onPlaying, { once: true });
          fallbackCleanup = () => video.removeEventListener("playing", onPlaying);
        }

        const p = video.play();
        if (p && typeof p.catch === "function") {
          p.catch(() => {
            cancelSlotRvfc(slot);
            finish({ ok: false, playRejected: true });
          });
        }
      });
    },
    [cancelSlotRvfc]
  );

  const attachSlot = useCallback(
    (slot, routeKey, mode) => {
      const meta = getRouteMeta(routeKey);
      const video = videoRefs.current[slot.index];
      if (!video || !meta?.stream) {
        return Promise.resolve({ ok: false, failed: true });
      }

      teardownSlot(slot);

      const myGen = slot.gen;
      slot.routeKey = routeKey;
      slot.src = meta.stream;
      slot.mode = mode;
      setSlotRouteState(slot.index, routeKey);

      let resolveReady;
      const readyPromise = new Promise((resolve) => {
        resolveReady = resolve;
      });
      slot.readyPromise = readyPromise;
      slot.resolveReady = resolveReady;

      const markReady = () => {
        if (unmountedRef.current || slot.gen !== myGen || slot.ready) return;
        slot.ready = true;
        if (slot.resolveReady) {
          const r = slot.resolveReady;
          slot.resolveReady = null;
          r({ ok: true });
        }
        // Freeze speculative downloads once Frame 0 is buffered & decoded
        if (slot.mode === "staging" && slot.hls) {
          slot.hls.pauseBuffering?.();
        }
        // Belt-and-suspenders: if slot became active before data arrived, start playback now
        if (slot.mode === "active" && !slot.firstFrameFired && video.paused && !document.hidden) {
          startActivePlayback();
        }
      };

      const markFailed = () => {
        if (unmountedRef.current || slot.gen !== myGen || slot.failed) return;
        slot.failed = true;
        if (slot.resolveReady) {
          const r = slot.resolveReady;
          slot.resolveReady = null;
          r({ ok: false, failed: true });
        }
        if (slot.index === activeSlotRef.current) {
          setShowPosterFallback(true);
        }
      };

      const startActivePlayback = () => {
        if (unmountedRef.current || slot.gen !== myGen || slot.mode !== "active") return;
        playAndAwaitFrame(slot, myGen, {
          timeoutMs: 0,
          seekToStart: false,
          onFrame: () => {
            if (slot.index === activeSlotRef.current && !unmountedRef.current) {
              setShowPosterFallback(false);
              onActiveFirstFrameRef.current?.(routeKey);
            }
          },
        });
      };

      const onReadyEvent = () => {
        if (slot.gen !== myGen) return;
        if (video.readyState >= 2) markReady();
      };

      const onNativeMeta = () => {
        if (slot.gen !== myGen) return;
        if (slot.mode === "active") startActivePlayback();
      };

      const onVideoError = () => {
        if (slot.gen !== myGen) return;
        // Ignore stale error events from an emptied src attribute; let hls.js handle MSE errors
        if (slot.hls || !video.getAttribute("src")) return;
        markFailed();
      };

      video.addEventListener("loadeddata", onReadyEvent);
      video.addEventListener("canplay", onReadyEvent);
      video.addEventListener("loadedmetadata", onNativeMeta);
      video.addEventListener("error", onVideoError);

      slot.cleanupListeners = () => {
        video.removeEventListener("loadeddata", onReadyEvent);
        video.removeEventListener("canplay", onReadyEvent);
        video.removeEventListener("loadedmetadata", onNativeMeta);
        video.removeEventListener("error", onVideoError);
      };

      const isHls = meta.stream.endsWith(".m3u8");
      const useNative = isHls && prefersNativeHls();

      if (useNative || !isHls) {
        video.preload = "auto";
        video.src = meta.stream;
        video.load();
        if (slot.mode === "active") {
          startActivePlayback();
        }
      } else {
        loadHls()
          .then((Hls) => {
            if (unmountedRef.current || slot.gen !== myGen) return;
            if (!Hls.isSupported()) {
              video.preload = "auto";
              video.src = meta.stream;
              video.load();
              if (slot.mode === "active") startActivePlayback();
              return;
            }

            const isStagingOnly = slot.mode === "staging";
            const hls = new Hls({
              enableWorker: true,
              lowLatencyMode: false,
              startPosition: 0,
              maxBufferLength: isStagingOnly ? 2 : 4,
              maxMaxBufferLength: isStagingOnly ? 2 : 6,
              backBufferLength: 60,
              startFragPrefetch: !isStagingOnly,
            });

            slot.hls = hls;

            hls.on(Hls.Events.MEDIA_ATTACHED, () => {
              if (unmountedRef.current || slot.gen !== myGen) return;
              hls.loadSource(meta.stream);
            });

            hls.on(Hls.Events.MANIFEST_PARSED, () => {
              if (unmountedRef.current || slot.gen !== myGen) return;
              if (slot.mode === "active") {
                startActivePlayback();
              }
            });

            hls.on(Hls.Events.FRAG_LOADING, (_, data) => {
              if (unmountedRef.current || slot.gen !== myGen) return;
              // Pause buffering while seg_000 is in flight so StreamController's synchronous
              // onFragBuffered -> tick() never queues seg_001+ during speculative staging
              if (slot.mode === "staging" && data?.frag && data.frag.sn !== "initSegment") {
                hls.pauseBuffering?.();
              }
            });

            hls.on(Hls.Events.BUFFER_APPENDED, () => {
              if (unmountedRef.current || slot.gen !== myGen) return;
              if (video.readyState >= 2) markReady();
            });

            hls.on(Hls.Events.FRAG_BUFFERED, () => {
              if (unmountedRef.current || slot.gen !== myGen) return;
              if (slot.mode === "staging") {
                hls.pauseBuffering?.();
              }
              if (video.readyState >= 2) markReady();
            });

            hls.on(Hls.Events.ERROR, (_, data) => {
              if (!data.fatal || unmountedRef.current || slot.gen !== myGen) return;
              const status = data.response?.code;
              const isTerminalHttp = typeof status === "number" && status >= 400 && status < 500;
              const isManifestFatal =
                data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
                data.details === Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT ||
                data.details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR;

              slot.fatalRetries += 1;
              if (isTerminalHttp || isManifestFatal || slot.fatalRetries > MAX_FATAL_RETRIES) {
                try {
                  hls.destroy();
                } catch {
                  // ignore
                }
                if (slot.hls === hls) slot.hls = null;
                markFailed();
                return;
              }
              if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                hls.startLoad();
              } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                hls.recoverMediaError();
              } else {
                try {
                  hls.destroy();
                } catch {
                  // ignore
                }
                if (slot.hls === hls) slot.hls = null;
                markFailed();
              }
            });

            hls.attachMedia(video);
          })
          .catch(() => {
            if (unmountedRef.current || slot.gen !== myGen) return;
            markFailed();
          });
      }

      return readyPromise;
    },
    [playAndAwaitFrame, setSlotRouteState, teardownSlot]
  );

  // Speculatively stage a candidate route into the inactive slot (paused at t = 0.00s)
  const stage = useCallback(
    (routeKey, { force = false } = {}) => {
      if (!routeKey) return;
      if (!force && isConstrainedNetwork()) return;

      const activeSlot = slotsRef.current[activeSlotRef.current];
      const stagingSlot = slotsRef.current[1 - activeSlotRef.current];

      if (activeSlot.routeKey === routeKey && !activeSlot.failed) return;
      // Never interrupt an in-flight confirmed promotion with a stray hover event
      if (stagingSlot.mode === "promoting") return;
      // Already staged or downloading this exact destination (never reuse a retiring old active slot)
      if (
        (stagingSlot.mode === "staging" || stagingSlot.mode === "promoting") &&
        stagingSlot.routeKey === routeKey &&
        !stagingSlot.failed
      ) {
        return;
      }

      attachSlot(stagingSlot, routeKey, "staging");
    },
    [attachSlot]
  );

  // Ensure the confirmed destination is buffered & decoded at Frame 0 on the staging slot
  const prepare = useCallback(
    (routeKey, { timeoutMs = 1800 } = {}) => {
      if (!routeKey) return Promise.resolve({ ok: false });

      const activeSlot = slotsRef.current[activeSlotRef.current];
      const stagingSlot = slotsRef.current[1 - activeSlotRef.current];
      const stagingVideo = videoRefs.current[stagingSlot.index];

      if (activeSlot.routeKey === routeKey && !activeSlot.failed) {
        return Promise.resolve({ ok: true, alreadyActive: true });
      }

      // Transfer ownership if already staging/staged for this destination (zero cancellation!)
      if (
        (stagingSlot.mode === "staging" || stagingSlot.mode === "promoting") &&
        stagingSlot.routeKey === routeKey &&
        !stagingSlot.failed &&
        stagingSlot.readyPromise
      ) {
        stagingSlot.mode = "promoting";
        if (stagingSlot.hls) {
          stagingSlot.hls.config.maxBufferLength = 4;
          stagingSlot.hls.config.maxMaxBufferLength = 6;
          stagingSlot.hls.config.startFragPrefetch = true;
          stagingSlot.hls.resumeBuffering?.();
        }
        if (stagingSlot.ready && stagingVideo && stagingVideo.readyState >= 2) {
          return Promise.resolve({ ok: true });
        }
        return raceTimeout(stagingSlot.readyPromise, timeoutMs);
      }

      // Otherwise cancel only the obsolete staging candidate and load the confirmed target
      const readyPromise = attachSlot(stagingSlot, routeKey, "promoting");
      return raceTimeout(readyPromise, timeoutMs);
    },
    [attachSlot]
  );

  // Start playback from t = 0.00s on the prepared staging slot and resolve on its first real frame
  const startAndWaitFirstFrame = useCallback(
    (routeKey, { timeoutMs = 350 } = {}) => {
      const activeSlot = slotsRef.current[activeSlotRef.current];
      if (activeSlot.routeKey === routeKey && !activeSlot.failed) {
        return Promise.resolve({ ok: true, alreadyActive: true });
      }

      const stagingSlot = slotsRef.current[1 - activeSlotRef.current];
      if (stagingSlot.routeKey !== routeKey || stagingSlot.failed) {
        return Promise.resolve({ ok: false });
      }

      stagingSlot.mode = "promoting";
      if (stagingSlot.hls) {
        stagingSlot.hls.config.maxBufferLength = 4;
        stagingSlot.hls.config.maxMaxBufferLength = 6;
        stagingSlot.hls.config.startFragPrefetch = true;
        stagingSlot.hls.resumeBuffering?.();
      }

      return playAndAwaitFrame(stagingSlot, stagingSlot.gen, {
        timeoutMs,
        seekToStart: true,
      });
    },
    [playAndAwaitFrame]
  );

  // Atomically flip the prepared staging slot to Active and release the previous slot's decoder
  const commit = useCallback(
    (routeKey, { fallbackPoster = false } = {}) => {
      if (unmountedRef.current) return;

      const oldIndex = activeSlotRef.current;
      const nextIndex = 1 - oldIndex;
      const oldSlot = slotsRef.current[oldIndex];
      const nextSlot = slotsRef.current[nextIndex];

      if (oldSlot.routeKey === routeKey && !oldSlot.failed) {
        const activeVideo = videoRefs.current[oldIndex];
        setActiveRouteKey(routeKey);
        setShowPosterFallback(false);
        if (activeVideo && activeVideo.paused && !document.hidden) {
          activeVideo.play().catch(() => {});
        }
        return;
      }

      // Safety net if commit is called for a route not yet on nextSlot
      if (nextSlot.routeKey !== routeKey) {
        attachSlot(nextSlot, routeKey, "active");
      } else {
        nextSlot.mode = "active";
        if (nextSlot.hls) {
          nextSlot.hls.config.maxBufferLength = 4;
          nextSlot.hls.config.maxMaxBufferLength = 6;
          nextSlot.hls.config.startFragPrefetch = true;
          nextSlot.hls.resumeBuffering?.();
        }
        const nextVideo = videoRefs.current[nextIndex];
        const expectedGen = nextSlot.gen;
        if (nextVideo && nextVideo.paused && !document.hidden && !nextSlot.failed) {
          playAndAwaitFrame(nextSlot, expectedGen, {
            timeoutMs: 0,
            seekToStart: false,
            onFrame: () => {
              if (nextSlot.index === activeSlotRef.current && !unmountedRef.current) {
                setShowPosterFallback(false);
                onActiveFirstFrameRef.current?.(routeKey);
              }
            },
          });
        } else if (nextSlot.firstFrameFired) {
          onActiveFirstFrameRef.current?.(routeKey);
        }
      }

      activeSlotRef.current = nextIndex;
      setActiveSlotIndex(nextIndex);
      setActiveRouteKey(routeKey);
      setShowPosterFallback(Boolean(fallbackPoster || nextSlot.failed));

      // Defer old-slot teardown until AFTER React commits & paints the new active slot on top,
      // preventing any single-frame flicker where the outgoing visible video drops to readyState: 0.
      oldSlot.mode = "retiring";
      retiringSlotRef.current = { index: oldIndex, gen: oldSlot.gen };
    },
    [attachSlot, playAndAwaitFrame]
  );

  // Post-commit release of the retired outgoing slot once the new active slot is visibly stacked on top
  useEffect(() => {
    const retiring = retiringSlotRef.current;
    if (!retiring) return undefined;

    let done = false;
    let rafId = 0;
    let fallbackTimer = null;

    const releaseRetired = () => {
      if (done) return;
      done = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      const pending = retiringSlotRef.current;
      if (!pending || pending.index !== retiring.index || pending.gen !== retiring.gen) return;
      retiringSlotRef.current = null;

      const slot = slotsRef.current[pending.index];
      if (
        slot &&
        slot.index !== activeSlotRef.current &&
        slot.mode === "retiring" &&
        slot.gen === pending.gen
      ) {
        teardownSlot(slot);
      }
    };

    // Wait one animation frame after React's DOM commit so the new active layer is painted first;
    // keep a short timer fallback so backgrounded tabs still release decoders promptly.
    rafId = requestAnimationFrame(releaseRetired);
    fallbackTimer = setTimeout(releaseRetired, 120);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (fallbackTimer) clearTimeout(fallbackTimer);
    };
  }, [activeSlotIndex, teardownSlot]);

  // Synchronize external URL changes (browser Back/Forward, manual hash edits)
  const syncExternalRoute = useCallback(
    async (routeKey) => {
      const syncId = ++externalSyncIdRef.current;
      const activeSlot = slotsRef.current[activeSlotRef.current];
      if (activeSlot.routeKey === routeKey && !activeSlot.failed) {
        setActiveRouteKey(routeKey);
        setShowPosterFallback(false);
        return;
      }

      const prep = await prepare(routeKey, { timeoutMs: 900 });
      if (unmountedRef.current || externalSyncIdRef.current !== syncId) return;

      if (prep.ok && !prep.alreadyActive) {
        await startAndWaitFirstFrame(routeKey, { timeoutMs: 300 });
        if (unmountedRef.current || externalSyncIdRef.current !== syncId) return;
      }

      commit(routeKey, { fallbackPoster: Boolean(prep.failed) });
    },
    [commit, prepare, startAndWaitFirstFrame]
  );

  const cancelStaging = useCallback(() => {
    const stagingSlot = slotsRef.current[1 - activeSlotRef.current];
    if (stagingSlot.mode !== "idle") {
      teardownSlot(stagingSlot);
    }
  }, [teardownSlot]);

  const isRouteFirstFrameReady = useCallback((routeKey) => {
    const activeSlot = slotsRef.current[activeSlotRef.current];
    return Boolean(
      activeSlot &&
        activeSlot.routeKey === routeKey &&
        activeSlot.firstFrameFired &&
        !activeSlot.failed
    );
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      stage,
      prepare,
      startAndWaitFirstFrame,
      commit,
      syncExternalRoute,
      cancelStaging,
      isRouteFirstFrameReady,
    }),
    [
      cancelStaging,
      commit,
      isRouteFirstFrameReady,
      prepare,
      stage,
      startAndWaitFirstFrame,
      syncExternalRoute,
    ]
  );

  // Initial cold boot & visibility pause/resume (active slot ONLY)
  useEffect(() => {
    unmountedRef.current = false;
    activeSlotRef.current = 0;

    const bootKey = initialRouteRef.current;
    attachSlot(slotsRef.current[0], bootKey, "active");

    const onVisibility = () => {
      const activeSlot = slotsRef.current[activeSlotRef.current];
      const activeVideo = videoRefs.current[activeSlot.index];
      if (!activeVideo) return;
      if (document.hidden) {
        activeVideo.pause();
      } else if (activeSlot.mode === "active" && !activeSlot.failed) {
        activeVideo.play().catch(() => {});
      }
    };

    document.addEventListener("visibilitychange", onVisibility);

    const slotsSnapshot = slotsRef.current;
    return () => {
      unmountedRef.current = true;
      retiringSlotRef.current = null;
      document.removeEventListener("visibilitychange", onVisibility);
      teardownSlot(slotsSnapshot[0]);
      teardownSlot(slotsSnapshot[1]);
    };
  }, [attachSlot, teardownSlot]);

  const activeMeta = getRouteMeta(activeRouteKey);

  return (
    <div
      className="bgv-stage"
      style={{ background: activeMeta.bg }}
      data-active-route={activeRouteKey}
      data-active-slot={activeSlotIndex}
      aria-hidden="true"
    >
      {[0, 1].map((slotIdx) => {
        const isActive = slotIdx === activeSlotIndex;
        const routeKey = slotRoutes[slotIdx];
        const slotMeta = routeKey ? getRouteMeta(routeKey) : null;
        const slotClass = isActive
          ? "bgv-slot is-active"
          : routeKey
            ? "bgv-slot is-staged"
            : "bgv-slot is-idle";

        return (
          <div
            key={slotIdx}
            className={slotClass}
            data-slot={slotIdx}
            data-route={routeKey || ""}
            style={{ background: slotMeta ? slotMeta.bg : "transparent" }}
          >
            <video
              ref={(el) => {
                videoRefs.current[slotIdx] = el;
              }}
              className="bgv-video"
              loop
              muted
              playsInline
              preload="auto"
            />
          </div>
        );
      })}

      {/* Existing AVIF posters reserved strictly for playback failures / network stalls */}
      {showPosterFallback && activeMeta.poster && (
        <img
          className="bgv-poster-fallback"
          src={activeMeta.poster}
          alt=""
          decoding="async"
        />
      )}
    </div>
  );
});

export default BackgroundVideoManager;
