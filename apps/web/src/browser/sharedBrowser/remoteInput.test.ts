import type { BrowserInputEvent } from "@cp/shared/browserStream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createClickCounter,
  createMoveMerger,
  pagePoint,
  planKeyDown,
  wheelPixels,
  type KeyLike,
} from "./remoteInput";

const press = (key: string, changes: Partial<KeyLike> = {}): KeyLike => ({
  key,
  code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
  location: 0,
  repeat: false,
  isComposing: false,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  ...changes,
});
const reveal = (events: ReadonlyArray<BrowserInputEvent>) =>
  events.map((event) =>
    event.kind === "key"
      ? `${event.phase} ${event.key.reveal()} ${event.modifiers}`
      : event.kind === "command"
        ? event.command
        : event.kind,
  );
const plan = (event: KeyLike, isMac = true) => {
  const result = planKeyDown(event, isMac);
  return result.kind === "send" ? reveal(result.events) : result.kind;
};

describe("keys", () => {
  it("sends plain keys", () => {
    expect(plan(press("a"))).toEqual(["down a 0"]);
    expect(plan(press("Enter"))).toEqual(["down Enter 0"]);
    expect(plan(press("Tab", { shiftKey: true }))).toEqual(["down Tab 8"]);
  });

  it("leaves accents and Japanese or Chinese input to the text field", () => {
    expect(plan(press("Dead", { altKey: true }))).toBe("compose");
    expect(plan(press("k", { isComposing: true }))).toBe("compose");
    expect(plan(press("Process", { keyCode: 229 }))).toBe("compose");
  });

  it("maps editing keys on a Mac", () => {
    const meta = { metaKey: true };
    expect(plan(press("v", meta))).toBe("compose");
    expect(plan(press("◊", { ...meta, altKey: true, shiftKey: true, code: "KeyV" }))).toBe(
      "compose",
    );
    expect(plan(press("c", meta))).toBe("copy");
    expect(plan(press("a", meta))).toEqual(["select-all"]);
    expect(plan(press("Z", { ...meta, shiftKey: true }))).toEqual(["redo"]);
    expect(plan(press("Backspace", meta))).toEqual(["delete-line-backward"]);
    expect(plan(press("Backspace", { altKey: true }))).toEqual(["delete-word-backward"]);
  });

  it("keeps window keys here and lets go of the rest at once", () => {
    for (const key of ["q", "w", "h", "m", "r", ","]) {
      expect(plan(press(key, { metaKey: true }))).toBe("local");
    }
    expect(plan(press("b", { metaKey: true }))).toEqual(["down b 4", "up b 4"]);
  });

  it("uses Control elsewhere, and leaves the system key alone", () => {
    expect(plan(press("c", { ctrlKey: true }), false)).toBe("copy");
    expect(plan(press("a", { ctrlKey: true }), true)).toEqual(["down a 2"]);
    expect(plan(press("d", { metaKey: true }), false)).toBe("local");
  });
});

describe("mouse", () => {
  it("finds the place on a scaled page", () => {
    const box = { left: 100, top: 50, width: 240 };
    expect(pagePoint({ clientX: 220, clientY: 110 }, box, { width: 480 })).toEqual({
      x: 240,
      y: 120,
    });
  });

  it("counts double and triple clicks at one place", () => {
    const count = createClickCounter();
    expect([
      count(0, 10, 10, 0),
      count(200, 11, 10, 0),
      count(400, 10, 10, 0),
      count(450, 60, 10, 0),
      count(500, 60, 10, 2),
      count(2_000, 60, 10, 2),
    ]).toEqual([1, 2, 3, 1, 1, 1]);
  });

  it("turns lines and pages into pixels", () => {
    const page = { width: 400, height: 300 };
    expect(wheelPixels({ deltaX: 0, deltaY: 2, deltaMode: 1 }, page).dy).toBe(80);
    expect(wheelPixels({ deltaX: 0, deltaY: 1, deltaMode: 2 }, page).dy).toBe(300);
  });
});

describe("merging moves", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const move = (x: number) =>
    ({
      kind: "pointer",
      phase: "move",
      x,
      y: 0,
      view: 1,
      modifiers: 0,
      button: "none",
      buttons: 0,
      clickCount: 0,
    }) as const;
  const wheel = (dy: number, view = 1) =>
    ({ kind: "wheel", x: 0, y: 0, view, modifiers: 0, dx: 0, dy }) as const;

  it("sends at most 60 a second, ends on the newest, and adds wheel steps", () => {
    const sent: BrowserInputEvent[] = [];
    const merger = createMoveMerger((event) => sent.push(event));
    for (let step = 0; step < 1_000; step += 1) {
      merger.move(move(step));
      merger.wheel(wheel(1));
      vi.advanceTimersByTime(1);
    }
    vi.advanceTimersByTime(100);
    const moves = sent.filter((event) => event.kind === "pointer");
    const wheels = sent.filter((event) => event.kind === "wheel");
    expect(moves.length).toBeLessThanOrEqual(64);
    expect(moves.at(-1)).toMatchObject({ x: 999 });
    expect(wheels.reduce((sum, event) => sum + event.dy, 0)).toBe(1_000);
    vi.advanceTimersByTime(1_000);
    expect(sent).toHaveLength(moves.length + wheels.length);
  });

  it("does not add steps meant for two different pages", () => {
    const sent: BrowserInputEvent[] = [];
    const merger = createMoveMerger((event) => sent.push(event));
    merger.move(move(0));
    merger.wheel(wheel(5, 1));
    merger.wheel(wheel(7, 2));
    merger.flush();
    expect(sent.filter((event) => event.kind === "wheel")).toMatchObject([
      { dy: 5, view: 1 },
      { dy: 7, view: 2 },
    ]);
  });
});
