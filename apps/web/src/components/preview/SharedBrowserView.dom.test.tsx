// @vitest-environment jsdom

import { BROWSER_STREAM_CLOSE } from "@cp/shared/browserStream";
import {
  SAMPLE_TAB_ID,
  SAMPLE_THREAD_ID,
  startFakeStream,
  type FakeSocket,
} from "@cp/shared/testing/browserStream";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@cp/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("./usePreviewSession", () => ({ usePreviewSession: () => undefined }));
vi.mock("~/browser/sharedBrowser/mode", async (original) => ({
  ...(await original<typeof import("~/browser/sharedBrowser/mode")>()),
  useSharedBrowserEnvironment: () => ({ mode: "shared", machine: "Desk" }),
}));

import { SharedBrowserClient } from "~/browser/sharedBrowser/client";
import { setSharedBrowserClientFactoryForTests } from "~/browser/sharedBrowser/connections";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";

import { SharedBrowserView } from "./SharedBrowserView";

let root: Root;
let place: HTMLElement;
let threads = 0;

const button = (name: string) =>
  [...document.querySelectorAll("button")].find(({ textContent }) => textContent === name);

/** The real panel on a pretend machine. */
const open = async (connect?: () => Promise<FakeSocket>) => {
  const environmentId = `environment-${(threads += 1)}` as EnvironmentId;
  const threadRef: ScopedThreadRef = { environmentId, threadId: SAMPLE_THREAD_ID as ThreadId };
  const stream = startFakeStream();
  const sockets: FakeSocket[] = [];
  let client!: SharedBrowserClient;
  setSharedBrowserClientFactoryForTests(() => {
    client = new SharedBrowserClient({
      threadId: SAMPLE_THREAD_ID,
      label: "Laptop",
      appVersion: "1.0.0",
      platform: "desktop",
      connect:
        connect ??
        (async () => {
          const socket = stream.server.connectViewer();
          sockets.push(socket);
          return socket;
        }),
      saveFile: () => undefined,
    });
    return client;
  });
  await act(async () => {
    root.render(
      <AppAtomRegistryProvider>
        <SharedBrowserView threadRef={threadRef} machine="Desk" tabId={SAMPLE_TAB_ID} visible />
      </AppAtomRegistryProvider>,
    );
  });
  await act(async () => vi.advanceTimersByTimeAsync(10));
  return { ...stream, client, sockets };
};

const everything = () =>
  document.body.innerHTML +
  [...document.querySelectorAll("input")].map(({ value }) => value).join();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("createImageBitmap", async () => ({ width: 1, height: 1, close: () => {} }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  place = document.createElement("div");
  document.body.append(place);
  root = createRoot(place);
});
afterEach(async () => {
  await act(async () => root.unmount());
  place.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the panel for a browser on another machine", () => {
  it("removes the picture, address and title at once when access ends", async () => {
    const { client, server } = await open();
    expect(document.querySelector("canvas")).not.toBeNull();
    expect(everything()).toContain("boats.example.test");
    await act(async () => server.revoke(client.getState().viewerId!));
    expect(document.querySelector("canvas")).toBeNull();
    expect(document.body.textContent).toContain("Access ended");
    expect(everything()).not.toMatch(/boats\.example|Paper Boat/);
  });

  it("offers to try again once a machine did not answer", async () => {
    const connect = vi.fn(() => new Promise<FakeSocket>(() => {}));
    await open(connect);
    expect(document.body.textContent).toContain("Connecting to Desk");
    expect(button("Try again")).toBeUndefined();
    await act(async () => vi.advanceTimersByTimeAsync(22_000));
    expect(document.body.textContent).toContain("Reconnecting to Desk");
    expect(connect).toHaveBeenCalledTimes(2);
    await act(async () => button("Try again")!.click());
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it("keeps the last picture under a note while the line drops", async () => {
    const { sockets } = await open();
    await act(async () => sockets[0]!.onClose(BROWSER_STREAM_CLOSE.silent.code));
    expect(document.querySelector("canvas")).not.toBeNull();
    expect(document.body.textContent).toContain("Reconnecting to");
  });
});
