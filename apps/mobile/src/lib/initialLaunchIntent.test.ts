import { describe, expect, it } from "vite-plus/test";
import { resolveInitialLaunch } from "./initialLaunchIntent";

const assistant = { environmentId: "env/id", threadId: "assistant thread" };

describe("iPhone initial launch", () => {
  it.each([null, "controlplane://", "controlplane://expo-sharing"])(
    "opens the cached Assistant directly for %s",
    (url) => {
      expect(resolveInitialLaunch(url, null, assistant)).toEqual({
        url: "t3code://threads/env%2Fid/assistant%20thread",
        intent: "default",
      });
    },
  );
  it("falls back to Home when no coordinator is cached", () => {
    expect(resolveInitialLaunch(null, null, null)).toEqual({ url: null, intent: "default" });
  });
  it("retains an explicit deep link", () => {
    const url = "controlplane://tasks";
    expect(resolveInitialLaunch(url, null, assistant)).toEqual({ url, intent: "target" });
  });
  it.each([
    { deepLink: "/threads/env/thread" },
    { cp: { cp: 1, kind: "task-reminder", environmentId: "env" } },
  ])("lets notification handlers route a tap", (data) => {
    expect(
      resolveInitialLaunch(
        null,
        {
          notification: { request: { trigger: { payload: data } } },
          actionIdentifier: "expo.modules.notifications.actions.DEFAULT",
        },
        assistant,
      ),
    ).toEqual({ url: null, intent: "target" });
  });
  it("ignores a notification without a target", () => {
    expect(
      resolveInitialLaunch(
        null,
        {
          notification: { request: { content: { data: { unrelated: 1 } } } },
          actionIdentifier: "ignored",
        },
        null,
      ),
    ).toEqual({ url: null, intent: "default" });
  });
});
