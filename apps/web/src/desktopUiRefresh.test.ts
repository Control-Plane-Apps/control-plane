import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { activateUi, createSendGuard, refreshIdle, takeCheckpoint } from "./desktopUiRefresh";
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
  vi.stubGlobal("window", {
    location: { href: "app://control/thread/123?__uiTicket=old#details" },
    desktopUiUpdates: { activate },
    sessionStorage,
  });
  vi.stubGlobal("document", { body: { inert: false } });
  return { activate, items };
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
  it("restores only this selection once and unlocks if rejected", async () => {
    const { activate, items } = setup();
    let observed = false;
    activate.mockImplementation(async () => {
      expect(document.body.inert).toBe(true);
      expect(createSendGuard().current).toBe(true);
      const url = new URL("app://control/thread/123?__uiTicket=new#details");
      expect(takeCheckpoint(window.sessionStorage, url)?.drafts).toBe("unsent");
      expect(takeCheckpoint(window.sessionStorage, url)).toBeNull();
      observed = true;
      return false;
    });
    expect(await activateUi("rev", snapshot)).toBe(false);
    expect(observed).toBe(true);
    expect(activate).toHaveBeenCalledOnce();
    expect(document.body.inert).toBe(false);
    expect(items.size).toBe(0);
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
