import { describe, expect, it } from "vite-plus/test";
import { nativeEndVisible, threadFeedHeaderVisible } from "./thread-feed-header-reveal";

describe("Assistant overview positioning", () => {
  const waiting = {
    empty: false,
    awaitingSync: false,
    loaded: false,
    fits: false,
    landed: false,
    userScroll: false,
  };
  const scroll = (y: number, content = 3000) =>
    nativeEndVisible({
      contentSize: { height: content },
      layoutMeasurement: { height: 800 },
      contentOffset: { y },
    });

  it("does not expose Tasks on load at the origin, even for a slow list", () => {
    for (const landed of [scroll(-90), scroll(0), scroll(0, 0), scroll(0, 200), scroll(1600)]) {
      expect(threadFeedHeaderVisible({ ...waiting, loaded: true, landed })).toBe(false);
    }
  });
  it("requires both a native landing and rows in either order", () => {
    const landed = scroll(2200);
    expect(threadFeedHeaderVisible({ ...waiting, landed })).toBe(false);
    expect(threadFeedHeaderVisible({ ...waiting, loaded: true })).toBe(false);
    expect(threadFeedHeaderVisible({ ...waiting, loaded: true, landed })).toBe(true);
    expect(scroll(2300)).toBe(true);
    expect(scroll(40, 770)).toBe(true);
  });
  it("shows a short chat after measurement and an empty chat immediately", () => {
    expect(threadFeedHeaderVisible({ ...waiting, fits: true, loaded: true })).toBe(true);
    expect(threadFeedHeaderVisible({ ...waiting, empty: true })).toBe(true);
  });
  it("does not treat an empty cache awaiting replay as an empty conversation", () => {
    expect(
      threadFeedHeaderVisible({
        ...waiting,
        empty: true,
        awaitingSync: true,
        loaded: true,
        fits: true,
      }),
    ).toBe(false);
  });
  it("lets a deliberate scroll reach Tasks even without a native landing", () => {
    expect(threadFeedHeaderVisible({ ...waiting, userScroll: true })).toBe(true);
  });
});
