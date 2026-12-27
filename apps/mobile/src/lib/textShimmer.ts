/**
 * Geometry and timing for the live row's text shimmer, matching the design's
 * CSS (`project/Desk-Agent.dc.html`, `.shimmer`):
 *
 *   linear-gradient(90deg, base 42%, band 50%, base 58%)
 *   background-size: 300% 100%
 *   background-position 100% -> 0% over 70% of 2.2s, linear, then rest.
 *
 * For a label W wide the gradient is 3W wide and starts at -2W, so the band
 * (16% of 3W, about 0.48W) is centred at -0.5W and travels 2W to 1.5W. Native
 * has no background-clip: text, so the phone moves a band-coloured copy of the
 * label through a strip of that width with a triangular alpha mask.
 */
export const TEXT_SHIMMER_CYCLE_MS = 2_200;
export const TEXT_SHIMMER_SWEEP_MS = Math.round(TEXT_SHIMMER_CYCLE_MS * 0.7);
export const TEXT_SHIMMER_REST_MS = TEXT_SHIMMER_CYCLE_MS - TEXT_SHIMMER_SWEEP_MS;
/** The band spans the 42% to 58% stops of a 300% wide gradient. */
export const TEXT_SHIMMER_BAND_FRACTION = (0.58 - 0.42) * 3;

export interface TextShimmerGeometry {
  /** Width of the band strip. */
  readonly bandWidth: number;
  /** Strip's left edge at progress 0. */
  readonly startX: number;
  /** Distance the strip moves from progress 0 to 1. */
  readonly travel: number;
}

export function textShimmerGeometry(textWidth: number): TextShimmerGeometry {
  if (!Number.isFinite(textWidth) || textWidth <= 0) {
    return { bandWidth: 0, startX: 0, travel: 0 };
  }
  const width = textWidth;
  const bandWidth = width * TEXT_SHIMMER_BAND_FRACTION;
  return {
    bandWidth,
    startX: -0.5 * width - bandWidth / 2,
    travel: 2 * width,
  };
}
