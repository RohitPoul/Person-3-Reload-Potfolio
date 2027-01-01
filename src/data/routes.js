import statusPoster from "../assets/images/posters/poster-status.avif";
import resumePoster from "../assets/images/posters/poster-resume.avif";
import githubPoster from "../assets/images/posters/poster-github.avif";
import equipPoster from "../assets/images/posters/poster-equip.avif";
import projectsPoster from "../assets/images/posters/poster-projects.avif";

// First-view UI images prioritized right after poster & impact frames
import makotoNp from "../assets/images/nameplates/makoto.webp";
import junpeiNp from "../assets/images/nameplates/junpei.webp";
import yukariNp from "../assets/images/nameplates/yukari.webp";
import mitsuruNp from "../assets/images/nameplates/mitsuru.webp";
import fuukaNp from "../assets/images/nameplates/fuuka.webp";
import mitsuruPortrait from "../assets/images/portraits/mitsuru.webp";
import makotoAvatar from "../assets/images/avatars/makoto.webp";
import iconGithub from "../assets/images/icons/icon-github.webp";
import badgeNew from "../assets/images/ui/badge-new.webp";

import { STREAMS } from "./streams";
import { IMPACT_FRAMES } from "./impacts";

/**
 * Single source of truth for destination routes, posters, HLS streams,
 * sakuga impact pairs, and prioritized first-view artwork.
 */
export const ROUTE_REGISTRY = {
  about: {
    path: "/about",
    bg: "#062536",
    poster: statusPoster,
    stream: STREAMS.about,
    impact: IMPACT_FRAMES.about,
    firstViewImages: [makotoNp, junpeiNp, yukariNp],
  },
  resume: {
    path: "/resume",
    bg: "#1b1e23",
    poster: resumePoster,
    stream: STREAMS.resume,
    impact: IMPACT_FRAMES.resume,
    firstViewImages: [mitsuruNp, mitsuruPortrait],
  },
  github: {
    path: "/github",
    bg: "#260715",
    poster: githubPoster,
    stream: STREAMS.github,
    impact: IMPACT_FRAMES.github,
    firstViewImages: [makotoAvatar, makotoNp],
  },
  sideproj: {
    path: "/sideproj",
    bg: "#18121c",
    poster: projectsPoster,
    stream: STREAMS.projects,
    impact: IMPACT_FRAMES.sideproj,
    firstViewImages: [fuukaNp, makotoNp],
  },
  socials: {
    path: "/socials",
    bg: "#17160b",
    poster: equipPoster,
    stream: STREAMS.socials,
    impact: IMPACT_FRAMES.socials,
    firstViewImages: [makotoNp, junpeiNp, yukariNp, iconGithub, badgeNew],
  },
};

export const MENU_ROUTE = {
  key: "menu",
  path: "/",
  bg: "#051348",
  poster: null,
  stream: STREAMS.menu,
  impact: null,
  firstViewImages: [],
};

export function getRouteKeyFromPath(pathname) {
  if (!pathname || pathname === "/") return "menu";
  const key = pathname.replace(/^\//, "");
  return ROUTE_REGISTRY[key] ? key : "menu";
}

export function getRouteMeta(routeKey) {
  if (!routeKey || routeKey === "menu") return MENU_ROUTE;
  const entry = ROUTE_REGISTRY[routeKey];
  return entry ? { key: routeKey, ...entry } : MENU_ROUTE;
}
