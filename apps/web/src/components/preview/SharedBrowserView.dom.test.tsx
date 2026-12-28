// @vitest-environment jsdom

import { BROWSER_STREAM_CLOSE, sensitive } from "@cp/shared/browserStream";
import {
  SAMPLE_TAB_ID,
  SAMPLE_THREAD_ID,
  sampleTab,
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
import {
  openSharedBrowserTab,
  setSharedBrowserClientFactoryForTests,
} from "~/browser/sharedBrowser/connections";
import { useShownPreviewState } from "~/browser/sharedBrowser/useShownPreviewState";
import { browserMiniPlayerSource } from "~/previewMiniPlayerStore";
import { applyPreviewServerSnapshot, useThreadPreviewState } from "~/previewStateStore";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";

import { SharedBrowserView } from "./SharedBrowserView";
import { ThreadPreviewMiniPlayer } from "./ThreadPreviewMiniPlayer";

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
  const line = { ready: Promise.resolve() };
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
          await line.ready;
          const socket = stream.server.connectViewer();
          sockets.push(socket);
          return socket;
        }),
      saveFile: () => undefined,
    });
    return client;
  });
  // The server's saved list knows the tab too.
  applyPreviewServerSnapshot(threadRef, {
    threadId: SAMPLE_THREAD_ID,
    tabId: SAMPLE_TAB_ID,
    navStatus: { _tag: "Success", url: "https://boats.example.test/", title: "Paper Boat Club" },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  await act(async () => {
    root.render(
      <AppAtomRegistryProvider>
        <SharedBrowserView threadRef={threadRef} machine="Desk" tabId={SAMPLE_TAB_ID} visible />
      </AppAtomRegistryProvider>,
    );
  });
  await act(async () => vi.advanceTimersByTimeAsync(10));
  return { ...stream, client, sockets, line, threadRef };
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

  it("keeps the address and title away after the panel closed, until access is back", async () => {
    /** Like the chat, which reads the tabs whether or not the panel is open. */
    const Tabs = ({ threadRef }: { readonly threadRef: ScopedThreadRef }) => {
      const { sessions } = useShownPreviewState(threadRef, useThreadPreviewState(threadRef));
      return <output>{JSON.stringify(Object.values(sessions).map((tab) => tab.navStatus))}</output>;
    };
    const show = (threadRef: ScopedThreadRef, panel: boolean) =>
      act(async () => {
        root.render(
          <AppAtomRegistryProvider>
            <Tabs threadRef={threadRef} />
            {panel ? (
              <SharedBrowserView
                threadRef={threadRef}
                machine="Desk"
                tabId={SAMPLE_TAB_ID}
                visible
              />
            ) : null}
          </AppAtomRegistryProvider>,
        );
      });
    const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
    const shown = () => document.querySelector("output")!.textContent;
    const { client, server, line, threadRef } = await open();
    await show(threadRef, true);
    expect(shown()).toContain("Paper Boat Club");
    await act(async () => server.revoke(client.getState().viewerId!));
    expect(shown()).toBe('[{"_tag":"Idle"}]');
    await show(threadRef, false);
    await wait(11_000);
    expect(shown()).toBe('[{"_tag":"Idle"}]');

    // Opened again: nothing shows before the machine answers.
    let connected = () => {};
    line.ready = new Promise((resolve) => (connected = resolve));
    await show(threadRef, true);
    expect(everything()).not.toMatch(/boats\.example|Paper Boat/);
    connected();
    await wait(10);
    expect(shown()).toContain("Paper Boat Club");
    await show(threadRef, false);
    await wait(11_000);
    expect(shown()).toContain("Paper Boat Club");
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

  describe("a question from the page", () => {
    const pageField = () => document.querySelector<HTMLElement>('[aria-label="Web page"]')!;
    const confirm = {
      kind: "dialog",
      style: "confirm",
      message: "Leave the harbour?",
      defaultText: sensitive(""),
    } as const;
    /** True when nothing stopped the key, so the focused button would act on it. */
    const press = async (key: string, repeat = false) => {
      const event = new KeyboardEvent("keydown", {
        key,
        repeat,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => void document.activeElement!.dispatchEvent(event));
      return !event.defaultPrevented;
    };
    const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

    it("is a named dialog that takes the focus and gives it back", async () => {
      const { owner } = await open();
      pageField().focus();
      await act(async () => void owner.ask(confirm));
      const dialog = document.querySelector('[role="dialog"]')!;
      const label = document.getElementById(dialog.getAttribute("aria-labelledby")!);
      expect(label?.textContent).toBe("boats.example.test says");
      const message = document.getElementById(dialog.getAttribute("aria-describedby")!);
      expect(message?.textContent).toBe("Leave the harbour?");
      expect(document.activeElement).toBe(button("OK"));
      await act(async () => button("OK")!.click());
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(pageField());
    });

    it("is not answered by a key that was meant for the page", async () => {
      const { owner } = await open();
      pageField().focus();
      await act(async () => void owner.ask(confirm));
      expect(await press("Enter")).toBe(false);
      await wait(300);
      // Still hammering the same key.
      expect(await press("Enter")).toBe(false);
      await wait(300);
      expect(await press(" ")).toBe(false);
      await wait(600);
      expect(await press("Enter", true)).toBe(false);
      await wait(600);
      expect(await press("Enter")).toBe(true);
      expect(await press("Tab")).toBe(true);
    });

    it("starts in the field when the page asks for text or a sign-in", async () => {
      const { owner } = await open();
      let id = "";
      await act(async () => void (id = owner.ask({ ...confirm, style: "prompt" })));
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Answer");
      await act(async () =>
        owner.send({ type: "prompt-closed", promptId: id, reason: "answered" }),
      );
      await act(async () => void owner.ask({ kind: "site-login", realm: "Harbour", proxy: false }));
      expect(document.activeElement?.getAttribute("aria-label")).toBe("User name");
    });

    it("takes every space in a field, and Enter there after a moment", async () => {
      const { owner } = await open();
      const focused = () => document.activeElement?.getAttribute("aria-label");
      const typing = async () => {
        for (let count = 0; count < 6; count += 1) {
          expect(await press(" ", count % 2 === 1)).toBe(true);
          if (count === 0) expect(await press("Enter")).toBe(false);
          await wait(120);
        }
        // Blocked twice, which does not make the wait longer.
        expect(await press("Enter")).toBe(true);
        expect(await press("Enter", true)).toBe(false);
      };
      let id = "";
      await act(async () => void (id = owner.ask({ ...confirm, style: "prompt" })));
      expect(focused()).toBe("Answer");
      await typing();
      await act(async () =>
        owner.send({ type: "prompt-closed", promptId: id, reason: "answered" }),
      );
      await act(async () => void owner.ask({ kind: "site-login", realm: "Harbour", proxy: false }));
      document.querySelector<HTMLElement>('[aria-label="Password"]')!.focus();
      await typing();
      // The same keys on a button could answer.
      button("Cancel")!.focus();
      expect(await press(" ", true)).toBe(false);
    });

    it("leaves someone who is writing a message alone", async () => {
      const { owner } = await open();
      const message = document.createElement("textarea");
      place.before(message);
      message.focus();
      let id = "";
      await act(async () => void (id = owner.ask(confirm)));
      expect(button("OK")).toBeDefined();
      expect(document.activeElement).toBe(message);
      await act(async () =>
        owner.send({ type: "prompt-closed", promptId: id, reason: "answered" }),
      );
      expect(document.activeElement).toBe(message);
      message.remove();
    });

    it("waits for control before it takes the focus", async () => {
      const { owner, join } = await open();
      pageField().focus();
      await act(async () => join({ label: "Desk 2" }).click({ x: 5, y: 5 }));
      await act(async () => void owner.ask(confirm));
      expect(document.body.textContent).toContain("Desk 2 has control and can answer.");
      expect(document.activeElement).toBe(pageField());
      await act(async () => button("Take control")!.click());
      expect(document.activeElement).toBe(button("OK"));
    });
  });

  it("shows that a download was interrupted while the line is down", async () => {
    const { client, owner, sockets } = await open();
    await act(async () =>
      owner.send({
        type: "download",
        transferId: "file-1",
        tabId: SAMPLE_TAB_ID,
        name: sensitive("tides.pdf"),
        mime: "",
        size: 10,
      }),
    );
    await act(async () => client.acceptDownload("file-1"));
    await act(async () => sockets[0]!.onClose(BROWSER_STREAM_CLOSE.silent.code));
    expect(document.body.textContent).toContain("Reconnecting to");
    expect(document.body.textContent).toContain("The download did not finish.");
    await act(async () => button("Close")!.click());
    expect(document.body.textContent).not.toContain("The download did not finish.");
  });

  it("keeps the last picture under a note while the line drops", async () => {
    const { sockets } = await open();
    await act(async () => sockets[0]!.onClose(BROWSER_STREAM_CLOSE.silent.code));
    expect(document.querySelector("canvas")).not.toBeNull();
    expect(document.body.textContent).toContain("Reconnecting to");
  });
});

describe("the floating player beside the panel", () => {
  const miniPlayer = { source: browserMiniPlayerSource(SAMPLE_TAB_ID), width: 320, position: null };
  const text = () => document.querySelector("section")!.textContent;
  const watched = (owner: Awaited<ReturnType<typeof open>>["owner"]) =>
    owner.received.flatMap((entry) =>
      entry.type === "from-viewer" && entry.message.type === "watch" ? [entry.message.tabId] : [],
    );
  /** The panel shows one tab, or an empty place, while the player keeps the sample tab. */
  const openBeside = async () => {
    const opened = await open();
    const { owner, threadRef } = opened;
    const second = sampleTab({ tabId: "tab-2", openerTabId: null });
    owner.tabs = [...owner.tabs, second];
    await act(async () => owner.send({ type: "tabs", tabs: owner.tabs, profiles: [] }));
    const show = (panel: string | null) =>
      act(async () => {
        root.render(
          <AppAtomRegistryProvider>
            <SharedBrowserView
              threadRef={threadRef}
              machine="Desk"
              tabId={panel ?? "tab-2"}
              visible={panel !== null}
            />
            <ThreadPreviewMiniPlayer
              threadRef={threadRef}
              miniPlayer={miniPlayer}
              composerOverlayElement={null}
            />
          </AppAtomRegistryProvider>,
        );
      });
    return { ...opened, show };
  };

  it("says that the panel shows another tab, and shows its page again afterwards", async () => {
    const { owner, show } = await openBeside();
    await show(null);
    expect(text()).toBe("");
    await show("tab-2");
    // The machine sends the other tab's picture from now on.
    await act(async () => owner.show(undefined, { tabId: "tab-2" }));
    expect(watched(owner).at(-1)).toBe("tab-2");
    expect(text()).toBe("Showing another tab in the panel");
    await show(null);
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(watched(owner).at(-1)).toBe(SAMPLE_TAB_ID);
    expect(text()).toBe("");
  });

  it("says what happened to the connection, like the panel does", async () => {
    const { owner, client, server, sockets, show } = await openBeside();
    await show(null);
    await act(async () => sockets[0]!.onClose(BROWSER_STREAM_CLOSE.silent.code));
    expect(text()).toBe("Reconnecting to Sample desktop");
    expect(document.querySelector("section canvas")).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(text()).toBe("");
    await act(async () => server.revoke(client.getState().viewerId!));
    expect(text()).toContain("Access ended");
    expect(document.querySelector("section canvas")).toBeNull();
    await act(async () => client.retryNow());
    await act(async () => vi.advanceTimersByTimeAsync(10));
    await act(async () => owner.close());
    expect(text()).toContain("The browser on Sample desktop is not running");
  });
});

describe("a new tab on another machine", () => {
  const newTab = async (threadRef: ScopedThreadRef) => {
    let result: Awaited<ReturnType<typeof openSharedBrowserTab>> | undefined;
    await act(async () => {
      void openSharedBrowserTab(threadRef, null, "Desk").then((answer) => (result = answer));
      await vi.advanceTimersByTimeAsync(100);
    });
    return result;
  };

  it("opens, or gives the real reason at once", async () => {
    const { client, owner, server, threadRef } = await open();
    expect(await newTab(threadRef)).toEqual({ tabId: owner.tabs.at(-1)!.tabId });
    await act(async () => server.revoke(client.getState().viewerId!));
    expect(await newTab(threadRef)).toEqual({
      problem:
        "Access ended. This computer can no longer use the browser on Sample desktop. Pair it again to get access back.",
    });
  });

  it("does not blame the app there for a line that does not answer", async () => {
    const { threadRef } = await open(() => new Promise<FakeSocket>(() => {}));
    expect(await newTab(threadRef)).toBeUndefined();
    let answer: unknown;
    await act(async () => {
      void openSharedBrowserTab(threadRef, null, "Desk").then((result) => (answer = result));
      await vi.advanceTimersByTimeAsync(11_000);
    });
    expect(answer).toEqual({ problem: "The browser on Desk did not answer. Try again." });
  });
});
