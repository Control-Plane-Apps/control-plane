import * as NodeEvents from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createSharedTabs, type SharedTabEvent } from "./SharedTabs.ts";
import { MAX_TRANSFER_BYTES } from "./TransferFiles.ts";

const makeContents = (id: number, session = new NodeEvents.EventEmitter()) => {
  const contents = Object.assign(new NodeEvents.EventEmitter(), {
    id,
    session,
    destroyed: false,
    isDestroyed: () => contents.destroyed,
    getType: () => "webview",
    getURL: () => "https://example.test/",
    getTitle: () => "Made up",
    isLoading: () => false,
    getZoomFactor: () => 1,
    navigationHistory: { canGoBack: () => true, canGoForward: () => false },
    mainFrame: { framesInSubtree: [] },
    insertCSS: vi.fn(async () => "css"),
    removeInsertedCSS: vi.fn(async () => undefined),
    insertText: vi.fn(async () => undefined),
    sendInputEvent: vi.fn(),
  });
  return contents;
};

const makePopup = (id: number) => {
  const window = Object.assign(new NodeEvents.EventEmitter(), {
    webContents: makeContents(id),
    isDestroyed: () => false,
    isVisible: () => false,
    show: vi.fn(),
    close: vi.fn(),
    destroy: vi.fn(),
    setContentSize: vi.fn(),
  });
  return window;
};

const frame = {
  data: Buffer.from("made up picture").toString("base64"),
  sessionId: 1,
  metadata: { deviceWidth: 900, deviceHeight: 600, timestamp: 0 },
};

const setup = () => {
  const contents = makeContents(1);
  const page = { current: contents as ReturnType<typeof makeContents> | null, connects: true };
  const send = vi.fn(async (method: string, _params?: object, _sessionId?: string) =>
    method === "Runtime.evaluate" ? { result: { value: [900, 600] } } : {},
  );
  const stopPainting = vi.fn(async () => undefined);
  const files = {
    clean: vi.fn(),
    reserve: vi.fn((_tabId: string, name: string) => `/tmp/made-up/${name}`),
    openUpload: vi.fn(async (path: string) => ({ path }) as never),
    remove: vi.fn(async () => undefined),
    removeAll: vi.fn(),
    removeTab: vi.fn(async () => undefined),
  };
  const takeTurn = vi.fn(async (_tabId: string) => undefined);
  const onHostedChange = vi.fn();
  const connect = vi.fn(async () => {
    if (!page.connects) throw new Error("developer tools are open");
    return send;
  });
  const shared = createSharedTabs({
    isMac: true,
    files,
    contentsOf: () => page.current as never,
    connect,
    keepPainting: async () => stopPainting,
    takeTurn,
    onPress: async () => undefined,
    display: () => ({ width: 1000, height: 800, scaleFactor: 2 }),
    onHostedChange,
  });
  const events: Array<SharedTabEvent> = [];
  const watcher = {
    mode: "normal",
    onEvent: (event: SharedTabEvent) => events.push(event),
  } as const;
  const act = () => shared.input("tab", { kind: "text", text: "a", replaceBefore: 0 });
  const chooserEnabled = () =>
    send.mock.calls
      .filter(([method]) => method === "Page.setInterceptFileChooserDialog")
      .map(([, params]) => (params as { enabled: boolean }).enabled)
      .at(-1);
  const download = (bytes = 5, total = bytes) => {
    const received = { bytes };
    const item = Object.assign(new NodeEvents.EventEmitter(), {
      getFilename: () => "../made up.bin",
      received,
      refused: vi.fn(),
      getTotalBytes: () => total,
      getReceivedBytes: () => received.bytes,
      getMimeType: () => "application/octet-stream",
      setSavePath: vi.fn(),
      cancel: vi.fn(),
    });
    contents.session.emit("will-download", { preventDefault: item.refused }, item, contents);
    return item;
  };
  return {
    shared,
    contents,
    page,
    send,
    stopPainting,
    files,
    takeTurn,
    onHostedChange,
    connect,
    events,
    watcher,
    act,
    chooserEnabled,
    download,
    types: () => events.map((event) => event.type),
  };
};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("tabs people watch from elsewhere", () => {
  it("does not touch a tab nobody watches", async () => {
    const { shared, contents, connect, send, act } = setup();
    await act();
    await shared.pageAttached("tab");
    expect(shared.message(1, "Page.screencastFrame", frame, undefined)).toBe(false);
    expect(shared.usedRemotely("tab")).toBe(false);
    expect(connect).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(contents.eventNames()).toEqual([]);
  });

  it("starts pictures once a watched tab has a page, and leaves nothing behind", async () => {
    const { shared, contents, page, stopPainting, send, events, watcher, onHostedChange, types } =
      setup();
    page.current = null;
    await shared.watch("tab", watcher);
    expect(onHostedChange).toHaveBeenLastCalledWith([{ tabId: "tab", size: null }]);
    expect(send).not.toHaveBeenCalled();

    page.current = contents;
    await shared.pageAttached("tab");
    expect(shared.message(1, "Page.screencastFrame", frame, undefined)).toBe(true);
    expect(types()).toContain("picture");
    expect(events.find((event) => event.type === "page")).toMatchObject({
      page: { title: "Made up", canGoBack: true },
    });

    await shared.unwatch("tab");
    expect(onHostedChange).toHaveBeenLastCalledWith([]);
    expect(stopPainting).toHaveBeenCalledOnce();
    expect(contents.eventNames()).toEqual([]);
    expect(contents.removeInsertedCSS).toHaveBeenCalledWith("css");
    const before = events.length;
    shared.message(1, "Page.screencastFrame", frame, undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(events).toHaveLength(before);
  });

  it("tries again while developer tools keep Chromium busy", async () => {
    const { shared, page, watcher, send, types } = setup();
    page.connects = false;
    await shared.watch("tab", watcher);
    expect(send).not.toHaveBeenCalled();
    page.connects = true;
    await vi.advanceTimersByTimeAsync(1_000);
    shared.message(1, "Page.screencastFrame", frame, undefined);
    expect(types()).toContain("picture");
  });

  it("finishes one connection to a page before it starts the next", async () => {
    const { shared, watcher, send, stopPainting } = setup();
    await shared.watch("tab", watcher);
    const { promise, resolve } = Promise.withResolvers<undefined>();
    stopPainting.mockImplementationOnce(() => promise);
    const leaving = shared.unwatch("tab");
    const watching = shared.watch("tab", watcher);
    await vi.advanceTimersByTimeAsync(1_000);
    resolve(undefined);
    await Promise.all([leaving, watching]);
    const last = (method: string) =>
      send.mock.calls.map(([sent]) => sent).lastIndexOf(method as never);
    expect(last("Page.enable")).toBeGreaterThan(last("Page.disable"));
    expect(send.mock.calls.findLast(([method]) => method === "Target.setAutoAttach")).toEqual([
      "Target.setAutoAttach",
      expect.objectContaining({ autoAttach: true }),
    ]);
  });

  it("does not wait for ever for a page that hangs", async () => {
    const { shared, watcher, connect, stopPainting } = setup();
    await shared.watch("tab", watcher);
    stopPainting.mockImplementationOnce(() => new Promise(() => undefined));
    void shared.unwatch("tab");
    void shared.watch("tab", watcher);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  describe("when the viewer leaves with a page dialog open", () => {
    /** Like Chromium: a dialog of the page holds back the answer to the release. */
    const setupDialog = (hangs = false) => {
      const all = setup();
      const native = vi.fn();
      all.contents.on("-run-dialog", native);
      const answers: Array<unknown> = [];
      const confirm = (answered: () => void = () => {}) =>
        all.contents.emit("-run-dialog", { dialogType: "confirm" }, (accepted: boolean) => {
          answers.push(accepted);
          answered();
        });
      const { send } = all;
      const usual = send.getMockImplementation()!;
      let answerRelease = () => {};
      send.mockImplementation(async (method, params, sessionId) => {
        if ((params as { type?: string } | undefined)?.type === "mouseReleased") {
          await new Promise<void>((resolve) => {
            answerRelease = resolve;
            if (!hangs) confirm(resolve);
          });
        }
        return usual(method, params, sessionId);
      });
      const at = { kind: "pointer", x: 5, y: 5, modifiers: 0, button: "left", clickCount: 1 };
      const pointer = (phase: "down" | "up") =>
        all.shared.input("tab", {
          ...at,
          phase,
          buttons: phase === "down" ? 1 : 0,
          view: all.shared.view("tab") ?? 0,
        } as never);
      const returns = async () => {
        all.events.length = 0;
        await all.shared.watch("tab", all.watcher);
        all.shared.message(1, "Page.screencastFrame", frame, undefined);
      };
      return { ...all, native, answers, confirm, pointer, returns, answer: () => answerRelease() };
    };

    it("closes it, and the viewer gets a picture on the way back", async () => {
      const { shared, watcher, native, answers, pointer, returns, types } = setupDialog();
      await shared.watch("tab", watcher);
      await pointer("down");
      void pointer("up");
      await vi.advanceTimersByTimeAsync(0);
      expect(types()).toContain("prompt");
      const left = vi.fn();
      void shared.unwatch("tab").then(left);
      await vi.advanceTimersByTimeAsync(0);
      expect(left).toHaveBeenCalled();
      expect(answers).toEqual([false]);
      await returns();
      expect(types()).toContain("picture");
      expect(native).not.toHaveBeenCalled();
    });

    it("shows none here that the release itself opens", async () => {
      const { shared, watcher, native, answers, confirm, pointer } = setupDialog();
      await shared.watch("tab", watcher);
      await pointer("down");
      await shared.unwatch("tab");
      expect(answers).toEqual([false]);
      expect(native).not.toHaveBeenCalled();
      confirm();
      expect(native).toHaveBeenCalledOnce();
    });

    it("waits only a moment for a page that does not answer the release", async () => {
      const all = setupDialog(true);
      const { shared, watcher, native, answers, confirm, pointer, returns, types } = all;
      await shared.watch("tab", watcher);
      await pointer("down");
      const left = vi.fn();
      void shared.unwatch("tab").then(left);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(left).toHaveBeenCalled();
      // The page wakes up late, and nobody is there.
      confirm();
      expect(answers).toEqual([false]);
      expect(native).not.toHaveBeenCalled();
      await returns();
      all.answer();
      await vi.advanceTimersByTimeAsync(0);
      confirm();
      expect(types()).toEqual(expect.arrayContaining(["picture", "prompt"]));
      await shared.unwatch("tab");
      confirm();
      expect(native).toHaveBeenCalledOnce();
    });

    it("keeps a late answer away from the next press", async () => {
      const { shared, watcher, pointer, returns, answer, send } = setupDialog(true);
      const drags = () =>
        send.mock.calls
          .filter(([method]) => method === "Input.setInterceptDrags")
          .map(([, params]) => (params as { enabled: boolean }).enabled);
      await shared.watch("tab", watcher);
      await pointer("down");
      void shared.unwatch("tab");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(drags()).toEqual([true, false]);
      await returns();
      await pointer("down");
      answer();
      await vi.advanceTimersByTimeAsync(0);
      expect(drags()).toEqual([true, false, true]);
    });
  });

  it("stops for good when the watcher leaves while it connects", async () => {
    const { shared, connect, stopPainting, watcher, contents, send } = setup();
    const { promise, resolve } = Promise.withResolvers<void>();
    connect.mockImplementationOnce(async () => {
      await promise;
      return send;
    });
    const watching = shared.watch("tab", watcher);
    await vi.advanceTimersByTimeAsync(0);
    await shared.unwatch("tab");
    resolve();
    await watching;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(connect).toHaveBeenCalledOnce();
    expect(stopPainting).not.toHaveBeenCalled();
    expect(contents.eventNames()).toEqual([]);
  });

  it("takes the turn for remote input, and does not take its echo for a local person", async () => {
    const { shared, watcher, act, takeTurn } = setup();
    await shared.watch("tab", watcher);
    await act();
    expect(takeTurn).toHaveBeenCalledExactlyOnceWith("tab");
    expect(shared.noteInput("tab")).toBe(true);
    expect(shared.usedRemotely("tab")).toBe(true);
  });

  it("knows a remote press the page reports late, and a local one at once", async () => {
    const { shared, watcher, send } = setup();
    await shared.watch("tab", watcher);
    shared.message(1, "Page.screencastFrame", frame, undefined);
    const press = async (x: number) => {
      const view = shared.view("tab") ?? 0;
      const at = { x, y: 20, view, modifiers: 0, button: "left", clickCount: 1 } as const;
      await shared.input("tab", { kind: "pointer", phase: "down", buttons: 1, ...at });
      await shared.input("tab", { kind: "pointer", phase: "up", buttons: 0, ...at });
    };
    await press(10);
    await press(40);
    expect(send.mock.calls.filter(([method]) => method === "Input.dispatchMouseEvent")).not.toEqual(
      [],
    );
    await vi.advanceTimersByTimeAsync(5_000);
    const reported = (x: number) =>
      shared.noteInput("tab", { kind: "pointer", x, y: 20, button: 0 });
    expect(reported(10)).toBe(true);
    expect(reported(40)).toBe(true);
    expect(shared.usedRemotely("tab")).toBe(true);
    await press(10);
    expect(reported(300)).toBe(false);
    expect(shared.usedRemotely("tab")).toBe(false);
  });

  it("drops typing that still waits when another page comes", async () => {
    const { shared, watcher, act, takeTurn, contents } = setup();
    await shared.watch("tab", watcher);
    const { promise, resolve } = Promise.withResolvers<undefined>();
    takeTurn.mockImplementationOnce(() => promise);
    const waiting = [act(), act()];
    contents.emit("did-navigate");
    resolve(undefined);
    await Promise.all(waiting);
    expect(contents.insertText).not.toHaveBeenCalled();
    await act();
    expect(contents.insertText).toHaveBeenCalledOnce();
  });

  it("gives questions to the person at this machine for 10 seconds after they act", async () => {
    const { shared, watcher, act, chooserEnabled } = setup();
    await shared.watch("tab", watcher);
    expect(chooserEnabled()).toBe(true);
    expect(shared.noteInput("tab")).toBe(false);
    expect(shared.usedRemotely("tab")).toBe(false);
    expect(chooserEnabled()).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(shared.usedRemotely("tab")).toBe(true);
    expect(chooserEnabled()).toBe(true);

    shared.noteInput("tab");
    await act();
    expect(shared.usedRemotely("tab")).toBe(true);
  });

  it("limits a requested size to what this window can paint", async () => {
    const { shared, watcher } = setup();
    await shared.watch("tab", watcher);
    const resized = async (size: { width: number; height: number } | null) => {
      shared.resize("tab", size);
      await vi.advanceTimersByTimeAsync(300);
      return shared.hosted()[0]?.size;
    };
    expect(await resized({ width: 1100, height: 500 })).toEqual({ width: 1100, height: 500 });
    expect(await resized({ width: 5000, height: 50 })).toEqual({ width: 1250, height: 200 });
    expect(await resized(null)).toBeNull();
  });

  it("does not move the page under a button that is still down", async () => {
    const { shared, watcher } = setup();
    await shared.watch("tab", watcher);
    const press = (phase: "down" | "up") =>
      shared.input("tab", {
        kind: "pointer",
        phase,
        x: 5,
        y: 5,
        view: shared.view("tab") ?? 0,
        modifiers: 0,
        button: "left",
        buttons: phase === "down" ? 1 : 0,
        clickCount: 1,
      });
    shared.resize("tab", { width: 1100, height: 500 });
    await press("down");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(shared.hosted()[0]?.size).toBeNull();
    await press("up");
    await vi.advanceTimersByTimeAsync(300);
    expect(shared.hosted()[0]?.size).toEqual({ width: 1100, height: 500 });

    shared.resize("tab", { width: 700, height: 500 });
    await shared.unwatch("tab");
    await vi.advanceTimersByTimeAsync(300);
    expect(shared.hosted()).toEqual([]);
  });

  it("offers a finished download and removes its file afterwards", async () => {
    const { shared, watcher, events, files, download } = setup();
    await shared.watch("tab", watcher);
    const item = download();
    expect(item.setSavePath).toHaveBeenCalledWith("/tmp/made-up/made up.bin");
    item.emit("done", {}, "completed");
    const offered = events.find((event) => event.type === "download");
    expect(offered).toMatchObject({ name: "made up.bin", size: 5 });
    shared.finishDownload("tab", offered!.transferId);
    expect(files.remove).toHaveBeenCalledExactlyOnceWith("/tmp/made-up/made up.bin");

    download().emit("done", {}, "completed");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(files.remove).toHaveBeenCalledTimes(2);
  });

  it("refuses a download that is too large and leaves local ones alone", async () => {
    const { shared, watcher, events, download } = setup();
    await shared.watch("tab", watcher);
    const large = download(MAX_TRANSFER_BYTES + 1);
    expect(large.cancel).toHaveBeenCalled();
    large.emit("done", {}, "cancelled");
    expect(events.at(-1)).toEqual({ type: "download-failed", reason: "too-large" });
    shared.noteInput("tab");
    expect(download().setSavePath).not.toHaveBeenCalled();
  });

  it("keeps only a few downloads of a tab, and takes new ones after those are gone", async () => {
    const { shared, watcher, events, types, download } = setup();
    await shared.watch("tab", watcher);
    const items = Array.from({ length: 300 }, () => download());
    expect(items.filter((item) => item.refused.mock.calls.length === 0)).toHaveLength(5);
    expect(types().filter((type) => type === "download-failed")).toHaveLength(295);
    for (const item of items.slice(0, 5)) item.emit("done", {}, "completed");
    expect(download().refused).toHaveBeenCalled();

    shared.finishDownload("tab", events.find((event) => event.type === "download")!.transferId);
    const next = download();
    expect(next.refused).not.toHaveBeenCalled();
    next.emit("done", {}, "completed");
    expect(types().at(-1)).toBe("download");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(download().refused).not.toHaveBeenCalled();
  });

  it("stops the download that goes past the space of a tab, also of unknown size", async () => {
    const { shared, watcher, events, files, download } = setup();
    await shared.watch("tab", watcher);
    const most = 90 * 1024 * 1024;
    download(most).emit("done", {}, "completed");
    download(most).emit("done", {}, "completed");
    const growing = download(0);
    expect(growing.cancel).not.toHaveBeenCalled();
    growing.received.bytes = 30 * 1024 * 1024;
    growing.emit("updated", {}, "progressing");
    expect(growing.cancel).toHaveBeenCalledOnce();
    growing.emit("done", {}, "cancelled");
    expect(events.at(-1)).toEqual({ type: "download-failed", reason: "failed" });
    expect(files.remove).toHaveBeenCalledOnce();
    const small = download();
    small.emit("done", {}, "completed");
    expect(events.at(-1)).toMatchObject({ type: "download" });
  });

  it("ends a download that receives nothing for minutes, and no slow one", async () => {
    const { shared, watcher, events, download } = setup();
    await shared.watch("tab", watcher);
    const [slow, ...stuck] = Array.from({ length: 5 }, () => download(0));
    expect(download().refused).toHaveBeenCalled();
    for (let minute = 0; minute < 6; minute += 1) {
      await vi.advanceTimersByTimeAsync(59_000);
      slow!.received.bytes += 1;
      for (const item of [slow!, ...stuck]) item.emit("updated", {}, "progressing");
    }
    expect(slow!.cancel).not.toHaveBeenCalled();
    for (const item of stuck) {
      expect(item.cancel).toHaveBeenCalledOnce();
      item.emit("done", {}, "cancelled");
    }
    expect(events.at(-1)).toEqual({ type: "download-failed", reason: "failed" });
    expect(download().refused).not.toHaveBeenCalled();
    slow!.emit("done", {}, "completed");
    await vi.advanceTimersByTimeAsync(180_000);
    expect(slow!.cancel).not.toHaveBeenCalled();
  });

  it("counts downloads of pop-ups with the page that opened them", async () => {
    const { shared, contents, watcher, download } = setup();
    await shared.watch("tab", watcher);
    const popup = makePopup(2);
    shared.popupOpened("tab", popup as never);
    for (let count = 0; count < 5; count += 1) download();
    const refused = vi.fn();
    const item = { getFilename: () => "a.txt" };
    contents.session.emit("will-download", { preventDefault: refused }, item, popup.webContents);
    expect(refused).toHaveBeenCalled();
  });

  it("refuses a download when the disk is full, and lets no error out", async () => {
    const { shared, watcher, events, files, download } = setup();
    await shared.watch("tab", watcher);
    files.reserve.mockImplementationOnce(() => {
      throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
    });
    expect(download().refused).toHaveBeenCalledOnce();
    expect(events.at(-1)).toEqual({ type: "download-failed", reason: "failed" });
    expect(download().refused).not.toHaveBeenCalled();
  });

  it("stops running downloads when their tab closes", async () => {
    const { shared, watcher, files, download } = setup();
    await shared.watch("tab", watcher);
    const running = download();
    await shared.tabClosed("tab");
    expect(running.cancel).toHaveBeenCalledOnce();
    running.emit("done", {}, "cancelled");
    expect(files.remove).toHaveBeenCalledOnce();
  });

  it("takes files only for an open question, and only as many as it wants", async () => {
    const { shared, watcher, events } = setup();
    await shared.watch("tab", watcher);
    const file = { name: "a.txt", size: 4 };
    expect(await shared.startUpload("tab", "unknown", file, 0)).toBeNull();
    shared.message(
      1,
      "Page.fileChooserOpened",
      { backendNodeId: 7, mode: "selectSingle" },
      undefined,
    );
    await vi.advanceTimersByTimeAsync(0);
    const asked = events.find((event) => event.type === "prompt")!;
    expect(await shared.startUpload("tab", asked.promptId, file, 0)).not.toBeNull();
    expect(await shared.startUpload("tab", asked.promptId, file, 1)).toBeNull();
    expect(
      await shared.startUpload("tab", asked.promptId, { ...file, size: MAX_TRANSFER_BYTES + 1 }, 0),
    ).toBeNull();
  });

  it("shows pop-ups as tabs, and on this machine once its own person acts", async () => {
    const { shared, watcher, events } = setup();
    await shared.watch("tab", watcher);
    const popup = makePopup(2);
    shared.popupOpened("tab", popup as never);
    const opened = events.find((event) => event.type === "popup")!;
    const popupEvents: Array<string> = [];
    await shared.watch(opened.tabId, {
      mode: "low",
      onEvent: (event) => popupEvents.push(event.type),
    });
    shared.message(2, "Page.screencastFrame", frame, undefined);
    expect(popupEvents).toContain("picture");
    // The app window does not host pop-ups, so it is not told about them.
    expect(shared.hosted()).toEqual([{ tabId: "tab", size: null }]);
    expect(popup.show).not.toHaveBeenCalled();
    shared.noteInput("tab");
    expect(popup.show).toHaveBeenCalledOnce();
    popup.emit("closed");
    expect(popupEvents.at(-1)).toBe("closed");
  });

  it("closes everything with the tab, also windows nobody saw", async () => {
    const { shared, watcher, types, files, onHostedChange, contents } = setup();
    await shared.watch("tab", watcher);
    const popup = makePopup(2);
    shared.popupOpened("tab", popup as never);
    await shared.tabClosed("tab");
    expect(types().at(-1)).toBe("closed");
    expect(popup.destroy).toHaveBeenCalledOnce();
    expect(files.removeTab).toHaveBeenCalledWith("tab");
    expect(onHostedChange).toHaveBeenLastCalledWith([]);
    expect(contents.eventNames()).toEqual([]);
  });

  it("comes back after the connection to Chromium was lost", async () => {
    const { shared, watcher, events } = setup();
    await shared.watch("tab", watcher);
    await shared.connectionLost(1);
    expect(shared.message(1, "Page.screencastFrame", frame, undefined)).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    events.length = 0;
    shared.message(1, "Page.screencastFrame", frame, undefined);
    expect(events.map((event) => event.type)).toContain("picture");
  });

  it("tells which tab the person at this machine used, watched or not", async () => {
    const { shared, watcher, act } = setup();
    const notices: unknown[] = [];
    const unsubscribe = shared.subscribe((notice) => notices.push(notice));
    shared.noteInput("tab");
    await shared.watch("tab", watcher);
    await act();
    shared.noteInput("tab");
    expect(notices).toEqual([{ type: "local-input", tabId: "tab" }]);
    await vi.advanceTimersByTimeAsync(5_000);
    shared.noteInput("tab");
    expect(notices).toHaveLength(2);
    unsubscribe();
    shared.noteInput("tab");
    expect(notices).toHaveLength(2);
  });

  it("lists pop-ups, and tells when one opens, moves or closes", () => {
    const { shared } = setup();
    const notice = vi.fn();
    shared.subscribe(notice);
    const window = makePopup(2);
    shared.popupOpened("tab", window as never);
    expect(notice.mock.calls).toEqual([[{ type: "popups", tabId: "tab" }]]);
    expect(shared.popups("tab")).toMatchObject([
      { tabId: expect.stringMatching(/^popup-/), page: { title: "Made up" } },
    ]);
    window.webContents.emit("did-navigate");
    expect(notice).toHaveBeenCalledTimes(2);
    window.emit("closed");
    expect(notice).toHaveBeenCalledTimes(3);
    expect(shared.popups("tab")).toEqual([]);
  });

  it("never goes back to an earlier page number when people come and go", async () => {
    const { shared, watcher, contents } = setup();
    await shared.watch("tab", watcher);
    contents.emit("did-navigate");
    const before = shared.view("tab") ?? 0;
    await shared.unwatch("tab");
    await shared.watch("tab", watcher);
    expect(shared.view("tab")).toBeGreaterThan(before);
  });

  it("takes the turn without any input and moves the page only while there is one", async () => {
    const { shared, contents, page, takeTurn } = setup();
    await shared.takeTurn("tab");
    expect(takeTurn).toHaveBeenCalledWith("tab");
    const goBack = vi.fn();
    const goForward = vi.fn();
    Object.assign(contents.navigationHistory, { goBack, goForward });
    expect(shared.act("tab", { kind: "back" })).toBe(true);
    shared.act("tab", { kind: "forward" });
    expect([goBack.mock.calls.length, goForward.mock.calls.length]).toEqual([1, 0]);
    page.current = null;
    expect(shared.act("tab", { kind: "back" })).toBe(false);
  });
});
