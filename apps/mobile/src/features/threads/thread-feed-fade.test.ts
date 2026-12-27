import { describe, expect, it } from "vite-plus/test";
import { feedRevealAction, initialFeedOpacity } from "./thread-feed-fade";

describe("thread feed entrance", () => {
  it("keeps cached opens opaque even while the list measures", () => {
    expect(initialFeedOpacity(false, false)).toBe(1);
    expect(feedRevealAction(false, "ready", true, false)).toBe("none");
    expect(feedRevealAction(false, "ready", false, false)).toBe("none");
  });

  it("waits for late content and list layout, then ignores subsequent updates", () => {
    expect(initialFeedOpacity(true, false)).toBeLessThan(1);
    let pending = true;
    const actions = (["loading", "ready", "ready", "ready", "loading", "ready"] as const).map(
      (kind, index) => {
        const action = feedRevealAction(pending, kind, index < 2 || index === 4, false);
        if (action !== "none") pending = false;
        return action;
      },
    );
    expect(actions).toEqual(["none", "none", "fade", "none", "none", "none"]);
  });

  it("skips motion on reduced motion or unavailable results", () => {
    expect(initialFeedOpacity(true, true)).toBe(1);
    expect(feedRevealAction(true, "ready", false, true)).toBe("snap");
    expect(feedRevealAction(true, "unavailable", false, false)).toBe("snap");
  });
});
