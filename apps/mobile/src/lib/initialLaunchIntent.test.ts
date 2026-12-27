import { describe, expect, it, vi } from "vite-plus/test";
vi.mock("expo-constants", () => ({ default: { expoConfig: { scheme: "controlplane" } } }));
import {
  launchCachePending,
  launchThread,
  decideInitialLaunch,
  resolveInitialLaunch,
} from "./initialLaunchIntent";

const assistant = { environmentId: "env/id", threadId: "assistant thread" };

describe("iPhone initial launch", () => {
  it.each([null, "controlplane://", "controlplane://expo-sharing"])(
    "opens the cached Assistant directly for %s",
    (url) => {
      expect(resolveInitialLaunch(url, null, assistant)).toEqual({
        url: "controlplane://threads/env%2Fid/assistant%20thread",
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
    [{ deepLink: "/threads/env/thread" }, "controlplane://threads/env/thread"],
    [{ cp: { cp: 1, kind: "task-reminder", environmentId: "env" } }, "controlplane://tasks"],
    [
      { cp: { cp: 1, kind: "agent-finished", environmentId: "env", threadId: "t1" } },
      "controlplane://threads/env/t1",
    ],
  ])("opens a notification tap's screen first, never the Assistant (%j)", (data, url) => {
    expect(
      resolveInitialLaunch(
        null,
        {
          notification: { request: { trigger: { payload: data } } },
          actionIdentifier: "expo.modules.notifications.actions.DEFAULT",
        },
        assistant,
      ),
    ).toEqual({ url, intent: "target" });
  });
  it("opens a Status question tap on its board", () => {
    expect(
      resolveInitialLaunch(
        null,
        {
          notification: {
            request: {
              trigger: {
                payload: {
                  cp: {
                    cp: 1,
                    kind: "status-question",
                    environmentId: "env",
                    threadId: "t1",
                    projectId: "p1",
                    statusId: "s1",
                  },
                },
              },
            },
          },
          actionIdentifier: "expo.modules.notifications.actions.DEFAULT",
        },
        assistant,
      ),
    ).toEqual({ url: "controlplane://projects/env/p1/status?statusId=s1", intent: "target" });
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

describe("iPhone launch screen", () => {
  const base = {
    url: null,
    response: null,
    assistant,
    localStateLoading: false,
    assistantMayArrive: false,
    timedOut: false,
  } as const;
  const cachedAssistant = {
    url: "controlplane://threads/env%2Fid/assistant%20thread",
    intent: "default",
  } as const;

  it("cold start: opens the cached Assistant as soon as it is known", () => {
    expect(decideInitialLaunch(base)).toEqual(cachedAssistant);
  });
  it("relaunch after iOS ended the app: a cached Assistant does not wait on the network", () => {
    expect(decideInitialLaunch({ ...base, assistantMayArrive: true })).toEqual(cachedAssistant);
  });
  it("keeps the launch screen while the notification lookup is pending", () => {
    expect(decideInitialLaunch({ ...base, response: undefined })).toBeNull();
  });
  it("keeps the launch screen while local storage loads and nothing is cached yet", () => {
    expect(decideInitialLaunch({ ...base, assistant: null, localStateLoading: true })).toBeNull();
  });
  it("keeps the launch screen while an environment may still deliver the Assistant", () => {
    expect(decideInitialLaunch({ ...base, assistant: null, assistantMayArrive: true })).toBeNull();
  });
  it("slow or offline: the cap shows Home instead of a hanging launch screen", () => {
    expect(
      decideInitialLaunch({
        ...base,
        assistant: null,
        response: undefined,
        localStateLoading: true,
        assistantMayArrive: true,
        timedOut: true,
      }),
    ).toEqual({ url: null, intent: "default" });
  });
  it("shows Home at once when no Assistant can arrive", () => {
    expect(decideInitialLaunch({ ...base, assistant: null })).toEqual({
      url: null,
      intent: "default",
    });
  });
  it("a deep link opens its target without waiting for the Assistant", () => {
    expect(
      decideInitialLaunch({
        ...base,
        url: "controlplane://tasks",
        assistant: null,
        localStateLoading: true,
        assistantMayArrive: true,
      }),
    ).toEqual({ url: "controlplane://tasks", intent: "target" });
  });
  it("a notification tap opens its target without waiting for the Assistant", () => {
    expect(
      decideInitialLaunch({
        ...base,
        assistant: null,
        assistantMayArrive: true,
        response: {
          notification: { request: { trigger: { payload: { deepLink: "/threads/env/t" } } } },
          actionIdentifier: "expo.modules.notifications.actions.DEFAULT",
        },
      }),
    ).toEqual({ url: "controlplane://threads/env/t", intent: "target" });
  });
});

describe("first visible iPhone frame", () => {
  it.each([
    "controlplane",
    "controlplane-preview",
    "controlplane-dev",
    "t3code",
    "t3code-preview",
    "t3code-dev",
  ])("warms explicit %s links", (scheme) => {
    const url = scheme + "://threads/env%2Fid/assistant%20thread";
    expect(launchThread(resolveInitialLaunch(url, null, null).url)).toEqual(assistant);
  });
  it("warms only the resolved route, including encoded Assistant identifiers", () => {
    expect(launchThread(resolveInitialLaunch(null, null, assistant).url)).toEqual(assistant);
    expect(
      launchThread(
        resolveInitialLaunch("t3code-dev://threads/other/thread?x=1", null, assistant).url,
      ),
    ).toEqual({ environmentId: "other", threadId: "thread" });
  });
  it.each([
    null,
    "t3code://tasks",
    "t3code://threads/e/t/files",
    "t3code://threads/e/%ff",
    "t3code://threads/%20/t",
    "t3code://threads/e/%00",
    "https://threads/e/t",
    "controlplane-beta://threads/e/t",
    "controlplane://threads/%ff/t",
  ])("skips unrelated or invalid targets %s", (url) => {
    expect(launchThread(url)).toBeNull();
  });
  const ready = {
    catalogPending: false,
    shellPending: false,
    hasShell: true,
    threadPending: false,
    expired: false,
  };
  it("releases a cold hit as soon as the thread read settles, even offline with another shell pending", () => {
    expect(launchCachePending({ ...ready, shellPending: true, threadPending: true })).toBe(true);
    expect(launchCachePending({ ...ready, shellPending: true })).toBe(false);
  });
  it("waits for local catalog and first shell but releases a miss without waiting for network", () => {
    expect(launchCachePending({ ...ready, catalogPending: true })).toBe(true);
    expect(launchCachePending({ ...ready, hasShell: false, shellPending: true })).toBe(true);
    expect(launchCachePending({ ...ready, hasShell: false })).toBe(false);
    expect(
      launchCachePending({ ...ready, catalogPending: true, threadPending: true, expired: true }),
    ).toBe(false);
  });
});
