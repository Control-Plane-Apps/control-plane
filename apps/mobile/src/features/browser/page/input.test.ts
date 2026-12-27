import { describe, expect, it, vi } from "vite-plus/test";

import { PictureView, TouchReader } from "./touch.ts";
import { TYPING_GUARD, TypingBuffer, keyMeaning, textEdit } from "./typing.ts";

describe("typing", () => {
  it("sends only what changed", () => {
    expect(textEdit("", "a")).toEqual({ text: "a", replaceBefore: 0 });
    expect(textEdit("teh", "the ")).toEqual({ text: "he ", replaceBefore: 2 });
    expect(textEdit("same", "same")).toBeNull();
  });

  it("never cuts an emoji in half", () => {
    // The two share their first UTF-16 unit.
    expect(textEdit("\u{1F600}", "\u{1F601}")).toEqual({ text: "\u{1F601}", replaceBefore: 2 });
  });

  it("deletes past what was typed here", () => {
    const buffer = new TypingBuffer(true);
    expect(buffer.read(`${TYPING_GUARD}a`, "insertText")).toMatchObject({ text: "a" });
    expect(buffer.read(TYPING_GUARD, "deleteContentBackward")).toMatchObject({ replaceBefore: 1 });
    expect(buffer.read("", "deleteContentBackward")).toEqual({
      kind: "command",
      command: "delete-backward",
    });
    expect(new TypingBuffer(true).read("", "deleteWordBackward")).toMatchObject({
      command: "delete-word-backward",
    });
  });

  it("replaces the field when the phone fills in a saved password", () => {
    const buffer = new TypingBuffer(false);
    expect(buffer.value).toBe("");
    expect(buffer.read("x", "insertText")).toMatchObject({ kind: "text", text: "x" });
    expect(buffer.read("made-up", "insertReplacementText")).toEqual({
      kind: "fill",
      text: "made-up",
    });
  });

  it("leaves characters and compositions to the field", () => {
    const press = (key: string, extra = {}) =>
      keyMeaning({
        key,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        isComposing: false,
        keyCode: 0,
        ...extra,
      });
    expect(press("a")).toBe("field");
    expect(press("Enter")).toBe("key");
    expect(press("Enter", { isComposing: true })).toBe("field");
    expect(press("Enter", { keyCode: 229 })).toBe("field");
    expect(press("v", { metaKey: true })).toBe("field");
    expect(press("z", { metaKey: true, shiftKey: true })).toBe("redo");
  });
});

describe("touch", () => {
  const start = () => {
    const actions = { tap: vi.fn(), longPress: vi.fn(), drag: vi.fn(), pinch: vi.fn() };
    return { ...actions, touch: new TouchReader(actions) };
  };
  const at = { x: 50, y: 50 };

  it("clicks on a tap and counts a double tap", () => {
    const { touch, tap } = start();
    for (const time of [0, 150, 900]) {
      touch.down([at], time);
      touch.up([], time + 40);
    }
    expect(tap.mock.calls.map(([, count]) => count)).toEqual([1, 2, 1]);
  });

  it("right-clicks on a long press and does not click as well", () => {
    const { touch, tap, longPress } = start();
    touch.down([at], 0);
    touch.frame(499);
    expect(longPress).not.toHaveBeenCalled();
    touch.frame(500);
    touch.up([], 600);
    expect(longPress).toHaveBeenCalledTimes(1);
    expect(tap).not.toHaveBeenCalled();
  });

  it("scrolls, glides to a stop, and a touch ends the glide without clicking", () => {
    const { touch, tap, drag } = start();
    touch.down([at], 0);
    for (let step = 1; step <= 5; step += 1) touch.move([{ x: 50, y: 50 - step * 15 }], step * 16);
    touch.up([], 90);
    expect(touch.isMoving).toBe(true);
    const moved = drag.mock.calls.length;
    touch.frame(106);
    expect(drag.mock.calls.length).toBe(moved + 1);
    touch.down([at], 110);
    touch.up([], 130);
    expect(tap).not.toHaveBeenCalled();
    expect(touch.isMoving).toBe(false);
  });

  it("zooms with two fingers and waits for both to lift", () => {
    const { touch, tap, pinch, drag } = start();
    touch.down([at], 0);
    touch.down([at, { x: 150, y: 50 }], 10);
    touch.move([at, { x: 250, y: 50 }], 20);
    expect(pinch).toHaveBeenCalledWith(2, { x: 150, y: 50 }, 50, 0);
    touch.up([at], 30);
    touch.move([{ x: 90, y: 90 }], 40);
    touch.up([], 50);
    expect(tap).not.toHaveBeenCalled();
    expect(drag).not.toHaveBeenCalled();
  });
});

describe("the picture's place", () => {
  const view = () => {
    const picture = new PictureView();
    picture.setStage(390, 700);
    picture.setPage(780, 500);
    return picture;
  };

  it("finds the page point under a finger, also when zoomed", () => {
    const picture = view();
    expect(picture.toPage({ x: 195, y: 125 })).toEqual({ x: 390, y: 250 });
    expect(picture.toPage({ x: 195, y: 400 })).toBeNull();
    picture.zoomBy(4, { x: 195, y: 60 });
    expect(picture.toPage({ x: 195, y: 60 })).toEqual({ x: 390, y: 120 });
  });

  it("moves a zoomed picture first and leaves the rest to the page", () => {
    const picture = view();
    expect(picture.pan(0, -30)).toEqual({ x: 0, y: -30 });
    picture.zoomBy(2, { x: 0, y: 0 });
    expect(picture.pan(-400, 0)).toEqual({ x: -10, y: 0 });
  });

  it("lifts a field above the keyboard only when it is covered", () => {
    const picture = view();
    expect(picture.reveal({ y: 20, height: 30 }, 200)).toBe(0);
    expect(picture.reveal({ y: 460, height: 40 }, 200)).toBe(66);
  });
});
