import type { PreviewViewportSetting } from "@cp/contracts";
import { describe, expect, it } from "vite-plus/test";

import { hostedPaintScale, resolveHostedViewport } from "./hostedTabs";

const fill: PreviewViewportSetting = { _tag: "fill" };
const fixed: PreviewViewportSetting = { _tag: "freeform", width: 390, height: 844 };
const watched = { tabId: "tab", size: { width: 1100, height: 500 } };

describe("tabs watched from another device", () => {
  it("follows the space of the person in control unless the tab has a size of its own", () => {
    expect(resolveHostedViewport(watched, fill, fill)).toEqual({
      _tag: "freeform",
      width: 1100,
      height: 500,
    });
    expect(resolveHostedViewport(watched, fixed, fixed)).toBe(fixed);
    expect(resolveHostedViewport({ ...watched, size: null }, fill, fill)).toBe(fill);
    expect(resolveHostedViewport(undefined, fill, fixed)).toBe(fixed);
  });

  it("shrinks only pages larger than the window can paint", () => {
    const window = { width: 1000, height: 800 };
    expect(hostedPaintScale({ width: 1250, height: 1000 }, window)).toBe(1);
    expect(hostedPaintScale({ width: 2500, height: 500 }, window)).toBe(0.5);
    expect(hostedPaintScale({ width: 500, height: 4000 }, window)).toBe(0.25);
  });
});
