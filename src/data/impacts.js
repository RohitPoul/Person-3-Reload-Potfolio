import about1 from "../assets/images/impact/about-1.webp";
import about2 from "../assets/images/impact/about-2.webp";
import resume1 from "../assets/images/impact/resume-1.webp";
import resume2 from "../assets/images/impact/resume-2.webp";
import github1 from "../assets/images/impact/github-1.webp";
import github2 from "../assets/images/impact/github-2.webp";
import sideproj1 from "../assets/images/impact/sideproj-1.webp";
import sideproj2 from "../assets/images/impact/sideproj-2.webp";
import socials1 from "../assets/images/impact/socials-1.webp";
import socials2 from "../assets/images/impact/socials-2.webp";
import { isImageReady, prepareImages } from "./imageCache";

export const IMPACT_FRAMES = {
  about: {
    bg: "#062536",
    origin: "65% 4%",
    f1: about1,
    f2: about2,
  },
  resume: {
    bg: "#1b1e23",
    origin: "66% 72%",
    f1: resume1,
    f2: resume2,
  },
  github: {
    bg: "#260715",
    origin: "65% 4%",
    f1: github1,
    f2: github2,
  },
  sideproj: {
    bg: "#18121c",
    origin: "65% 4%",
    f1: sideproj1,
    f2: sideproj2,
  },
  socials: {
    bg: "#17160b",
    origin: "68% 62%",
    f1: socials1,
    f2: socials2,
  },
};

export function prefersReducedMotion() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function areImpactFramesReady(variant) {
  const entry = IMPACT_FRAMES[variant];
  if (!entry) return false;
  return isImageReady(entry.f1) && isImageReady(entry.f2);
}

/**
 * Preload & GPU-decode both sakuga impact frames.
 * Resolves to true only when both f1 and f2 are decoded and usable.
 * Skips downloads completely when reduced motion is enabled.
 */
export function preloadImpact(variant) {
  if (prefersReducedMotion()) return Promise.resolve(false);
  const entry = IMPACT_FRAMES[variant];
  if (!entry) return Promise.resolve(false);
  return prepareImages([entry.f1, entry.f2]).then((results) =>
    results.length === 2 && results.every((r) => r.ok)
  );
}
