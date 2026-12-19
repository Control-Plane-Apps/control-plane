import type { PreviewViewportSetting } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  BROWSER_VIEWPORT_COMMIT_TIMEOUT_MS,
  beginAgentBrowserViewport,
  commitBrowserViewportChange,
  hasAgentBrowserViewport,
  runBrowserViewportMutation,
  setBrowserViewportShownInPanel,
  subscribeBrowserViewportChange,
} from "./browserViewportActions";

describe("browserViewportActions", () => {
  it("routes drag commits to the visible tab handler and cleans up exactly that handler", async () => {
    const first = vi.fn(async () => undefined);
    const second = vi.fn(async () => undefined);
    const unsubscribeFirst = subscribeBrowserViewportChange("tab-1", first);
    const unsubscribeSecond = subscribeBrowserViewportChange("tab-1", second);

    unsubscribeFirst();
    await commitBrowserViewportChange("tab-1", {
      _tag: "freeform",
      width: 900,
      height: 700,
    });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith({ _tag: "freeform", width: 900, height: 700 });

    unsubscribeSecond();
    await expect(
      commitBrowserViewportChange("tab-1", {
        _tag: "freeform",
        width: 800,
        height: 600,
      }),
    ).rejects.toThrow("No visible browser viewport handler");
  });

  it("commits viewport changes in order for each tab", async () => {
    let releaseFirst: (() => void) | undefined;
    let markFirstStarted: (() => void) | undefined;
    const firstPending = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    const calls: Array<number> = [];
    const unsubscribe = subscribeBrowserViewportChange("tab-serial", async (setting) => {
      if (setting._tag === "fill") return;
      calls.push(setting.width);
      if (setting.width === 800) {
        markFirstStarted?.();
        await firstPending;
      }
    });

    const first = commitBrowserViewportChange("tab-serial", {
      _tag: "freeform",
      width: 800,
      height: 600,
    });
    const second = commitBrowserViewportChange("tab-serial", {
      _tag: "freeform",
      width: 900,
      height: 700,
    });
    await firstStarted;
    expect(calls).toEqual([800]);

    releaseFirst?.();
    await Promise.all([first, second]);
    expect(calls).toEqual([800, 900]);
    unsubscribe();
  });

  it("serializes background mutations with visible viewport commits", async () => {
    let releaseBackground: (() => void) | undefined;
    const backgroundPending = new Promise<void>((resolve) => {
      releaseBackground = resolve;
    });
    const calls: string[] = [];
    const background = runBrowserViewportMutation("tab-shared", async () => {
      calls.push("background");
      await backgroundPending;
    });
    const unsubscribe = subscribeBrowserViewportChange("tab-shared", async () => {
      calls.push("visible");
    });
    const visible = commitBrowserViewportChange("tab-shared", {
      _tag: "freeform",
      width: 900,
      height: 700,
    });

    await vi.waitFor(() => expect(calls).toEqual(["background"]));
    releaseBackground?.();
    await Promise.all([background, visible]);

    expect(calls).toEqual(["background", "visible"]);
    unsubscribe();
  });

  it("does not let a timed-out handler overtake a newer viewport commit", async () => {
    vi.useFakeTimers();
    try {
      let releaseFirst: (() => void) | undefined;
      const delayed = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const handler = vi.fn(async (_setting: PreviewViewportSetting): Promise<void> => undefined);
      handler.mockImplementationOnce(() => delayed).mockResolvedValueOnce(undefined);
      const unsubscribe = subscribeBrowserViewportChange("tab-timeout", handler);
      const first = commitBrowserViewportChange("tab-timeout", {
        _tag: "freeform",
        width: 800,
        height: 600,
      });
      const firstResult = expect(first).rejects.toThrow(
        "Timed out committing the browser viewport for tab tab-timeout",
      );
      const second = commitBrowserViewportChange("tab-timeout", {
        _tag: "freeform",
        width: 900,
        height: 700,
      });

      await vi.advanceTimersByTimeAsync(BROWSER_VIEWPORT_COMMIT_TIMEOUT_MS);
      await firstResult;
      expect(handler).toHaveBeenCalledTimes(1);

      releaseFirst?.();
      await second;

      expect(handler).toHaveBeenCalledTimes(2);
      expect(handler.mock.calls[1]?.[0]).toMatchObject({ width: 900, height: 700 });
      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("agent viewports", () => {
  const fill = { _tag: "fill" } as const;
  const agentSize = { _tag: "freeform", width: 1280, height: 800 } as const;
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  it("puts the user's size back when the user opens an agent-resized tab", async () => {
    const handler = vi.fn(async (_setting: PreviewViewportSetting) => undefined);
    const unsubscribe = subscribeBrowserViewportChange("agent-tab-1", handler);
    const end = beginAgentBrowserViewport("agent-tab-1", fill);
    end();
    expect(hasAgentBrowserViewport("agent-tab-1")).toBe(true);

    setBrowserViewportShownInPanel("agent-tab-1", true);
    await flush();

    expect(handler).toHaveBeenCalledExactlyOnceWith(fill);
    expect(hasAgentBrowserViewport("agent-tab-1")).toBe(false);
    setBrowserViewportShownInPanel("agent-tab-1", false);
    unsubscribe();
  });

  it("keeps the user's original size across several agent resizes", async () => {
    const userSize = { _tag: "freeform", width: 402, height: 874 } as const;
    const handler = vi.fn(async (_setting: PreviewViewportSetting) => undefined);
    const unsubscribe = subscribeBrowserViewportChange("agent-tab-2", handler);
    beginAgentBrowserViewport("agent-tab-2", userSize)();
    beginAgentBrowserViewport("agent-tab-2", agentSize)();

    setBrowserViewportShownInPanel("agent-tab-2", true);
    await flush();

    expect(handler).toHaveBeenCalledExactlyOnceWith(userSize);
    setBrowserViewportShownInPanel("agent-tab-2", false);
    unsubscribe();
  });

  it("waits for the agent's current step before resizing a tab opened mid-step", async () => {
    const handler = vi.fn(async (_setting: PreviewViewportSetting) => undefined);
    const unsubscribe = subscribeBrowserViewportChange("agent-tab-3", handler);
    const end = beginAgentBrowserViewport("agent-tab-3", fill);

    setBrowserViewportShownInPanel("agent-tab-3", true);
    await flush();
    expect(handler).not.toHaveBeenCalled();

    end();
    end();
    await flush();
    expect(handler).toHaveBeenCalledExactlyOnceWith(fill);
    setBrowserViewportShownInPanel("agent-tab-3", false);
    unsubscribe();
  });

  it("keeps a size the user picked when they switch tabs and come back", async () => {
    const userSize = { _tag: "freeform", width: 402, height: 874 } as const;
    const handler = vi.fn(async (_setting: PreviewViewportSetting) => undefined);
    const unsubscribe = subscribeBrowserViewportChange("agent-tab-4", handler);
    beginAgentBrowserViewport("agent-tab-4", fill)();
    setBrowserViewportShownInPanel("agent-tab-4", true);
    await flush();
    await commitBrowserViewportChange("agent-tab-4", userSize);
    handler.mockClear();

    setBrowserViewportShownInPanel("agent-tab-4", false);
    setBrowserViewportShownInPanel("agent-tab-4", true);
    await flush();

    expect(handler).not.toHaveBeenCalled();
    expect(hasAgentBrowserViewport("agent-tab-4")).toBe(false);
    setBrowserViewportShownInPanel("agent-tab-4", false);
    unsubscribe();
  });

  it("leaves tabs without an agent size alone", async () => {
    const handler = vi.fn(async (_setting: PreviewViewportSetting) => undefined);
    const unsubscribe = subscribeBrowserViewportChange("agent-tab-5", handler);
    setBrowserViewportShownInPanel("agent-tab-5", true);
    await flush();
    expect(handler).not.toHaveBeenCalled();
    setBrowserViewportShownInPanel("agent-tab-5", false);
    unsubscribe();
  });
});
