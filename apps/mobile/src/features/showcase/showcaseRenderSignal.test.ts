import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  clearShowcaseRenderSignal,
  getShowcaseRenderSignal,
  isShowcaseNativeContentReady,
  reportShowcaseSceneRendered,
  subscribeToShowcaseRenderSignal,
} from "./showcaseRenderSignal";

afterEach(clearShowcaseRenderSignal);

describe("showcase native content readiness", () => {
  it("does not gate scenes whose content is rendered by React Native", () => {
    expect(
      isShowcaseNativeContentReady({
        scene: "environments",
        appearance: "dark",
        renderSignal: null,
      }),
    ).toBe(true);
  });

  it("waits for the native review surface to draw the active theme", () => {
    expect(
      isShowcaseNativeContentReady({ scene: "review", appearance: "dark", renderSignal: null }),
    ).toBe(false);
    expect(
      isShowcaseNativeContentReady({
        scene: "review",
        appearance: "dark",
        renderSignal: { scene: "review", appearance: "light" },
      }),
    ).toBe(false);
    expect(
      isShowcaseNativeContentReady({
        scene: "review",
        appearance: "dark",
        renderSignal: { scene: "review", appearance: "dark" },
      }),
    ).toBe(true);
  });

  it("clears a draw when the runner requests another scene", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToShowcaseRenderSignal(listener);

    reportShowcaseSceneRendered({ scene: "review", appearance: "dark" });
    expect(getShowcaseRenderSignal()).toEqual({ scene: "review", appearance: "dark" });
    clearShowcaseRenderSignal();
    expect(getShowcaseRenderSignal()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
  });
});
