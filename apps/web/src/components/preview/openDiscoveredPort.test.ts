import { EnvironmentId, ThreadId, type DiscoveredLocalServer } from "@cp/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ mode: "local", open: vi.fn() }));
vi.mock("~/browser/sharedBrowser/mode", () => ({
  readSharedBrowserEnvironment: () => ({ mode: mocks.mode, machine: "Desk" }),
}));
vi.mock("~/state/session", () => ({
  readPreparedConnection: () => ({ httpBaseUrl: "http://192.168.1.25:3773" }),
}));
vi.mock("~/browserHistoryStore", () => ({ recordVisitForThread: vi.fn() }));
vi.mock("./openPreviewSession", () => ({ openPreviewSession: mocks.open }));

import { openDiscoveredPort } from "./openDiscoveredPort";

const openedAddress = async (mode: string) => {
  mocks.mode = mode;
  mocks.open.mockResolvedValue(AsyncResult.success({ tabId: "tab-1" }));
  await openDiscoveredPort({
    threadRef: {
      environmentId: EnvironmentId.make("environment-1"),
      threadId: ThreadId.make("thread-1"),
    },
    port: { url: "http://localhost:5173/" } as DiscoveredLocalServer,
    openPreview: vi.fn(),
  });
  return mocks.open.mock.lastCall?.[0].url;
};

beforeEach(() => mocks.open.mockReset());

it("keeps localhost for a page that runs on the server's own machine", async () => {
  expect(await openedAddress("shared")).toBe("http://localhost:5173/");
});

it("reaches the machine over the network when the page runs here", async () => {
  expect(await openedAddress("local")).toBe("http://192.168.1.25:5173/");
  expect(await openedAddress("update")).toBe("http://192.168.1.25:5173/");
});
