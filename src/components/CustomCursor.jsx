import { useEffect, useRef } from "react";
import { prefersReducedMotion } from "../data/impacts";
import "./CustomCursor.css";

const POOL_SIZE = 6;
const TICK_ANGLES = [0, 90, 180, 270];

const INTERACTIVE_SELECTOR =
  'a, button, [role="button"], [role="tab"], [role="slider"], input, select, textarea, .sc-bar, .eq-bar, .p3-row, .clickable';

function isInteractiveTarget(target) {
  return target instanceof Element && Boolean(target.closest(INTERACTIVE_SELECTOR));
}

/**
 * Native OS hardware Persona cursor (styled via CSS cursor: url/image-set for 0 ms latency)
 * paired with a lightweight pooled click burst at the exact click coordinates.
 */
export default function CustomCursor() {
  const poolRefs = useRef([]);
  const poolIdxRef = useRef(0);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;

    const onPointerDown = (e) => {
      if (prefersReducedMotion()) return;
      if (e.button !== undefined && e.button !== 0 && e.pointerType === "mouse") return;

      const idx = poolIdxRef.current % POOL_SIZE;
      poolIdxRef.current += 1;
      const node = poolRefs.current[idx];
      if (!node) return;

      const isHit = isInteractiveTarget(e.target);
      node.classList.remove("is-firing", "is-hit");
      node.style.transform = `translate3d(${e.clientX}px, ${e.clientY}px, 0)`;
      // Force reflow on this single pooled node to restart CSS animations cleanly
      void node.offsetWidth;
      node.classList.add("is-firing");
      if (isHit) node.classList.add("is-hit");
    };

    window.addEventListener("pointerdown", onPointerDown, { passive: true, capture: true });
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, { capture: true });
    };
  }, []);

  return (
    <div className="p3-click-layer" aria-hidden="true">
      {Array.from({ length: POOL_SIZE }, (_, idx) => (
        <div
          key={idx}
          ref={(el) => {
            poolRefs.current[idx] = el;
          }}
          className="p3-click-fx"
        >
          <span className="p3-click-ring" />
          {TICK_ANGLES.map((deg) => (
            <span
              key={deg}
              className="p3-click-tick"
              style={{ "--tick-deg": `${deg}deg` }}
            />
          ))}
        </div>
      ))}
    </div>
  );
}
