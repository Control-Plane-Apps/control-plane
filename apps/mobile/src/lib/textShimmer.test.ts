import { describe, expect, it } from "vite-plus/test";

import {
  TEXT_SHIMMER_BAND_FRACTION,
  TEXT_SHIMMER_REST_MS,
  TEXT_SHIMMER_SWEEP_MS,
  textShimmerGeometry,
} from "./textShimmer";

describe("text shimmer", () => {
  it("sweeps for 70% of 2.2s, then rests", () => {
    expect(TEXT_SHIMMER_SWEEP_MS).toBe(1_540);
    expect(TEXT_SHIMMER_REST_MS).toBe(660);
  });

  it("sizes the band to the label, like the design's 300% gradient", () => {
    expect(TEXT_SHIMMER_BAND_FRACTION).toBeCloseTo(0.48);
    const geometry = textShimmerGeometry(100);
    expect(geometry.bandWidth).toBeCloseTo(48);
    // Band centre runs from -0.5W to 1.5W, as background-position 100% -> 0%.
    expect(geometry.startX + geometry.bandWidth / 2).toBeCloseTo(-50);
    expect(geometry.startX + geometry.travel + geometry.bandWidth / 2).toBeCloseTo(150);
  });

  it("collapses to nothing before the label is measured", () => {
    expect(textShimmerGeometry(0)).toEqual({ bandWidth: 0, startX: 0, travel: 0 });
    expect(textShimmerGeometry(Number.NaN).bandWidth).toBe(0);
  });
});
