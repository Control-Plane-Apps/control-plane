import { EnvironmentId, ThreadId, type PreviewSessionSnapshot } from "@cp/contracts";
import {
  decodeBinary,
  sensitive,
  serverToOwner,
  type BrowserInputEvent,
  type BrowserServerToViewer,
  type BrowserViewerToServer,
} from "@cp/shared/browserStream";
import {
  FakeStreamServer,
  FakeViewer,
  type FakeViewerOptions,
} from "@cp/shared/testing/browserStream";
import { ownerToServer } from "@cp/shared/browserStream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { SharedTabState } from "../Manager.ts";
import { createBrowserOwner } from "./BrowserOwner.ts";
import type { SharedTabEvent, SharedTabs, WatchOptions } from "./SharedTabs.ts";

const environmentId = EnvironmentId.make("environment-1");
const ONE = "thread-1";
const TWO = "thread-2";

const snapshot = (threadId: string, tabId: string, title = tabId): PreviewSessionSnapshot =>
  ({
    threadId,
    tabId,
    navStatus: { _tag: "Success", url: `https://${tabId}.example.test/`, title },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
  }) as PreviewSessionSnapshot;

const picture = (view = 1, quality: "normal" | "sharp" | "low" = "normal") => ({
  jpeg: Buffer.from([0xff, 0xd8, 0xff, 1]),
  seq: 1,
  view,
  width: 800,
  height: 600,
  scale: 1,
  quality,
});

const flush = () => vi.advanceTimersByTimeAsync(60);

const setup = () => {
  const watching = new Map<string, WatchOptions>();
  const popups = new Map<string, Array<{ tabId: string; page: never }>>();
  const states = new Map<string, Partial<SharedTabState>>();
  const engine = {
    watch: vi.fn(async (tabId: string, options: WatchOptions) => void watching.set(tabId, options)),
    unwatch: vi.fn(async (tabId: string) => void watching.delete(tabId)),
    refresh: vi.fn(),
    setMode: vi.fn(),
    resize: vi.fn(),
    acknowledge: vi.fn(),
    input: vi.fn(async (_tabId: string, _event: unknown) => undefined),
    copy: vi.fn(async () => "made-up selection" as string | null),
    answer: vi.fn(async (_tabId: string, _promptId: string, _answer: unknown) => true),
    takeTurn: vi.fn(async () => undefined),
    act: vi.fn(() => true),
    popups: vi.fn((tabId: string) => popups.get(tabId) ?? []),
    closePopup: vi.fn(),
    startUpload: vi.fn(async (_tabId: string, _promptId: string, file: { name: string }) => {
      const pieces: Uint8Array[] = [];
      const upload = {
        path: `/made-up/${file.name}`,
        write: vi.fn(async (bytes: Uint8Array) => (pieces.push(bytes), true)),
        finish: vi.fn(async () => true),
        discard: vi.fn(async () => undefined),
      };
      uploads.push(upload);
      return upload as never;
    }),
    finishDownload: vi.fn(),
  };
  const uploads: Array<{ path: string; discard: ReturnType<typeof vi.fn> }> = [];
  /** Pictures and pieces as they leave the owner. */
  const binary: Uint8Array[] = [];
  const server = new FakeStreamServer();
  const socket = server.connectOwner();
  const openTab = vi.fn(
    async (_request: { threadId: string; url: string | null; profileId: string | null }) =>
      null as string | null,
  );
  const closeTab = vi.fn(async () => true);
  const navigate = vi.fn(async () => undefined);
  const letAgentContinue = vi.fn(async () => undefined);
  const onThreads = vi.fn();
  const owner = createBrowserOwner({
    tabs: engine as unknown as SharedTabs,
    tabState: (tabId) => {
      const state = states.get(tabId);
      return state === undefined
        ? null
        : {
            navStatus: { kind: "Idle" },
            canGoBack: false,
            canGoForward: false,
            agent: "idle",
            hold: null,
            ...state,
          };
    },
    letAgentContinue,
    navigate,
    openTab,
    closeTab,
    onThreads,
    shrink: () => Buffer.from([0xff, 0xd8, 0xff, 2]),
    send: (data) => {
      if (typeof data !== "string") binary.push(data);
      socket.send(data as string);
    },
  });
  socket.onMessage = (data) => {
    if (typeof data === "string") return owner.message(serverToOwner.decode(data));
    const { details, bytes } = decodeBinary(data);
    if (details.type === "file-chunk") owner.piece({ details, bytes });
  };
  socket.send(
    ownerToServer.encode({
      type: "hello",
      versions: { min: 1, max: 1 },
      features: ["uploads", "downloads", "site-login", "clipboard"],
      appVersion: "0.0.0-test",
      platform: "macos",
    }),
  );
  const report = (
    threads: Record<string, ReadonlyArray<string>>,
    epoch = "a",
    titles: Record<string, string> = {},
  ) =>
    owner.report({
      environmentId,
      profiles: [{ id: "default", name: "Default", kind: "persistent" }] as never,
      defaultProfileId: "default",
      threads: Object.entries(threads).map(([threadId, tabIds]) => ({
        threadId: ThreadId.make(threadId),
        tabs: tabIds.map((tabId) => ({
          runtimeTabId: `${epoch}:${tabId}`,
          snapshot: snapshot(threadId, tabId, titles[tabId]),
        })),
      })),
    });
  const join = (options: FakeViewerOptions = {}) =>
    new FakeViewer(server.connectViewer(), { threadId: ONE, ...options });
  const emit = (tabId: string, event: SharedTabEvent) => watching.get(tabId)?.onEvent(event);
  return {
    engine,
    owner,
    server,
    report,
    join,
    emit,
    watching,
    popups,
    states,
    uploads,
    openTab,
    closeTab,
    navigate,
    letAgentContinue,
    onThreads,
    binary,
  };
};

const messages = <T extends BrowserServerToViewer["type"]>(viewer: FakeViewer, type: T) =>
  viewer.received.filter(
    (message): message is Extract<BrowserServerToViewer, { type: T }> => message.type === type,
  );
const failures = (viewer: FakeViewer) => messages(viewer, "failed").map(({ code }) => code);
const press = (phase: "down" | "up" = "down"): BrowserInputEvent => ({
  kind: "pointer",
  phase,
  x: 5,
  y: 5,
  view: 1,
  modifiers: 0,
  button: "left",
  buttons: phase === "down" ? 1 : 0,
  clickCount: 1,
});
const typed = (text: string): BrowserInputEvent => ({
  kind: "text",
  text: sensitive(text),
  replaceBefore: 0,
});
const use = (viewer: FakeViewer, tabId: string, event: BrowserInputEvent) =>
  viewer.send({ type: "input", tabId, event });
const controllerOf = (viewer: FakeViewer, tabId: string) =>
  messages(viewer, "control").findLast((message) => message.tabId === tabId)?.controller;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("tabs", () => {
  it("still shows a page to someone who comes back while it is being stopped", async () => {
    const { join, report, engine, watching } = setup();
    const { promise, resolve } = Promise.withResolvers<void>();
    engine.watch.mockImplementationOnce(async (tabId, options) => {
      watching.set(tabId, options);
      await promise;
    });
    const first = join();
    report({ [ONE]: ["a"] });
    await flush();
    first.close();
    await flush();
    join();
    report({ [ONE]: ["a"] });
    await flush();
    resolve();
    await flush();
    expect(engine.unwatch).toHaveBeenCalledOnce();
    expect(engine.watch).toHaveBeenCalledTimes(2);
    expect(watching.has("a:a")).toBe(true);
  });

  it("tells nothing about tabs until the list is known, then keeps the order", async () => {
    const { join, report, onThreads } = setup();
    const viewer = join();
    expect(onThreads).toHaveBeenLastCalledWith([ONE]);
    expect(messages(viewer, "tabs")).toEqual([]);

    report({ [ONE]: ["a", "b"] });
    report({ [ONE]: ["b", "c", "a"] });
    expect(viewer.latest("tabs")?.tabs.map(({ tabId }) => tabId)).toEqual(["a", "b", "c"]);
    const count = messages(viewer, "tabs").length;
    report({ [ONE]: ["a", "b", "c"] });
    expect(messages(viewer, "tabs")).toHaveLength(count);

    report({ [ONE]: ["c"] });
    expect(viewer.latest("tabs")?.tabs.map(({ tabId }) => tabId)).toEqual(["c"]);
  });

  it("prefers the page's own title and address over the list", async () => {
    const { join, report, owner, states } = setup();
    const viewer = join();
    report({ [ONE]: ["a"] });
    states.set("a:a", {
      navStatus: { kind: "Success", url: "https://new.example.test/", title: "New" } as never,
      canGoBack: true,
    });
    owner.tabChanged("a:a");
    await vi.advanceTimersByTimeAsync(200);
    expect(viewer.latest("tabs")?.tabs[0]).toMatchObject({
      url: "https://new.example.test/",
      title: "New",
      canGoBack: true,
    });
  });

  it("sends at most five lists a second for changing titles, and always the last one", async () => {
    const { join, report, owner, states } = setup();
    const viewer = join();
    report({ [ONE]: ["a"] });
    await flush();
    const before = messages(viewer, "tabs").length;
    for (let at = 0; at < 1_000; at += 1) {
      states.set("a:a", {
        navStatus: { kind: "Success", url: "https://a.example.test/", title: `t${at}` } as never,
      });
      owner.tabChanged("a:a");
      report({ [ONE]: ["a"] }, "a", { a: `listed ${at}` });
      await vi.advanceTimersByTimeAsync(1);
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(messages(viewer, "tabs").length - before).toBeLessThanOrEqual(7);
    expect(viewer.latest("tabs")?.tabs[0]?.title).toBe("t999");
    // A tab that comes or goes is never late.
    report({ [ONE]: ["a", "b"] });
    expect(viewer.latest("tabs")?.tabs).toHaveLength(2);
  });

  it("shows a pop-up behind its opener, shares control and closes it", async () => {
    const { join, report, owner, popups, engine } = setup();
    const viewer = join();
    report({ [ONE]: ["a", "b"] });
    await flush();
    use(viewer, "a", press());
    const page = {
      url: "https://popup.example.test/",
      title: "Sign in",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    } as never;
    popups.set("a:a", [{ tabId: "popup-1", page }]);
    owner.tabChanged("a:a");
    expect(
      viewer.latest("tabs")?.tabs.map(({ tabId, openerTabId }) => [tabId, openerTabId]),
    ).toEqual([
      ["a", null],
      ["popup-1", "a"],
      ["b", null],
    ]);
    expect(controllerOf(viewer, "popup-1")).toMatchObject({ viewerId: viewer.viewerId });

    viewer.send({ type: "tab-close", tabId: "popup-1" });
    expect(engine.closePopup).toHaveBeenCalledWith("popup-1");
    popups.set("a:a", []);
    owner.tabChanged("a:a");
    expect(viewer.latest("tabs")?.tabs.map(({ tabId }) => tabId)).toEqual(["a", "b"]);
  });

  it("opens a tab, names it only once it is in the list, and hands it over", async () => {
    const { join, report, openTab } = setup();
    const viewer = join();
    report({ [ONE]: ["a"] });
    openTab.mockResolvedValue("n");
    viewer.send({ type: "tab-open", requestId: "r1", url: "example.test", profileId: null });
    await flush();
    expect(openTab).toHaveBeenCalledWith({
      threadId: ONE,
      url: "https://example.test/",
      profileId: null,
    });
    expect(viewer.latest("tab-opened")).toBeUndefined();
    report({ [ONE]: ["a", "n"] });
    await flush();
    expect(viewer.latest("tab-opened")).toMatchObject({ requestId: "r1", tabId: "n" });
    expect(controllerOf(viewer, "n")).toMatchObject({ viewerId: viewer.viewerId });
  });

  it("answers when a tab could not be opened or its profile does not exist", async () => {
    const { join, report, openTab } = setup();
    const viewer = join();
    report({ [ONE]: ["a"] });
    viewer.send({ type: "tab-open", requestId: "r1", url: null, profileId: null });
    viewer.send({ type: "tab-open", requestId: "r2", url: null, profileId: "made-up" });
    await flush();
    expect(messages(viewer, "failed").map(({ requestId, code }) => [requestId, code])).toEqual([
      ["r2", "unsupported"],
      ["r1", "failed"],
    ]);
    expect(openTab).toHaveBeenCalledTimes(1);
  });

  it("goes on with the same tab under its new name after a server restart", async () => {
    const { join, report, engine, watching } = setup();
    const viewer = join();
    report({ [ONE]: ["a"] });
    await flush();
    report({ [ONE]: ["a"] }, "b");
    await flush();
    expect(engine.unwatch).toHaveBeenCalledWith("a:a");
    expect([...watching.keys()]).toEqual(["b:a"]);
    use(viewer, "a", press());
    expect(engine.input).toHaveBeenLastCalledWith("b:a", expect.anything());
  });

  it("watches a page again after it was closed under it", async () => {
    const { join, report, engine, emit } = setup();
    join();
    report({ [ONE]: ["a"] });
    await flush();
    emit("a:a", { type: "closed" });
    await vi.advanceTimersByTimeAsync(600);
    expect(engine.watch).toHaveBeenCalledTimes(2);
  });
});

describe("addresses", () => {
  it.each([
    "file:///etc/hosts",
    "chrome://settings",
    "javascript:alert(1)",
    "data:text/html,hello",
    "cplane://settings",
    "about:blank",
  ])("refuses %s in a new tab, a tab and a pop-up", async (url) => {
    const { join, report, openTab, navigate, engine, popups, owner } = setup();
    const viewer = join();
    report({ [ONE]: ["a"] });
    popups.set("a:a", [{ tabId: "popup-1", page: { url: "", title: "" } as never }]);
    owner.tabChanged("a:a");
    viewer.send({ type: "tab-open", requestId: "r1", url, profileId: null });
    viewer.send({ type: "navigate", tabId: "a", action: { kind: "url", url } });
    viewer.send({ type: "navigate", tabId: "popup-1", action: { kind: "url", url } });
    await flush();
    expect(failures(viewer)).toEqual(Array(3).fill("address-not-allowed"));
    expect(openTab).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(engine.act).not.toHaveBeenCalled();
  });

  it("opens an allowed one after taking the turn", async () => {
    const { join, report, navigate, engine, states } = setup();
    const viewer = join();
    report({ [ONE]: ["a"] });
    states.set("a:a", {});
    viewer.send({
      type: "navigate",
      tabId: "a",
      action: { kind: "url", url: "https://example.test/x" },
    });
    viewer.send({ type: "navigate", tabId: "a", action: { kind: "back" } });
    await flush();
    expect(engine.takeTurn).toHaveBeenCalledWith("a:a");
    expect(navigate).toHaveBeenCalledWith("a:a", "https://example.test/x");
    expect(engine.act).toHaveBeenCalledWith("a:a", { kind: "back" });
  });
});

describe("control", () => {
  it("goes to whoever acts first, and a watcher takes it with a press only", async () => {
    const { join, report, engine } = setup();
    const first = join({ label: "First" });
    const second = join({ label: "Second" });
    report({ [ONE]: ["a"] });
    use(first, "a", typed("hello"));
    expect(controllerOf(second, "a")).toMatchObject({ viewerId: first.viewerId, label: "First" });

    use(second, "a", typed("nope"));
    expect(failures(second)).toEqual(["not-in-control"]);
    expect(engine.input).toHaveBeenCalledTimes(1);

    use(second, "a", press());
    expect(controllerOf(first, "a")).toMatchObject({ viewerId: second.viewerId });
    expect(engine.input.mock.calls.map(([, event]) => (event as { kind: string }).kind)).toEqual([
      "text",
      "release",
      "pointer",
    ]);
    expect(
      messages(first, "control")
        .at(-1)
        ?.watchers.map(({ label }) => label),
    ).toEqual(["First"]);
  });

  it("never queues what it refused", async () => {
    const { join, report, engine } = setup();
    const first = join();
    const second = join();
    report({ [ONE]: ["a"] });
    use(first, "a", press());
    use(second, "a", typed("refused text"));
    first.send({ type: "release-control", tabId: "a" });
    await flush();
    expect(controllerOf(second, "a")).toEqual({ kind: "nobody" });
    expect(JSON.stringify(engine.input.mock.calls)).not.toContain("refused text");
  });

  it("needs the button while someone types a password", async () => {
    const { join, report, engine, states, owner } = setup();
    const first = join();
    const second = join();
    report({ [ONE]: ["a"] });
    use(first, "a", press());
    states.set("a:a", { hold: { reason: "password", endsInMs: 90_000 } });
    owner.tabChanged("a:a");
    expect(messages(second, "control").at(-1)).toMatchObject({
      takeover: "button",
      hold: "password",
      holdEndsInMs: 90_000,
    });
    engine.input.mockClear();
    use(second, "a", press());
    second.send({ type: "navigate", tabId: "a", action: { kind: "back" } });
    second.send({ type: "tab-close", tabId: "a" });
    second.send({ type: "copy", tabId: "a", requestId: "c", cut: false });
    await flush();
    expect(failures(second)).toEqual(Array(4).fill("password-entry"));
    expect(engine.input).not.toHaveBeenCalled();
    expect(controllerOf(second, "a")).toMatchObject({ viewerId: first.viewerId });

    second.send({ type: "take-control", tabId: "a" });
    expect(engine.takeTurn).toHaveBeenCalledWith("a:a");
    expect(controllerOf(first, "a")).toMatchObject({ viewerId: second.viewerId });
  });

  it("needs the button as soon as a password field has the focus", async () => {
    const { join, report, states, owner, emit } = setup();
    const first = join();
    const second = join();
    report({ [ONE]: ["a"] });
    await flush();
    use(first, "a", press());
    states.set("a:a", { hold: { reason: "person", endsInMs: 9_000 } });
    emit("a:a", { type: "focus", field: "password", area: null });
    use(second, "a", press());
    expect(failures(second)).toEqual(["password-entry"]);
    owner.tabChanged("a:a");
  });

  it("belongs to the person at this machine when they use the tab", async () => {
    const { join, report, owner, states } = setup();
    const viewer = join();
    report({ [ONE]: ["a"] });
    use(viewer, "a", press());
    owner.usedHere("a:a");
    expect(controllerOf(viewer, "a")).toEqual({ kind: "owner" });
    use(viewer, "a", typed("no"));
    expect(failures(viewer)).toEqual(["not-in-control"]);

    // Someone who joins during their hold hears that too, but not of a hold of their own.
    states.set("a:a", { hold: { reason: "person", endsInMs: 5_000 } });
    viewer.close();
    const again = join();
    report({ [ONE]: ["a"] });
    expect(controllerOf(again, "a")).toEqual({ kind: "owner" });
    use(again, "a", press());
    again.close();
    const third = join();
    report({ [ONE]: ["a"] });
    expect(controllerOf(third, "a")).toEqual({ kind: "nobody" });
  });

  it("is free again when the viewer leaves, with nothing held down", async () => {
    const { join, report, engine } = setup();
    const first = join();
    const second = join();
    report({ [ONE]: ["a"] });
    use(first, "a", press());
    first.close();
    expect(controllerOf(second, "a")).toEqual({ kind: "nobody" });
    expect(engine.input).toHaveBeenLastCalledWith("a:a", { kind: "release" });
  });

  it("lets only the controller send the agent on", async () => {
    const { join, report, letAgentContinue, states, owner } = setup();
    const first = join();
    const second = join();
    report({ [ONE]: ["a"] });
    states.set("a:a", { agent: "waiting", hold: { reason: "person", endsInMs: 9_000 } });
    owner.tabChanged("a:a");
    expect(messages(first, "control").at(-1)?.agent).toBe("waiting");
    use(first, "a", press());
    second.send({ type: "let-agent-continue", tabId: "a" });
    expect(failures(second)).toEqual(["not-in-control"]);
    expect(letAgentContinue).not.toHaveBeenCalled();
    first.send({ type: "let-agent-continue", tabId: "a" });
    expect(letAgentContinue).toHaveBeenCalledWith("a:a");
  });

  it("gives the page the size of the controller only", async () => {
    const { join, report, engine } = setup();
    const first = join();
    const second = join();
    report({ [ONE]: ["a"] });
    await flush();
    const viewport = (viewer: FakeViewer, width: number) =>
      viewer.send({ type: "viewport", tabId: "a", mode: "follow", width, height: 600, scale: 1 });
    viewport(first, 900);
    viewport(second, 1200);
    expect(engine.resize).not.toHaveBeenCalled();
    use(first, "a", press());
    expect(engine.resize).toHaveBeenLastCalledWith("a:a", { width: 900, height: 600 });
    use(second, "a", press());
    expect(engine.resize).toHaveBeenLastCalledWith("a:a", { width: 1200, height: 600 });
    second.send({ type: "viewport", tabId: "a", mode: "keep", width: 400, height: 600, scale: 1 });
    expect(engine.resize).toHaveBeenLastCalledWith("a:a", null);
  });
});

describe("two threads", () => {
  it("refuses every ID of the other thread", async () => {
    const s = setup();
    const mine = s.join({ threadId: ONE });
    const other = s.join({ threadId: TWO });
    s.report({ [ONE]: ["a"], [TWO]: ["z"] });
    await flush();
    use(other, "z", press());
    s.emit("z:z", { type: "closed" });
    s.emit("a:z", {
      type: "prompt",
      promptId: "p-files",
      origin: "https://z.example.test",
      endsInMs: 60_000,
      prompt: { kind: "files", multiple: false, accept: [] },
    });
    s.emit("a:z", {
      type: "download",
      transferId: "d-1",
      name: "made-up.txt",
      mime: "text/plain",
      size: 4,
      path: "/made-up/never-read",
    });
    expect(messages(mine, "prompt")).toEqual([]);
    expect(messages(mine, "download")).toEqual([]);
    expect(
      messages(mine, "tabs")
        .at(-1)
        ?.tabs.map(({ tabId }) => tabId),
    ).toEqual(["a"]);
    s.engine.input.mockClear();
    s.engine.refresh.mockClear();
    s.engine.watch.mockClear();

    const attempts: ReadonlyArray<BrowserViewerToServer> = [
      { type: "watch", tabId: "z" },
      { type: "picture-request", tabId: "z" },
      { type: "viewport", tabId: "z", mode: "follow", width: 500, height: 500, scale: 1 },
      { type: "input", tabId: "z", event: press() },
      { type: "navigate", tabId: "z", action: { kind: "back" } },
      { type: "tab-close", tabId: "z" },
      { type: "take-control", tabId: "z" },
      { type: "release-control", tabId: "z" },
      { type: "let-agent-continue", tabId: "z" },
      { type: "copy", tabId: "z", requestId: "c", cut: false },
    ];
    for (const attempt of attempts) mine.send(attempt);
    await flush();
    expect(failures(mine)).toEqual(attempts.map(() => "unknown-tab"));

    mine.send({ type: "prompt-answer", promptId: "p-files", answer: { kind: "cancel" } });
    mine.upload("p-files", "made-up.txt", new Uint8Array(3));
    mine.send({ type: "download-accept", transferId: "d-1" });
    mine.send({ type: "transfer-cancel", transferId: "d-1", reason: "person" });
    await flush();
    expect(failures(mine).at(-1)).toBe("failed");
    expect(messages(mine, "transfer-cancel").map(({ reason }) => reason)).toEqual([
      "prompt-closed",
      "failed",
    ]);
    for (const used of [
      "input",
      "watch",
      "refresh",
      "resize",
      "act",
      "takeTurn",
      "copy",
    ] as const) {
      expect(s.engine[used], used).not.toHaveBeenCalled();
    }
    expect(s.engine.answer).not.toHaveBeenCalled();
    expect(s.engine.startUpload).not.toHaveBeenCalled();
    expect(s.engine.finishDownload).not.toHaveBeenCalled();
    expect(s.closeTab).not.toHaveBeenCalled();
    expect(s.letAgentContinue).not.toHaveBeenCalled();
    expect(controllerOf(other, "z")).toMatchObject({ viewerId: other.viewerId });
  });
});

describe("pictures", () => {
  it("captures only while someone watches", async () => {
    const { join, report, engine } = setup();
    const viewer = join();
    report({ [ONE]: ["a", "b"] });
    await flush();
    expect(engine.watch).toHaveBeenCalledTimes(1);
    viewer.send({ type: "watch", tabId: "b" });
    await flush();
    expect(engine.unwatch).toHaveBeenCalledWith("a:a");
    expect(engine.watch).toHaveBeenLastCalledWith("a:b", expect.anything());
    viewer.close();
    await flush();
    expect(engine.unwatch).toHaveBeenLastCalledWith("a:b");
  });

  it("has two on their way at most and then sends only the newest", async () => {
    const { join, report, engine, emit, binary } = setup();
    const viewer = join({ acknowledge: false });
    report({ [ONE]: ["a"] });
    await flush();
    for (let view = 1; view <= 6; view += 1) {
      emit("a:a", { type: "picture", picture: picture(view) });
    }
    // The viewer had room after the first, so that one no longer counts.
    expect(binary).toHaveLength(3);
    const acknowledged = engine.acknowledge.mock.calls.length;
    viewer.acknowledge(viewer.pictures[0]!.seq);
    viewer.acknowledge(viewer.pictures[1]!.seq);
    await flush();
    expect(viewer.pictures.at(-1)?.view).toBe(6);
    expect(engine.acknowledge.mock.calls.length).toBeGreaterThan(acknowledged);
    const order = viewer.pictures.map(({ seq }) => seq);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
  });

  it("asks for a fresh one for everyone who joins or asks", async () => {
    const { join, report, engine } = setup();
    const viewer = join();
    report({ [ONE]: ["a"] });
    await flush();
    join();
    await flush();
    expect(engine.watch).toHaveBeenCalledTimes(1);
    expect(engine.refresh).toHaveBeenCalledTimes(1);
    viewer.send({ type: "picture-request", tabId: "a" });
    await flush();
    expect(engine.refresh).toHaveBeenCalledTimes(2);
  });

  it("sends a small copy only while both kinds of viewer watch", async () => {
    const { join, report, engine, emit } = setup();
    const normal = join();
    report({ [ONE]: ["a"] });
    await flush();
    emit("a:a", { type: "picture", picture: picture() });
    expect(normal.pictures.at(-1)?.audience).toBe("all");

    const low = join({ quality: "low" });
    await flush();
    emit("a:a", { type: "picture", picture: picture() });
    expect(normal.pictures.at(-1)).toMatchObject({ audience: "normal", quality: "normal" });
    expect(low.pictures.at(-1)).toMatchObject({ audience: "low", quality: "low" });
    emit("a:a", { type: "picture", picture: picture(1, "sharp") });
    expect(low.pictures.at(-1)).toMatchObject({ audience: "all", quality: "sharp" });

    normal.close();
    await flush();
    expect(engine.setMode).toHaveBeenLastCalledWith("a:a", "low");
  });
});

describe("prompts and files", () => {
  const filesPrompt = (promptId: string, multiple = true): SharedTabEvent => ({
    type: "prompt",
    promptId,
    origin: "https://a.example.test",
    endsInMs: 600_000,
    prompt: { kind: "files", multiple, accept: [] },
  });

  it("shows a question to late joiners and takes one answer from the controller", async () => {
    const { join, report, engine, emit } = setup();
    const first = join();
    report({ [ONE]: ["a"] });
    await flush();
    use(first, "a", press());
    emit("a:a", {
      type: "prompt",
      promptId: "p1",
      origin: "https://a.example.test",
      endsInMs: 60_000,
      prompt: { kind: "site-login", realm: "Made up", proxy: false },
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const second = join();
    expect(second.latest("prompt")).toMatchObject({ promptId: "p1", endsInMs: 50_000 });
    const answer = {
      kind: "site-login" as const,
      user: sensitive("made-up user"),
      password: sensitive("made-up password"),
    };
    second.send({ type: "prompt-answer", promptId: "p1", answer });
    expect(failures(second)).toEqual(["not-in-control"]);
    first.send({ type: "prompt-answer", promptId: "p1", answer });
    await flush();
    expect(engine.answer.mock.calls).toEqual([
      ["a:a", "p1", { kind: "site-login", user: "made-up user", password: "made-up password" }],
    ]);
    emit("a:a", { type: "prompt-closed", promptId: "p1", reason: "answered" });
    expect(second.latest("prompt-closed")).toMatchObject({ promptId: "p1", reason: "answered" });
  });

  it("removes the files of an answer the page did not take", async () => {
    const { join, report, engine, emit, uploads } = setup();
    const viewer = join();
    report({ [ONE]: ["a"] });
    await flush();
    emit("a:a", filesPrompt("p1"));
    const file = viewer.upload("p1", "made-up.txt", new Uint8Array(3));
    await flush();
    engine.answer.mockResolvedValueOnce(false);
    const answer = { kind: "files" as const, transferIds: [file] };
    viewer.send({ type: "prompt-answer", promptId: "p1", answer });
    await flush();
    expect(failures(viewer)).toEqual(["failed"]);
    expect(uploads[0]?.discard).toHaveBeenCalledOnce();
  });

  it("gives an upload to its own question only and removes it afterwards", async () => {
    const { join, report, engine, emit, uploads } = setup();
    const viewer = join();
    report({ [ONE]: ["a"] });
    await flush();
    emit("a:a", filesPrompt("p1"));
    emit("a:a", filesPrompt("p2"));
    const used = viewer.upload("p1", "used.txt", new Uint8Array(300_000));
    const unused = viewer.upload("p1", "unused.txt", new Uint8Array(3));
    await flush();
    const answer = { kind: "files" as const, transferIds: [used] };
    viewer.send({ type: "prompt-answer", promptId: "p2", answer });
    await flush();
    expect(engine.answer).not.toHaveBeenCalled();
    expect(failures(viewer)).toEqual(["failed"]);

    viewer.send({ type: "prompt-answer", promptId: "p1", answer });
    await flush();
    expect(engine.answer).toHaveBeenCalledWith("a:a", "p1", {
      kind: "files",
      paths: ["/made-up/used.txt"],
    });
    emit("a:a", { type: "prompt-closed", promptId: "p1", reason: "answered" });
    await flush();
    expect(unused).toBeTruthy();
    expect(uploads.map(({ discard }) => discard.mock.calls.length)).toEqual([0, 1]);
    emit("a:a", { type: "navigated" });
    await flush();
    expect(uploads[0]?.discard).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the viewer leaves", (s: ReturnType<typeof setup>, viewer: FakeViewer) => (viewer.close(), s)],
    ["the tab closes", (s: ReturnType<typeof setup>) => (s.report({ [ONE]: ["b"] }), s)],
    ["the connection is lost", (s: ReturnType<typeof setup>) => (s.owner.disconnected(), s)],
  ])("removes every upload when %s", async (_name, end) => {
    const s = setup();
    const viewer = s.join();
    s.report({ [ONE]: ["a", "b"] });
    await flush();
    s.emit("a:a", filesPrompt("p1"));
    const used = viewer.upload("p1", "used.txt", new Uint8Array(3));
    await flush();
    viewer.send({
      type: "prompt-answer",
      promptId: "p1",
      answer: { kind: "files", transferIds: [used] },
    });
    viewer.upload("p1", "unused.txt", new Uint8Array(3));
    await flush();
    // Answered, so the page has the file, and the rest of the question is gone.
    s.emit("a:a", { type: "prompt-closed", promptId: "p1", reason: "answered" });
    end(s, viewer);
    await flush();
    expect(s.uploads.map(({ discard }) => discard.mock.calls.length)).toEqual([1, 1]);
  });

  it("removes a download when the last person who could want it leaves", async () => {
    const { join, report, engine, emit } = setup();
    const first = join();
    const second = join({ features: ["clipboard"] });
    report({ [ONE]: ["a"] });
    await flush();
    emit("a:a", {
      type: "download",
      transferId: "d1",
      name: "made-up.txt",
      mime: "text/plain",
      size: 4,
      path: "/made-up/never-read",
    });
    expect(first.latest("download")?.name.reveal()).toBe("made-up.txt");
    expect(second.latest("download")).toBeUndefined();
    expect(engine.finishDownload).not.toHaveBeenCalled();
    first.close();
    expect(engine.finishDownload).toHaveBeenCalledWith("a:a", "d1");
  });

  it("gives copied text to the one who asked", async () => {
    const { join, report } = setup();
    const first = join();
    const second = join();
    report({ [ONE]: ["a"] });
    first.send({ type: "copy", tabId: "a", requestId: "c1", cut: false });
    await flush();
    expect(first.latest("clipboard")?.text.reveal()).toBe("made-up selection");
    expect(second.latest("clipboard")).toBeUndefined();
  });
});
