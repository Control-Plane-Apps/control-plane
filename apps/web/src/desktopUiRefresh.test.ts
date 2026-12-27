import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  activateUi,
  createUiReceipts,
  createSendGuard,
  isSendBlocked,
  refreshIdle,
  takeCheckpoint,
} from "./desktopUiRefresh";
import {
  captureTimelinePositions,
  restoreTimelinePositions,
  readTimelinePosition,
} from "./components/chat/timelineScrollAnchoring";

function setup() {
  const items = new Map<string, string>();
  const sessionStorage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
    removeItem: (key: string) => items.delete(key),
  };
  const activate = vi.fn(async (_revision: string) => false);
  const waitingForAuth = vi.fn();
  const rendered = vi.fn();
  const connected = vi.fn();
  vi.stubGlobal("window", {
    location: { href: "app://control/thread/123?__uiTicket=old#details" },
    desktopUiUpdates: { activate, waitingForAuth, rendered, connected },
    sessionStorage,
  });
  vi.stubGlobal("document", {
    body: { inert: false },
    querySelector: () => null,
    getSelection: () => null,
    getElementById: (id: string) => (id === "boot-shell" ? {} : null),
  });
  return { activate, items, waitingForAuth, rendered, connected };
}
const snapshot = () => ({ drafts: "unsent", positions: "[]" });
afterEach(() => vi.unstubAllGlobals());
describe("a chat with a send on its way", () => {
  it("stays blocked after a switch away and back, until the send ends", () => {
    const sending = createSendGuard();
    const other = createSendGuard();
    const button = vi.fn();
    const leave = sending.subscribe(button);
    sending.current = true;
    expect(button).toHaveBeenCalledTimes(1);
    leave();
    // The view resets its own busy state on every switch.
    const viewBusy = false;
    expect(isSendBlocked(viewBusy, other)).toBe(false);
    const back = sending.subscribe(button);
    expect(isSendBlocked(viewBusy, sending)).toBe(true);
    sending.current = false;
    expect(button).toHaveBeenCalledTimes(2);
    expect(isSendBlocked(viewBusy, sending)).toBe(false);
    // Sent, but the view still waits for the server's copy.
    expect(isSendBlocked(true, sending)).toBe(true);
    back();
  });
});
describe("desktop refresh", () => {
  it("keeps sends in other threads and pending queues out of activation", async () => {
    const { activate } = setup();
    const first = createSendGuard();
    const second = createSendGuard();
    first.current = second.current = true;
    first.current = false;
    expect(await activateUi("rev", snapshot)).toBe(false);
    second.current = false;
    expect(await activateUi("rev", () => null)).toBe(false);
    expect(activate).not.toHaveBeenCalled();
  });
  it("leaves a reader's position and selection alone when refresh is requested", async () => {
    const { activate, items } = setup();
    const caret = vi.spyOn(document, "querySelector").mockReturnValue({} as Element);
    expect(await activateUi("rev", snapshot)).toBe(false);
    caret.mockReturnValue(null);
    vi.spyOn(document, "getSelection").mockReturnValue({ isCollapsed: false } as Selection);
    expect(await activateUi("rev", snapshot)).toBe(false);
    expect(activate).not.toHaveBeenCalled();
    expect(items.size).toBe(0);
  });
  it("does not activate on quota errors", async () => {
    const { activate } = setup();
    window.sessionStorage.setItem = () => {
      throw new Error("quota");
    };
    expect(await activateUi("rev", snapshot)).toBe(false);
    expect(activate).not.toHaveBeenCalled();
    expect(refreshIdle()).toBe(true);
  });
  it("ends the auth wait without claiming the splash rendered when the backend rejects", async () => {
    const { waitingForAuth, rendered, connected } = setup();
    const receipts = createUiReceipts(null);
    let rejectAuth!: (error: Error) => void;
    const auth = new Promise<void>((_, reject) => {
      rejectAuth = reject;
    });
    const loading = receipts.loadAuth(() => auth);
    expect(waitingForAuth.mock.calls).toEqual([[true]]);
    expect(rendered).not.toHaveBeenCalled();
    expect(connected).not.toHaveBeenCalled();
    rejectAuth(new Error("offline"));
    await expect(loading).rejects.toThrow("offline");
    expect(waitingForAuth.mock.calls).toEqual([[true], [false]]);
    expect(rendered).not.toHaveBeenCalled();
    expect(connected).not.toHaveBeenCalled();
  });

  it("resumes after the final auth wait and retains the checkpoint on early welcome", async () => {
    const { waitingForAuth, rendered, connected } = setup();
    const complete = vi.fn();
    const receipts = createUiReceipts({ complete });
    let finishAuth!: () => void;
    const auth = new Promise<void>((resolve) => {
      finishAuth = resolve;
    });
    const first = receipts.loadAuth(() => auth);
    await receipts.loadAuth(async () => true);
    expect(waitingForAuth.mock.calls).toEqual([[true]]);
    finishAuth();
    await first;
    expect(waitingForAuth.mock.calls).toEqual([[true], [false]]);
    receipts.authenticatedWelcome("env", "env");
    expect(connected).toHaveBeenCalledOnce();
    expect(rendered).not.toHaveBeenCalled();
    expect(receipts.evidenceReady()).toBe(false);
    expect(complete).not.toHaveBeenCalled();
    receipts.rendered();
    receipts.rendered();
    expect(complete).toHaveBeenCalledOnce();
    expect(receipts.evidenceReady()).toBe(true);
    const unmount = receipts.observeThread("loading", null);
    expect(receipts.evidenceReady()).toBe(false);
    unmount();
    receipts.authenticatedWelcome(undefined, undefined);
    expect(receipts.evidenceReady()).toBe(false);
  });

  it("unlocks and discards an unclaimed checkpoint when activation is rejected", async () => {
    const { activate, items } = setup();
    let locked = false;
    activate.mockImplementation(async () => {
      locked = document.body.inert && createSendGuard().current;
      return false;
    });
    expect(await activateUi("rev", snapshot)).toBe(false);
    expect(locked).toBe(true);
    expect(document.body.inert).toBe(false);
    expect(items.size).toBe(0);
  });

  it("keeps a failed candidate's snapshot for fallback until render and welcome, without replay", async () => {
    const { activate, items, rendered, connected } = setup();
    const read = (ticket: string, thread = "123") =>
      takeCheckpoint(
        window.sessionStorage,
        new URL(`app://control/thread/${thread}?__uiTicket=${ticket}#details`),
      );
    // Simulate losing the IPC response as the old document unloads.
    activate.mockImplementation(async () => {
      read("candidate");
      return false;
    });
    await activateUi("rev", snapshot);
    expect(read("candidate")).toBeNull();
    expect(read("fallback", "456")).toBeNull();
    const fallback = read("fallback");
    expect(fallback).toMatchObject(snapshot());
    expect(read("fallback")).toBeNull();
    const receipts = createUiReceipts(fallback);
    receipts.rendered();
    expect(items.size).toBe(1);
    receipts.authenticatedWelcome("env", "env");
    receipts.authenticatedWelcome("env", "env");
    expect(rendered).toHaveBeenCalledOnce();
    expect(connected).toHaveBeenCalledOnce();
    expect(items.size).toBe(0);
    expect(read("later")).toBeNull();
    expect(activate).toHaveBeenCalledOnce();
  });
  it("discards legacy reading offsets on refresh", () => {
    const old = { rowId: "a", offsetWithinRow: 2, scrollOffset: 71, atEnd: false };
    restoreTimelinePositions(JSON.stringify([["host:thread", old]]));
    expect(readTimelinePosition("host:thread")).toEqual({});
    expect(captureTimelinePositions()).not.toContain("offsetWithinRow");
  });
});
