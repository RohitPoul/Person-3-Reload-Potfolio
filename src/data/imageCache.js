/**
 * Shared image preloader & GPU decode cache keyed by resolved URL.
 * - Reuses in-flight decode promises across hover, focus, and click confirmation.
 * - Evicts failed entries so subsequent attempts can retry cleanly.
 * - Falls back to onload + naturalWidth checks when HTMLImageElement.decode is unavailable.
 */
const cache = new Map();

export function prepareImage(url) {
  if (!url) return Promise.resolve({ ok: false, img: null });
  const existing = cache.get(url);
  if (existing) return existing.promise;

  const img = new Image();
  img.decoding = "async";

  const entry = { img, status: "pending", promise: null };

  const loadPromise = new Promise((resolve) => {
    const finish = (ok) => {
      entry.status = ok ? "ready" : "error";
      if (!ok) cache.delete(url);
      resolve({ ok, img: ok ? img : null });
    };

    const runDecode = () => {
      if (typeof img.decode === "function") {
        img.decode()
          .then(() => finish(img.naturalWidth > 0))
          .catch(() => finish(img.complete && img.naturalWidth > 0));
      } else {
        finish(img.complete && img.naturalWidth > 0);
      }
    };

    img.onload = runDecode;
    img.onerror = () => finish(false);
    img.src = url;

    if (img.complete) {
      if (img.naturalWidth > 0) {
        runDecode();
      } else {
        finish(false);
      }
    }
  });

  entry.promise = loadPromise;
  cache.set(url, entry);
  return loadPromise;
}

export function prepareImages(urls) {
  const unique = [...new Set((urls || []).filter(Boolean))];
  if (!unique.length) return Promise.resolve([]);
  return Promise.all(unique.map((u) => prepareImage(u)));
}

export function isImageReady(url) {
  return Boolean(url && cache.get(url)?.status === "ready");
}
