import { sensitive, type BrowserInputEvent } from "@cp/shared/browserStream";
import {
  SAMPLE_TAB_ID,
  SAMPLE_TARGETS,
  SAMPLE_THREAD_ID,
  sampleTab,
  startFakeStream,
  type FakeSocket,
} from "@cp/shared/testing/browserStream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SharedBrowserAccessEndedError, SharedBrowserClient } from "./client";

const tabId = SAMPLE_TAB_ID;
const settle = () => vi.advanceTimersByTimeAsync(0);

const start = (connect?: (signal: AbortSignal) => Promise<FakeSocket>) => {
  const stream = startFakeStream();
  const saved: Array<{ name: string; file: Blob }> = [];
  const sockets: FakeSocket[] = [];
  const client = new SharedBrowserClient({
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
    saveFile: (file, name) => saved.push({ name, file }),
  });
  client.start();
  const drawn: number[] = [];
  const attach = (shownTab = tabId) => {
    const attachment = client.attach(shownTab, ({ details }) => void drawn.push(details.seq));
    attachment.setViewport({ width: 800, height: 600, scale: 2 });
    return attachment;
  };
  const sent = () =>
    stream.owner.received.flatMap((message) =>
      message.type === "from-viewer" ? [message.message] : [],
    );
  return { ...stream, client, saved, sockets, drawn, attach, sent };
};

const pointer = (
  phase: "move" | "down" | "up",
  at: { x: number; y: number } = { x: 10, y: 10 },
  view = 1,
): BrowserInputEvent => ({
  kind: "pointer",
  phase,
  ...at,
  view,
  modifiers: 0,
  button: phase === "move" ? "none" : "left",
  buttons: phase === "down" ? 1 : 0,
  clickCount: phase === "move" ? 0 : 1,
});
const typed = (text: string): BrowserInputEvent => ({
  kind: "text",
  text: sensitive(text),
  replaceBefore: 0,
});

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("connecting", () => {
  it("shows the machine, its tabs and profiles, then its pictures", async () => {
    const { client, attach, drawn, sent } = start();
    expect(client.getState().connection.kind).toBe("connecting");
    attach();
    await settle();
    const state = client.getState();
    expect(state.connection.kind).toBe("connected");
    expect(state.machine).toBe("Sample desktop");
    expect(state.tabs?.map((tab) => tab.title)).toEqual(["Paper Boat Club"]);
    expect(state.profiles.map((profile) => profile.name)).toEqual(["Default", "Incognito"]);
    expect(drawn.length).toBeGreaterThan(0);
    expect(state.page).toMatchObject({ width: 480, height: 320, view: 1 });
    expect(sent().filter(({ type }) => type === "watch" || type === "viewport")).toEqual([
      { type: "watch", tabId },
      { type: "viewport", tabId, mode: "follow", width: 800, height: 600, scale: 2 },
    ]);
  });

  it("says the browser is not running and comes back by itself", async () => {
    const { client, owner, server, attach } = start();
    attach();
    await settle();
    owner.close();
    expect(client.getState().connection.kind).toBe("not-running");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(client.getState().connection.kind).toBe("not-running");
    const { FakeOwner } = await import("@cp/shared/testing/browserStream");
    new FakeOwner(server.connectOwner());
    await vi.advanceTimersByTimeAsync(12_000);
    expect(client.getState().connection.kind).toBe("connected");
  });

  it("stops for good when this device was removed", async () => {
    const { client, server, sockets } = start();
    await settle();
    server.revoke(client.getState().viewerId!);
    expect(client.getState().connection).toEqual({ kind: "ended", reason: "revoked" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  });

  it("forgets the picture, tabs and questions at once when access ends", async () => {
    const { client, server, owner, attach, drawn } = start();
    attach();
    await settle();
    owner.ask({ kind: "dialog", style: "alert", message: "Hello", defaultText: sensitive("") });
    owner.offerDownload("chart.pdf", new Uint8Array(5));
    expect(client.getState().page).not.toBeNull();
    server.revoke(client.getState().viewerId!);
    const gone = {
      cleared: true,
      page: null,
      profiles: [],
      prompts: [],
      downloads: [],
      tabs: [{ tabId, url: "", title: "" }],
    };
    expect(client.getState()).toMatchObject(gone);
    expect(JSON.stringify(client.getState())).not.toMatch(/Paper Boat|boats\.example/);
    // Trying again brings nothing back until the machine agrees.
    client.retryNow();
    expect(client.getState()).toMatchObject({ ...gone, connection: { kind: "connecting" } });
    const before = drawn.length;
    await settle();
    expect(client.getState().cleared).toBe(false);
    expect(client.getState().tabs?.[0]?.title).toBe("Paper Boat Club");
    expect(drawn.length).toBeGreaterThan(before);
  });

  it("keeps the last picture and tabs while a line drops", async () => {
    const { client, sockets, attach } = start();
    attach();
    await settle();
    sockets[0]!.close(1006, "");
    sockets[0]!.onClose(1006);
    expect(client.getState()).toMatchObject({
      connection: { kind: "reconnecting" },
      cleared: false,
      page: { tabId },
      tabs: [{ title: "Paper Boat Club" }],
    });
  });

  it("stops when no ticket is given any more, and retries a lost line", async () => {
    const refused = start(() => Promise.reject(new SharedBrowserAccessEndedError()));
    await settle();
    expect(refused.client.getState().connection).toEqual({ kind: "ended", reason: "not-allowed" });

    const connect = vi.fn(() => Promise.reject(new Error("offline")));
    const lost = start(connect);
    await settle();
    expect(lost.client.getState().connection.kind).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(60_000);
    // Growing pauses: not a retry every half second.
    expect(connect.mock.calls.length).toBeGreaterThan(5);
    expect(connect.mock.calls.length).toBeLessThan(14);
    lost.client.stop();
    connect.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).not.toHaveBeenCalled();
  });

  it("renews an expired sign-in once, not forever", async () => {
    const connect = vi.fn(async (): Promise<FakeSocket> => {
      const socket: FakeSocket = {
        send: () => queueMicrotask(() => socket.onClose(4402)),
        close: () => {},
        onMessage: () => {},
        onClose: () => {},
      };
      return socket;
    });
    const { client } = start(connect);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(client.getState().connection).toEqual({ kind: "ended", reason: "expired" });
  });

  describe("when an attempt gets no welcome", () => {
    const silentSocket = (closed: number[] = []): FakeSocket => ({
      send: () => {},
      close: (code) => void closed.push(code),
      onMessage: () => {},
      onClose: () => {},
    });

    it("gives up on a ticket or socket that never comes, and tries again", async () => {
      const signals: AbortSignal[] = [];
      const { client } = start((signal) => {
        signals.push(signal);
        return new Promise(() => {});
      });
      await vi.advanceTimersByTimeAsync(19_000);
      expect(client.getState().connection.kind).toBe("connecting");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(client.getState().connection.kind).toBe("reconnecting");
      expect(signals.map(({ aborted }) => aborted)).toEqual([true, false]);
    });

    it("gives up on a machine that only says ping", async () => {
      const closed: number[] = [];
      const connect = vi.fn(async () => {
        const socket = silentSocket(closed);
        const ping = setInterval(() => socket.onMessage('{"type":"ping","n":1}'), 5_000);
        setTimeout(() => clearInterval(ping), 60_000);
        return socket;
      });
      const { client } = start(connect);
      await vi.advanceTimersByTimeAsync(22_000);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(closed).toEqual([1000]);
      expect(client.getState().connection.kind).toBe("reconnecting");
    });

    it("starts over at once with Try again", async () => {
      const connect = vi.fn(async () => silentSocket());
      const { client } = start(connect);
      await settle();
      client.retryNow();
      await settle();
      expect(connect).toHaveBeenCalledTimes(2);
      // Only the new attempt counts: the old one's limit does not end it.
      await vi.advanceTimersByTimeAsync(19_000);
      expect(connect).toHaveBeenCalledTimes(2);
    });

    it("leaves a working connection alone", async () => {
      const { client, sockets } = start();
      await settle();
      client.retryNow();
      await vi.advanceTimersByTimeAsync(25_000);
      expect(sockets).toHaveLength(1);
    });
  });

  it("reconnects after 45 seconds of silence", async () => {
    const { client, sockets } = start();
    await settle();
    await vi.advanceTimersByTimeAsync(44_000);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sockets).toHaveLength(2);
    expect(client.getState().connection.kind).toBe("connected");
  });
});

describe("input", () => {
  it("does not take control by hovering, and does by clicking", async () => {
    const { client, sent } = start();
    await settle();
    expect(client.sendInput(tabId, pointer("move"))).toBe(false);
    expect(sent().some(({ type }) => type === "input")).toBe(false);
    expect(client.sendInput(tabId, pointer("down"))).toBe(true);
    expect(client.isInControl(tabId)).toBe(true);
    expect(client.sendInput(tabId, pointer("move"))).toBe(true);
  });

  it("watching sends nothing until a click takes over", async () => {
    const { client, join, sent } = start();
    await settle();
    const other = join({ label: "Desk" });
    other.click({ x: 5, y: 5 });
    expect(client.getState().controlByTabId[tabId]?.controller).toMatchObject({ label: "Desk" });
    const before = sent().length;
    client.sendInput(tabId, typed("lost"));
    client.sendInput(tabId, pointer("move"));
    expect(sent()).toHaveLength(before);
    client.sendInput(tabId, pointer("down"));
    expect(client.isInControl(tabId)).toBe(true);
  });

  it("a click cannot take over during password entry, the button can", async () => {
    const { client, join } = start();
    await settle();
    const other = join();
    other.click(SAMPLE_TARGETS.password);
    expect(client.sendInput(tabId, pointer("down"))).toBe(false);
    expect(client.navigate(tabId, { kind: "back" })).toBe(false);
    expect(client.getState().refused?.code).toBe("password-entry");
    client.takeControl(tabId);
    expect(client.isInControl(tabId)).toBe(true);
  });

  it("never sends typing again after a lost connection", async () => {
    const { client, owner, server, attach, sent } = start();
    attach();
    await settle();
    client.sendInput(tabId, pointer("down"));
    const inputs = () => sent().filter(({ type }) => type === "input").length;
    const before = inputs();
    expect(before).toBe(1);
    owner.close();
    expect(client.sendInput(tabId, typed("made-up-secret"))).toBe(false);
    const { FakeOwner } = await import("@cp/shared/testing/browserStream");
    const next = new FakeOwner(server.connectOwner());
    await vi.advanceTimersByTimeAsync(12_000);
    expect(client.getState().connection.kind).toBe("connected");
    expect(inputs()).toBe(before);
    const reached = next.received.flatMap((message) =>
      message.type === "from-viewer" ? [message.message.type] : [],
    );
    expect(reached).toContain("watch");
    expect(reached).not.toContain("input");
  });

  it("refuses a paste over the limit without closing", async () => {
    const { client } = start();
    await settle();
    client.sendInput(tabId, { kind: "paste", text: sensitive("x".repeat(600_000)) });
    expect(client.getState().refused?.code).toBe("too-large");
    expect(client.getState().connection.kind).toBe("connected");
  });

  it("takes control before a button press", async () => {
    const { client, join, sent } = start();
    await settle();
    join().click({ x: 5, y: 5 });
    client.navigate(tabId, { kind: "back" });
    expect(sent().slice(-2)).toEqual([
      { type: "take-control", tabId },
      { type: "navigate", tabId, action: { kind: "back" } },
    ]);
  });
});

describe("pictures", () => {
  it("draws one at a time, skips to the newest and acknowledges each", async () => {
    const { client, owner } = start();
    const drawn: number[] = [];
    let finish = () => {};
    client.attach(tabId, ({ details }) => {
      drawn.push(details.seq);
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    await settle();
    for (let index = 0; index < 5; index += 1) owner.show();
    expect(drawn).toEqual([1]);
    for (let index = 0; index < 5; index += 1) {
      finish();
      await settle();
    }
    expect(drawn.at(-1)).toBe(6);
    expect(drawn.length).toBeLessThan(5);
  });

  it("stops while the window is hidden and starts again", async () => {
    const { client, owner, attach, drawn, sent } = start();
    attach();
    await settle();
    client.setPageVisible(false);
    const before = drawn.length;
    owner.show();
    await settle();
    expect(drawn).toHaveLength(before);
    client.setPageVisible(true);
    await settle();
    expect(drawn.length).toBeGreaterThan(before);
    expect(sent().filter(({ type }) => type === "watch")).toEqual([
      { type: "watch", tabId },
      { type: "watch", tabId: null },
      { type: "watch", tabId },
    ]);
  });
});

describe("two places for pictures", () => {
  it("watches the panel first, whichever came last, then the floating player again", async () => {
    const { client, owner, sent } = start();
    owner.tabs = [...owner.tabs, sampleTab({ tabId: "tab-2", openerTabId: null })];
    const panel = client.attach("tab-2", () => {});
    const player = client.attach(tabId, () => {}, { background: true });
    await settle();
    expect(client.getState().watching).toBe("tab-2");
    panel.detach();
    expect(client.getState().watching).toBe(tabId);
    const again = client.attach("tab-2", () => {});
    expect(client.getState().watching).toBe("tab-2");
    again.detach();
    player.detach();
    expect(client.getState().watching).toBeNull();
    expect(sent().flatMap((message) => (message.type === "watch" ? [message.tabId] : []))).toEqual([
      "tab-2",
      tabId,
      "tab-2",
      tabId,
      null,
    ]);
  });
});

describe("tabs", () => {
  const popUp = sampleTab({ tabId: "tab-2", openerTabId: tabId });

  it("moves to a pop-up and back only while in control", async () => {
    const { client, owner, attach } = start();
    const moves: string[][] = [];
    client.onMoveToTab((next, previous) => moves.push([previous, next]));
    attach();
    await settle();
    const list = (...tabs: ReadonlyArray<ReturnType<typeof sampleTab>>) =>
      owner.send({ type: "tabs", tabs, profiles: [] });
    list(sampleTab(), popUp);
    expect(moves).toEqual([]);
    list(sampleTab());
    client.takeControl(tabId);
    list(sampleTab(), popUp);
    expect(moves).toEqual([[tabId, "tab-2"]]);
    attach("tab-2");
    list(sampleTab());
    expect(moves.at(-1)).toEqual(["tab-2", tabId]);
  });

  it("opens a tab and returns its ID", async () => {
    const { client } = start();
    const opened = client.openTab(null, "incognito");
    await settle();
    const newTab = await opened;
    expect(client.getState().tabs?.map((tab) => tab.tabId)).toContain(newTab);
  });

  it("does not wait forever for a browser that is off", async () => {
    const { client, owner } = start();
    await settle();
    owner.close();
    const opened = expect(client.openTab(null, null)).rejects.toThrow("Not connected.");
    await vi.advanceTimersByTimeAsync(11_000);
    await opened;
  });
});

describe("files and copied text", () => {
  it("uploads in pieces and answers the picker", async () => {
    vi.useRealTimers();
    const { client, owner } = start();
    await client.whenConnected();
    client.takeControl(tabId);
    const promptId = owner.ask({ kind: "files", multiple: true, accept: [] });
    expect(client.getState().prompts).toHaveLength(1);
    const big = new Uint8Array(1_500_000).map((_, index) => index % 251);
    const progress: number[] = [];
    await client.answerWithFiles(
      promptId,
      [new File([big], "boat.bin"), new File([], "empty.txt")],
      (sent) => progress.push(sent),
    );
    const answer = owner.answers.get(promptId);
    if (answer?.kind !== "files") throw new Error("expected files");
    const [first, second] = answer.transferIds.map((id) => owner.uploads.get(id)?.reveal());
    expect(first).toEqual(big);
    expect(second).toHaveLength(0);
    expect(progress.at(-1)).toBe(big.byteLength);
    expect(client.getState().prompts).toHaveLength(0);
  });

  it("stops an upload when the connection goes", async () => {
    vi.useRealTimers();
    const { client, owner } = start();
    await client.whenConnected();
    client.takeControl(tabId);
    const promptId = owner.ask({ kind: "files", multiple: false, accept: [] });
    const upload = client.answerWithFiles(
      promptId,
      [new File([new Uint8Array(5_000_000)], "a")],
      () => owner.close(),
    );
    await expect(upload).rejects.toThrow();
  });

  it("downloads only after saying yes, and only the promised size", async () => {
    const { client, owner, saved } = start();
    await settle();
    const bytes = new Uint8Array(700_000).fill(7);
    const transferId = owner.offerDownload("chart.pdf", bytes);
    expect(client.getState().downloads[0]).toMatchObject({ status: "offered", size: 700_000 });
    expect(saved).toHaveLength(0);
    client.acceptDownload(transferId);
    expect(saved.map(({ name, file }) => [name, file.size])).toEqual([["chart.pdf", 700_000]]);
    expect(client.getState().downloads).toHaveLength(0);

    owner.send({
      type: "download",
      transferId: "download-9",
      tabId,
      name: sensitive("short.pdf"),
      mime: "",
      size: 5,
    });
    client.acceptDownload("download-9");
    owner.send({ type: "transfer-cancel", transferId: "download-9", reason: "failed" });
    expect(client.getState().downloads[0]?.status).toBe("failed");
  });

  it("says that a download was interrupted when the line drops, but not after access ended", async () => {
    const { client, owner, sockets, server } = start();
    const offer = (transferId: string) =>
      owner.send({
        type: "download",
        transferId,
        tabId,
        name: sensitive("chart.pdf"),
        mime: "",
        size: 5,
      });
    await settle();
    offer("running");
    offer("offered");
    client.acceptDownload("running");
    sockets[0]!.onClose(1006);
    expect(client.getState().downloads).toMatchObject([
      { transferId: "running", status: "failed" },
    ]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(client.getState().connection.kind).toBe("connected");
    expect(client.getState().downloads).toHaveLength(1);
    offer("running");
    expect(client.getState().downloads).toMatchObject([{ status: "offered" }]);
    client.acceptDownload("running");
    server.revoke(client.getState().viewerId!);
    expect(client.getState().downloads).toEqual([]);
  });

  it("tells the machine about Not now, once", async () => {
    const { client, owner, sent } = start();
    await settle();
    const transferId = owner.offerDownload("chart.pdf", new Uint8Array(5));
    client.dismissDownload(transferId);
    client.dismissDownload(transferId);
    expect(client.getState().downloads).toEqual([]);
    expect(sent().filter(({ type }) => type === "transfer-cancel")).toEqual([
      { type: "transfer-cancel", transferId, reason: "person" },
    ]);
  });

  it("copies only in control", async () => {
    const { client } = start();
    await settle();
    await expect(client.copy(tabId, false)).rejects.toThrow("Take control first.");
    client.takeControl(tabId);
    expect((await client.copy(tabId, false)).reveal()).toBe("made-up selection");
  });

  it("keeps typed text out of its state", async () => {
    const { client } = start();
    await settle();
    client.takeControl(tabId);
    client.sendInput(tabId, typed("made-up-marker"));
    expect(JSON.stringify(client.getState())).not.toContain("made-up-marker");
  });
});
