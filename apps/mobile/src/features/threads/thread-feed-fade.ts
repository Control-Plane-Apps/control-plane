import type { ThreadContentPresentation } from "./threadContentPresentation";

// A cached list also shows the skeleton during layout. Only a missing
// conversation on the first render can qualify for the entrance animation.
export function initialFeedOpacity(loading: boolean, reduceMotion: boolean) {
  return loading && !reduceMotion ? 0.65 : 1;
}

export function feedRevealAction(
  pending: boolean,
  kind: ThreadContentPresentation["kind"],
  covered: boolean,
  reduceMotion: boolean,
) {
  if (!pending) return "none";
  if (reduceMotion || kind === "unavailable") return "snap";
  return kind === "ready" && !covered ? "fade" : "none";
}
