import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  activateUi,
  createUiReceipts,
  createSendGuard,
  refreshIdle,
  takeCheckpoint,
} from "./desktopUiRefresh";
import {
  captureTimelinePositions,
  restoreTimelinePositions,
  rememberTimelinePosition,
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
  const rendered = vi.fn();
  const connected = vi.fn();
  vi.stubGlobal("window", {
    location: { href: "app://control/thread/123?__uiTicket=old#details" },
    desktopUiUpdates: { activate, rendered, connected },
    sessionStorage,
  });
  vi.stubGlobal("document", {
    body: { inert: false },
    getElementById: (id: string) => (id === "boot-shell" ? {} : null),
  });
  return { activate, items, rendered, connected };
}
const snapshot = () => ({ drafts: "unsent", positions: "[]" });
afterEach(() => vi.unstubAllGlobals());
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
  it("does not activate on quota errors", async () => {
    const { activate } = setup();
    window.sessionStorage.setItem = () => {
      throw new Error("quota");
    };
    expect(await activateUi("rev", snapshot)).toBe(false);
    expect(activate).not.toHaveBeenCalled();
    expect(refreshIdle()).toBe(true);
  });
  it("reports the boot shell even when initial authentication cannot reach the server", async () => {
    const { rendered, connected } = setup();
    const receipts = createUiReceipts(null);
    let rejectAuth!: (error: Error) => void;
    const auth = new Promise<void>((_, reject) => {
      rejectAuth = reject;
    });
    const loading = receipts.loadAuth(() => auth);
    expect(rendered).toHaveBeenCalledOnce();
    expect(connected).not.toHaveBeenCalled();
    rejectAuth(new Error("offline"));
    await expect(loading).rejects.toThrow("offline");
    expect(connected).not.toHaveBeenCalled();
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
    receipts.connected();
    receipts.connected();
    expect(rendered).toHaveBeenCalledOnce();
    expect(connected).toHaveBeenCalledOnce();
    expect(items.size).toBe(0);
    expect(read("later")).toBeNull();
    expect(activate).toHaveBeenCalledOnce();
  });
  it("restores the scoped reading anchor", () => {
    const position = { rowId: "a", offsetWithinRow: 2, scrollOffset: 71, atEnd: false };
    rememberTimelinePosition("host:thread", position);
    const saved = captureTimelinePositions();
    rememberTimelinePosition("host:thread", { ...position, atEnd: true });
    restoreTimelinePositions(saved);
    expect(readTimelinePosition("host:thread")).toEqual(position);
  });
});
