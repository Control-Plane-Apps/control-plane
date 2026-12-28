import { describe, expect, it, vi } from "vite-plus/test";

import {
  copyExpression,
  editingCommandExpression,
  FOREIGN_FRAME_EXPRESSION,
  pasteExpression,
} from "./PageScripts.ts";
import { createRemoteInput, type RemoteInputEvent } from "./RemoteInput.ts";

type Pointer = Extract<RemoteInputEvent, { kind: "pointer" }>;
type Key = Extract<RemoteInputEvent, { kind: "key" }>;

const pointer = (phase: Pointer["phase"], overrides: Partial<Pointer> = {}): Pointer => ({
  kind: "pointer",
  phase,
  x: 10,
  y: 20,
  view: 1,
  modifiers: 0,
  button: "left",
  buttons: phase === "up" ? 0 : 1,
  clickCount: 1,
  ...overrides,
});
const key = (phase: Key["phase"], name: string, modifiers = 0): Key => ({
  kind: "key",
  phase,
  key: name,
  code: `Key${name.toUpperCase()}`,
  location: 0,
  repeat: false,
  modifiers,
});

const setup = () => {
  const log: Array<string> = [];
  const state = { view: 1, foreignFrame: false };
  let block: Promise<void> | null = null;
  const send = vi.fn(
    async (
      method: string,
      params: Record<string, unknown> = {},
      sessionId?: string,
    ): Promise<unknown> => {
      if (method === "Runtime.evaluate" && params["expression"] === FOREIGN_FRAME_EXPRESSION) {
        return state.foreignFrame && sessionId === undefined
          ? { result: { objectId: "frame" } }
          : {};
      }
      if (method === "DOM.describeNode") return { node: { frameId: "frame-1" } };
      if (method.startsWith("Input.")) {
        log.push(
          [method.slice("Input.".length), params["type"] ?? params["enabled"], sessionId]
            .filter((part) => part !== undefined)
            .join(" "),
        );
        if (params["type"] === "mousePressed" && block) await block;
      }
      return {};
    },
  );
  const contents = {
    insertText: vi.fn(async (_text: string) => undefined),
    sendInputEvent: vi.fn((event: { type: string }) => log.push(`native ${event.type}`)),
  };
  const beforeAct = vi.fn(async () => void log.push("turn"));
  const onPress = vi.fn(async (_phase: string, _at: { x: number; y: number }) => undefined);
  const onSend = vi.fn();
  const input = createRemoteInput({
    send,
    contents: contents as never,
    isMac: true,
    view: () => state.view,
    beforeAct,
    onPress,
    onSend,
    frameSession: (frameId) => (frameId === "frame-1" ? "frame-session" : undefined),
  });
  return {
    input,
    log,
    state,
    send,
    contents,
    beforeAct,
    onPress,
    onSend,
    blockPress: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      block = promise;
      return resolve;
    },
    calls: (method: string) =>
      send.mock.calls.filter((call) => call[0] === method).map((call) => call[1] ?? {}),
  };
};

describe("input from a person elsewhere", () => {
  const typing = (text: string) => ({ kind: "text", text, replaceBefore: 0 }) as const;

  it("never types into the next page what was meant for the last one", async () => {
    const { input, contents, beforeAct, log, calls } = setup();
    const { promise, resolve } = Promise.withResolvers<undefined>();
    beforeAct.mockImplementationOnce(() => promise);
    const waiting = [
      input.handle(typing("made-up")),
      input.handle(typing("-secret")),
      input.handle(key("down", "a")),
      input.handle(key("up", "a")),
      input.handle({ kind: "paste", text: "made-up-paste" }),
      input.handle({ kind: "command", command: "undo" }),
    ];
    input.pageChanged();
    resolve(undefined);
    await Promise.all(waiting);
    expect(contents.insertText).not.toHaveBeenCalled();
    expect(log.filter((entry) => entry !== "turn")).toEqual([]);
    expect(calls("Runtime.evaluate")).toEqual([]);
    await input.handle(typing("next"));
    expect(contents.insertText.mock.calls).toEqual([["next"]]);
  });

  it("stops typing when the page changes while it looks for the field", async () => {
    const { input, contents, send } = setup();
    send.mockImplementationOnce(async () => {
      input.pageChanged();
      return {};
    });
    await input.handle(typing("made-up-secret"));
    expect(contents.insertText).not.toHaveBeenCalled();
  });

  it("lets a key that opens the next page come up there", async () => {
    const { input, log } = setup();
    await input.handle(key("down", "Enter"));
    input.pageChanged();
    await input.handle(key("up", "Enter"));
    expect(log.find((entry) => entry.startsWith("native"))).toBe("native keyDown");
    expect(log.at(-1)).toBe("native keyUp");
  });

  it("keeps a limited number of events for a page that does not keep up", async () => {
    const { input, contents, beforeAct, log } = setup();
    await input.handle(pointer("down"));
    const { promise, resolve } = Promise.withResolvers<undefined>();
    beforeAct.mockImplementationOnce(() => promise);
    const waiting = Array.from({ length: 2_000 }, () => input.handle(typing("a")));
    waiting.push(input.handle(pointer("up")));
    resolve(undefined);
    await Promise.all(waiting);
    expect(contents.insertText).toHaveBeenCalledTimes(501);
    expect(log).toContain("dispatchMouseEvent mouseReleased");
  });

  it("tells which presses the page is going to report", async () => {
    const { input, onSend, state } = setup();
    await input.handle(pointer("down", { button: "right", buttons: 2 }));
    await input.handle(pointer("up", { button: "right" }));
    await input.handle(key("down", "a"));
    await input.handle(key("up", "a"));
    await input.handle({ kind: "text", text: "b", replaceBefore: 0 });
    state.foreignFrame = true;
    await input.handle(key("down", "c"));
    expect(onSend.mock.calls).toEqual([
      [{ kind: "pointer", x: 10, y: 20, button: 2 }],
      [{ kind: "key", key: "a", code: "KeyA" }],
    ]);
  });

  it("takes the turn before it presses, and not for pointing", async () => {
    const { input, log, beforeAct } = setup();
    await input.handle(pointer("move", { button: "none", buttons: 0 }));
    expect(beforeAct).not.toHaveBeenCalled();
    await input.handle(pointer("down"));
    await input.handle(pointer("up"));
    expect(log).toEqual([
      "dispatchMouseEvent mouseMoved",
      "turn",
      "setInterceptDrags true",
      "dispatchMouseEvent mousePressed",
      "dispatchMouseEvent mouseReleased",
      "setInterceptDrags false",
    ]);
  });

  it("drops presses aimed at an older page, but never keeps a button held", async () => {
    const { input, log, state } = setup();
    await input.handle(pointer("down", { view: 0 }));
    await input.handle(pointer("up", { view: 0 }));
    expect(log.filter((entry) => entry.includes("mouse"))).toEqual([]);
    await input.handle(pointer("down"));
    state.view = 2;
    await input.handle(pointer("up"));
    expect(log).toContain("dispatchMouseEvent mouseReleased");
  });

  it("merges moves and scrolling while the page is slow, in order", async () => {
    const { input, blockPress, calls } = setup();
    const unblock = blockPress();
    const pressed = input.handle(pointer("down"));
    for (const x of [11, 12, 13]) void input.handle(pointer("move", { x }));
    const wheel = { kind: "wheel", x: 1, y: 1, view: 1, modifiers: 0, dx: 0 } as const;
    void input.handle({ ...wheel, dy: 10 });
    void input.handle({ ...wheel, dy: 15 });
    const released = input.handle(pointer("up", { x: 13 }));
    unblock();
    await Promise.all([pressed, released]);
    expect(
      calls("Input.dispatchMouseEvent").map(({ type, x, deltaY }) => [type, x, deltaY]),
    ).toEqual([
      ["mousePressed", 10, undefined],
      ["mouseMoved", 13, undefined],
      ["mouseWheel", 1, 25],
      ["mouseReleased", 13, undefined],
    ]);
  });

  it("lets go of buttons and keys when the person leaves, and drops what waits", async () => {
    const { input, log, contents, blockPress } = setup();
    await input.handle(key("down", "a"));
    const unblock = blockPress();
    void input.handle(pointer("down"));
    const dropped = input.handle(key("down", "b"));
    const released = input.release();
    unblock();
    await Promise.all([dropped, released]);
    expect(log.at(-2)).toBe("dispatchMouseEvent mouseReleased");
    expect(log).toContain("native keyUp");
    expect(
      contents.sendInputEvent.mock.calls.filter(([event]) => event.type === "keyDown"),
    ).toHaveLength(1);
  });

  it("lets go of what is held behind a page that does not answer, then sends nothing", async () => {
    const { input, log, contents, onPress, blockPress } = setup();
    await input.handle(key("down", "a"));
    const unblock = blockPress();
    void input.handle(pointer("down"));
    const dropped = input.handle(key("down", "b"));
    const released = input.release();
    await vi.waitFor(() => expect(log).toContain("dispatchMouseEvent mousePressed"));
    await input.abandon();
    expect(log.slice(-3)).toEqual([
      "native keyUp",
      "dispatchMouseEvent mouseReleased",
      "setInterceptDrags false",
    ]);
    expect(onPress.mock.calls.map(([phase]) => phase)).toEqual(["click", "release"]);
    const before = log.length;
    unblock();
    await Promise.all([dropped, released]);
    await input.handle(key("down", "c"));
    await input.handle({ kind: "text", text: "made up", replaceBefore: 0 });
    expect(log.filter((entry) => entry !== "turn")).toHaveLength(
      log.slice(0, before).filter((entry) => entry !== "turn").length,
    );
    expect(contents.insertText).not.toHaveBeenCalled();
    expect(onPress).toHaveBeenCalledTimes(2);
  });

  it("presses nothing when the person leaves before the press reaches the page", async () => {
    const { input, log, onPress } = setup();
    const { promise, resolve } = Promise.withResolvers<undefined>();
    onPress.mockImplementationOnce(() => promise);
    const pressed = input.handle(pointer("down"));
    await vi.waitFor(() => expect(onPress).toHaveBeenCalled());
    await input.abandon();
    resolve(undefined);
    await pressed;
    expect(log).toEqual(["turn"]);
    expect(onPress).toHaveBeenLastCalledWith("release", { x: 10, y: 20 });
  });

  it("types other scripts as text and keeps the machine's clipboard out of it", async () => {
    const { input, contents, log } = setup();
    await input.handle(key("down", "é"));
    await input.handle({ kind: "text", text: "日本", replaceBefore: 0 });
    expect(contents.insertText.mock.calls).toEqual([["é"], ["日本"]]);
    log.length = 0;
    for (const letter of ["c", "x", "v"]) await input.handle(key("down", letter, 4));
    expect(log.filter((entry) => entry !== "turn")).toEqual([]);
  });

  it("types into a frame of another site through that frame", async () => {
    const { input, state, contents, send, log } = setup();
    state.foreignFrame = true;
    await input.handle({ kind: "text", text: "made up", replaceBefore: 0 });
    await input.handle(key("down", "a"));
    expect(contents.insertText).not.toHaveBeenCalled();
    expect(contents.sendInputEvent).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith("Input.insertText", { text: "made up" }, "frame-session");
    expect(log).toContain("dispatchKeyEvent keyDown frame-session");
  });

  it("plays a drag inside the page and cancels it when the person leaves", async () => {
    const { input, calls } = setup();
    const data = { items: [] };
    await input.handle(pointer("down"));
    input.dragIntercepted(data);
    await input.handle(pointer("move", { x: 50 }));
    await input.handle(pointer("move", { x: 60 }));
    await input.handle(pointer("up", { x: 60 }));
    await input.handle(pointer("down"));
    input.dragIntercepted(data);
    await input.handle(pointer("move", { x: 50 }));
    await input.release();
    expect(calls("Input.dispatchDragEvent").map(({ type }) => type)).toEqual([
      "dragEnter",
      "dragOver",
      "drop",
      "dragEnter",
      "dragCancel",
    ]);
  });

  it("says nothing about what was typed when the page fails", async () => {
    const { input, send, contents } = setup();
    contents.insertText.mockRejectedValue(new Error("could not insert made-up-secret"));
    send.mockRejectedValue(new Error("could not paste made-up-secret"));
    await expect(
      input.handle({ kind: "text", text: "made-up-secret", replaceBefore: 0 }),
    ).resolves.toBeUndefined();
    await expect(input.handle({ kind: "paste", text: "made-up-secret" })).resolves.toBeUndefined();
    await expect(input.copy(false)).resolves.toBeNull();
  });

  it("copies after the input before it, and before the input after it", async () => {
    const { input, send } = setup();
    let selected = "";
    const answer = send.getMockImplementation()!;
    send.mockImplementation(async (method, params = {}, sessionId) => {
      const { expression } = params as { expression?: string };
      if (expression === editingCommandExpression("select-all")) {
        // A page that needs a moment.
        for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
        selected = "all of it";
      } else if (expression === copyExpression(true)) {
        const value = selected;
        selected = "";
        return { result: { value } };
      } else if (expression === pasteExpression("next")) selected = "too early";
      return answer(method, params, sessionId);
    });
    void input.handle({ kind: "command", command: "select-all" });
    const copied = input.copy(true);
    void input.handle({ kind: "paste", text: "next" });
    await expect(copied).resolves.toBe("all of it");
  });

  it("does not cut from the next page", async () => {
    const { input, send } = setup();
    void input.handle({ kind: "command", command: "select-all" });
    const copied = input.copy(true);
    input.pageChanged();
    await expect(copied).resolves.toBeNull();
    expect(
      send.mock.calls.some(([, params]) => params?.["expression"] === copyExpression(true)),
    ).toBe(false);
  });

  it.each(["AltGraph", "Clear", "ContextMenu", "F13", "AudioVolumeUp"])(
    "does not play %s, which would reach the page without a name",
    async (name) => {
      const { input, contents, onSend } = setup();
      await input.handle(key("down", name));
      await input.handle(key("up", name));
      expect(contents.sendInputEvent).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
      await input.handle(key("down", "Shift", 8));
      expect(onSend).toHaveBeenCalledTimes(1);
    },
  );
});
