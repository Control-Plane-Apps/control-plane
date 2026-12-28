// @effect-diagnostics globalTimers:off -- Plays input in order from Electron events. Typed text must not reach spans or causes.
import type { PreviewAutomationPressInput } from "@cp/contracts";

import {
  makePreviewAutomationKeySequence,
  makePreviewAutomationNativeKeySequence,
} from "../PreviewKeyboard.ts";
import { FOCUSED_FIELD_EXPRESSION } from "../HumanHold.ts";
import type { PreviewInputSignal } from "../InputSignal.ts";
import {
  copyExpression,
  editingCommandExpression,
  focusedFieldExpression,
  FOREIGN_FRAME_EXPRESSION,
  isFocusedField,
  pasteExpression,
  selectBeforeCaretExpression,
  type EditingCommand,
  type FocusedField,
} from "./PageScripts.ts";

/** Bits: 1 Alt, 2 Control, 4 Meta, 8 Shift. */
type Modifiers = number;
export type PointerButton = "none" | "left" | "middle" | "right" | "back" | "forward";

interface Aimed {
  /** CSS pixels in the page. */
  readonly x: number;
  readonly y: number;
  /** The `view` of the picture the person was looking at. */
  readonly view: number;
  readonly modifiers: Modifiers;
}

/** What a person does in a page they see as a picture. */
export type RemoteInputEvent =
  | ({
      readonly kind: "pointer";
      readonly phase: "move" | "down" | "up";
      readonly button: PointerButton;
      /** Held after this event. Bits: 1 left, 2 right, 4 middle, 8 back, 16 forward. */
      readonly buttons: number;
      readonly clickCount: number;
    } & Aimed)
  | ({ readonly kind: "wheel"; readonly dx: number; readonly dy: number } & Aimed)
  | {
      readonly kind: "key";
      readonly phase: "down" | "up";
      readonly key: string;
      readonly code: string;
      readonly location: number;
      readonly repeat: boolean;
      readonly modifiers: Modifiers;
    }
  | { readonly kind: "text"; readonly text: string; readonly replaceBefore: number }
  | { readonly kind: "paste"; readonly text: string }
  | { readonly kind: "command"; readonly command: EditingCommand }
  | { readonly kind: "release" };

export type Send = (
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
) => Promise<unknown>;

export interface RemoteInputOptions {
  readonly send: Send;
  readonly contents: Pick<Electron.WebContents, "sendInputEvent" | "insertText">;
  readonly isMac: boolean;
  readonly view: () => number;
  /** Stops the agent and waits for it to let go of the page. */
  readonly beforeAct: () => Promise<void>;
  /** A press moves the keyboard focus of the window that hosts the page. */
  readonly onPress: (phase: "click" | "release", at: { x: number; y: number }) => Promise<void>;
  /** The page itself will report this press, sooner or later. Not for frames of other sites. */
  readonly onSend: (signal: PreviewInputSignal) => void;
  /** The session of a frame from another site, undefined when it has none. */
  readonly frameSession: (frameId: string) => string | undefined;
}

const BUTTON_BIT = { left: 1, right: 2, middle: 4, back: 8, forward: 16 } as const;
type HeldButton = keyof typeof BUTTON_BIT;
interface Point {
  readonly x: number;
  readonly y: number;
}
/** `button` of a pointer event. */
const DOM_BUTTON = { left: 0, middle: 1, right: 2, back: 3, forward: 4 } as const;
/** Keys that arrive while a composition runs, or that no page can use. */
const IGNORED_KEYS = new Set(["Process", "Dead", "Unidentified", "Fn", "FnLock", ""]);
/** Wheel events are only answered once the page has scrolled. */
const WHEEL_TIMEOUT_MS = 1_000;
const MAX_FRAME_DEPTH = 8;
/** Events for a page that does not keep up. More are dropped. */
const MAX_WAITING = 500;

/** Waits its turn like input: it copies what the input before it selected. */
interface Copying {
  readonly kind: "copy";
  readonly cut: boolean;
  readonly answer: (text: string) => void;
}
type Waiting = RemoteInputEvent | Copying;

const isLettingGo = (event: Waiting) =>
  event.kind === "release" || ("phase" in event && event.phase === "up");
const isTyping = (event: Waiting) =>
  event.kind !== "pointer" && event.kind !== "wheel" && !isLettingGo(event);

const modifierNames = (mask: Modifiers): PreviewAutomationPressInput["modifiers"] => {
  const names: Array<"Alt" | "Control" | "Meta" | "Shift"> = [];
  if (mask & 1) names.push("Alt");
  if (mask & 2) names.push("Control");
  if (mask & 4) names.push("Meta");
  if (mask & 8) names.push("Shift");
  return names;
};

const isPlainAscii = (key: string) => /^[ -~]$/.test(key);

/**
 * Plays a remote person's input into a page, in order. Failures are silent on
 * purpose: an error could carry what the person typed.
 */
export const createRemoteInput = (options: RemoteInputOptions) => {
  /** The person left and the page did not answer in time. Nothing more reaches it. */
  let abandoned = false;
  const stopIfAbandoned = () => {
    if (abandoned) throw new Error("The person left.");
  };
  const send: Send = async (...command) => {
    stopIfAbandoned();
    return options.send(...command);
  };
  const contents: RemoteInputOptions["contents"] = {
    insertText: async (text) => {
      stopIfAbandoned();
      await options.contents.insertText(text);
    },
    sendInputEvent: (event) => {
      stopIfAbandoned();
      options.contents.sendInputEvent(event);
    },
  };
  const heldButtons = new Map<HeldButton, { x: number; y: number }>();
  /** Being let go of, while the page has not answered yet. */
  let releasing: { readonly button: HeldButton; readonly at: Point; sent: boolean } | null = null;
  /** Shown as pressed to the person at this machine, but not pressed in the page yet. */
  let pressing: Point | null = null;
  let interceptsDrags = false;
  const interceptDrags = (enabled: boolean) => {
    interceptsDrags = enabled;
    return send("Input.setInterceptDrags", { enabled });
  };
  const heldKeys = new Map<string, () => Promise<unknown>>();
  let drag: { readonly data: unknown; entered: boolean } | null = null;
  const queue: Array<{ event: Waiting; readonly page: number; done: () => void }> = [];
  let draining = false;
  /** Rises when another document replaces the page. */
  let page = 0;
  /** The page the event that is being played was meant for. */
  let meantFor = 0;
  /** What was typed for one page never goes into the next. Ends the event. */
  const stayOnPage = () => {
    if (meantFor !== page) throw new Error("The page changed.");
  };

  const buttonMask = () =>
    [...heldButtons.keys()].reduce((mask, button) => mask | BUTTON_BIT[button], 0);

  /** The session that owns the focused field: undefined for the page itself. */
  const focusedSession = async (): Promise<string | undefined> => {
    let sessionId: string | undefined;
    for (let depth = 0; depth < MAX_FRAME_DEPTH; depth += 1) {
      const evaluated = (await send(
        "Runtime.evaluate",
        { expression: FOREIGN_FRAME_EXPRESSION },
        sessionId,
      )) as { result?: { objectId?: string } };
      const objectId = evaluated.result?.objectId;
      if (!objectId) return sessionId;
      const described = (await send("DOM.describeNode", { objectId }, sessionId)) as {
        node?: { frameId?: string };
      };
      await send("Runtime.releaseObject", { objectId }, sessionId);
      const next =
        described.node?.frameId === undefined
          ? undefined
          : options.frameSession(described.node.frameId);
      // A frame without its own session is part of this process, and Chromium
      // finds the focused one there itself.
      if (next === undefined) return sessionId;
      sessionId = next;
    }
    return sessionId;
  };

  const edit = async (expression: string): Promise<unknown> =>
    evaluateIn(await focusedSession(), expression, stayOnPage);

  const evaluateIn = async (
    sessionId: string | undefined,
    expression: string,
    check?: () => void,
  ) => {
    // Editing needs a page that believes it has the focus.
    await send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);
    check?.();
    const evaluated = (await send(
      "Runtime.evaluate",
      { expression, returnByValue: true, userGesture: true },
      sessionId,
    )) as { result?: { value?: unknown } };
    return evaluated.result?.value;
  };

  const insertText = async (text: string) => {
    const sessionId = await focusedSession();
    if (sessionId === undefined) {
      // On the page's own session this would type into whatever has the focus
      // in the hosting window. In a frame of another site it would crash the
      // page, so those go through their own session.
      stayOnPage();
      await contents.insertText(text);
      return;
    }
    await send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);
    stayOnPage();
    await send("Input.insertText", { text }, sessionId);
  };

  const pressKey = async (event: Extract<RemoteInputEvent, { kind: "key" }>) => {
    if (IGNORED_KEYS.has(event.key)) return;
    const held = event.code || event.key;
    if (event.phase === "up") {
      const release = heldKeys.get(held);
      heldKeys.delete(held);
      await release?.();
      return;
    }
    const names = modifierNames(event.modifiers);
    const chord = (event.modifiers & 0b0110) !== 0;
    if (event.key.length === 1 && !isPlainAscii(event.key)) {
      if (!chord) await insertText(event.key);
      return;
    }
    const input = { key: event.key, modifiers: names } as PreviewAutomationPressInput;
    const keys = makePreviewAutomationKeySequence(input, { isMac: options.isMac });
    // The engine cannot play keys it does not know, like AltGraph. The page would
    // get a nameless key, which then looks like a press on this machine.
    if (keys.keyDown.windowsVirtualKeyCode === 0) return;
    const command = keys.keyDown.commands?.[0];
    // The clipboard has its own messages, so these never touch the clipboard
    // of the machine the page runs on.
    if (command === "copy" || command === "cut" || command === "paste") return;
    if (!options.isMac && (event.modifiers & 2) !== 0 && /^[cvx]$/i.test(event.key)) return;
    if (command === "selectAll" || command === "undo" || command === "redo") {
      await edit(editingCommandExpression(command === "selectAll" ? "select-all" : command));
      return;
    }
    if (command === "deleteToBeginningOfLine") {
      await edit(editingCommandExpression("delete-line-backward"));
      return;
    }
    if (event.key === "Backspace" && (event.modifiers & (options.isMac ? 1 : 2)) !== 0) {
      await edit(editingCommandExpression("delete-word-backward"));
      return;
    }
    const sessionId = await focusedSession();
    if (sessionId !== undefined) {
      await send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);
      stayOnPage();
      heldKeys.set(held, () => send("Input.dispatchKeyEvent", keys.keyUp, sessionId));
      await send(
        "Input.dispatchKeyEvent",
        { ...keys.keyDown, ...(event.repeat ? { autoRepeat: true } : {}) },
        sessionId,
      );
      return;
    }
    stayOnPage();
    const native = makePreviewAutomationNativeKeySequence(input, { isMac: options.isMac });
    heldKeys.set(held, async () => contents.sendInputEvent(native.keyUp));
    options.onSend(native.signal);
    contents.sendInputEvent(native.keyDown);
    if (native.char) contents.sendInputEvent(native.char);
  };

  const dispatchMouse = (
    type: "mousePressed" | "mouseReleased" | "mouseMoved",
    at: { readonly x: number; readonly y: number },
    extra: Record<string, unknown>,
  ) =>
    send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, buttons: buttonMask(), ...extra });

  const releaseButton = async (
    button: HeldButton,
    at: { readonly x: number; readonly y: number },
    extra: Record<string, unknown>,
    drop: boolean,
  ) => {
    heldButtons.delete(button);
    const current = { button, at, sent: false };
    releasing = current;
    const dragged = button === "left" ? drag : null;
    if (dragged) drag = null;
    try {
      if (dragged) {
        await send("Input.dispatchDragEvent", {
          type: drop && dragged.entered ? "drop" : "dragCancel",
          x: at.x,
          y: at.y,
          data: dragged.data,
        });
      }
    } finally {
      try {
        current.sent = true;
        await dispatchMouse("mouseReleased", at, { button, clickCount: 1, ...extra });
      } finally {
        // Otherwise `abandon` did the rest, and this could be the next person's press.
        if (!abandoned) {
          releasing = null;
          if (button === "left") await interceptDrags(false);
          await options.onPress("release", at);
        }
      }
    }
  };

  const pointer = async (event: Extract<RemoteInputEvent, { kind: "pointer" }>) => {
    const at = { x: event.x, y: event.y };
    const button = event.button === "none" ? null : event.button;
    if (event.phase === "up") {
      if (button === null || !heldButtons.has(button)) return;
      await releaseButton(
        button,
        at,
        { clickCount: event.clickCount, modifiers: event.modifiers },
        true,
      );
      return;
    }
    if (event.view !== options.view()) return;
    if (event.phase === "move") {
      if (drag) {
        const type = drag.entered ? "dragOver" : "dragEnter";
        drag.entered = true;
        await send("Input.dispatchDragEvent", { type, ...at, data: drag.data });
        return;
      }
      for (const held of heldButtons.keys()) heldButtons.set(held, at);
      const [held] = heldButtons.keys();
      await dispatchMouse("mouseMoved", at, {
        button: held ?? "none",
        modifiers: event.modifiers,
      });
      return;
    }
    if (button === null) return;
    pressing = at;
    await options.onPress("click", at);
    // A native drag would take over the mouse of the machine the page runs on.
    if (button === "left") await interceptDrags(true);
    stopIfAbandoned();
    pressing = null;
    heldButtons.set(button, at);
    options.onSend({ kind: "pointer", ...at, button: DOM_BUTTON[button] });
    await dispatchMouse("mousePressed", at, {
      button,
      clickCount: Math.max(1, event.clickCount),
      modifiers: event.modifiers,
    });
  };

  const wheel = async (event: Extract<RemoteInputEvent, { kind: "wheel" }>) => {
    if (event.view !== options.view()) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: event.x,
        y: event.y,
        deltaX: event.dx,
        deltaY: event.dy,
        modifiers: event.modifiers,
      }),
      new Promise((resolve) => {
        timeout = setTimeout(resolve, WHEEL_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timeout));
  };

  const releaseAll = async () => {
    for (const [held, release] of heldKeys) {
      heldKeys.delete(held);
      await release().catch(() => undefined);
    }
    for (const [button, at] of heldButtons) {
      await releaseButton(button, at, {}, false).catch(() => undefined);
    }
  };

  const perform = async (event: Waiting) => {
    // Pointing at things without a button does not disturb the agent.
    const acts =
      event.kind !== "release" &&
      !(event.kind === "copy" && !event.cut) &&
      !(event.kind === "pointer" && (event.phase === "up" || event.buttons === 0));
    if (acts) await options.beforeAct();
    if (isTyping(event)) stayOnPage();
    switch (event.kind) {
      case "pointer":
        return pointer(event);
      case "wheel":
        return wheel(event);
      case "key":
        return pressKey(event);
      case "text":
        if (event.replaceBefore > 0) {
          await edit(selectBeforeCaretExpression(event.replaceBefore));
        }
        if (event.text !== "") return insertText(event.text);
        if (event.replaceBefore > 0) {
          await edit(editingCommandExpression("delete-backward"));
        }
        return;
      case "paste":
        await edit(pasteExpression(event.text));
        return;
      case "command":
        await edit(editingCommandExpression(event.command));
        return;
      case "copy": {
        const text = await edit(copyExpression(event.cut));
        if (typeof text === "string") event.answer(text);
        return;
      }
      case "release":
        return releaseAll();
    }
  };

  const drain = async () => {
    if (draining) return;
    draining = true;
    for (let entry = queue.shift(); entry; entry = queue.shift()) {
      meantFor = entry.page;
      await perform(entry.event).catch(() => undefined);
      entry.done();
    }
    draining = false;
  };

  /** Merges with the last waiting event, so a slow page is not flooded. */
  const merge = (event: RemoteInputEvent): boolean => {
    const waiting = queue.at(-1);
    const previous = waiting?.event;
    if (!waiting || !previous) return false;
    if (
      event.kind === "pointer" &&
      previous.kind === "pointer" &&
      event.phase === "move" &&
      previous.phase === "move" &&
      event.buttons === previous.buttons
    ) {
      waiting.event = event;
      return true;
    }
    if (
      event.kind === "wheel" &&
      previous.kind === "wheel" &&
      event.view === previous.view &&
      event.modifiers === previous.modifiers
    ) {
      waiting.event = { ...event, dx: event.dx + previous.dx, dy: event.dy + previous.dy };
      return true;
    }
    return false;
  };

  const enqueue = (event: Waiting): Promise<void> => {
    if (queue.length >= MAX_WAITING && !isLettingGo(event)) return Promise.resolve();
    return new Promise((done) => {
      queue.push({ event, page, done });
      void drain();
    });
  };

  return {
    /** Resolves when the page has received the event, or it was dropped. */
    handle: (event: RemoteInputEvent): Promise<void> =>
      merge(event) ? Promise.resolve() : enqueue(event),
    /** The selected text. Null for a password or when nothing is selected. */
    copy: async (cut: boolean): Promise<string | null> => {
      let copied: string | null = null;
      await enqueue({
        kind: "copy",
        cut,
        answer: (text) => {
          copied = text;
        },
      });
      return copied;
    },
    /** The field that takes the typing. Its place is unknown inside a frame of another site. */
    focusedField: async (): Promise<FocusedField | null> => {
      try {
        const sessionId = await focusedSession();
        const field = await evaluateIn(sessionId, focusedFieldExpression(FOCUSED_FIELD_EXPRESSION));
        if (!isFocusedField(field)) return null;
        return sessionId === undefined ? field : { ...field, area: null };
      } catch {
        return null;
      }
    },
    /** Chromium wants to start a native drag, which this plays inside the page. */
    dragIntercepted: (data: unknown) => {
      if (heldButtons.has("left")) drag = { data, entered: false };
    },
    /** A mouse button is down, or about to be. */
    pressing: (): boolean =>
      heldButtons.size > 0 ||
      queue.some(({ event }) => event.kind === "pointer" && event.phase === "down"),
    /** Another document replaced the page: drops what was typed for the last one. */
    pageChanged: (): void => {
      page += 1;
      for (const entry of queue.splice(0)) {
        if (isTyping(entry.event)) entry.done();
        else queue.push(entry);
      }
    },
    /**
     * For when `release` takes too long: lets go of what is still held without
     * waiting its turn, and sends nothing after that. Resolves with the page's answers.
     */
    abandon: async (): Promise<void> => {
      if (abandoned) return;
      const answers: Array<Promise<unknown>> = [...heldKeys.values()].map((release) => release());
      heldKeys.clear();
      const buttons = [
        ...(releasing ? [releasing] : []),
        ...[...heldButtons].map(([button, at]) => ({ button, at, sent: false })),
      ];
      heldButtons.clear();
      for (const { button, at, sent } of buttons) {
        if (!sent) answers.push(dispatchMouse("mouseReleased", at, { button, clickCount: 1 }));
        answers.push(options.onPress("release", at));
      }
      if (pressing) answers.push(options.onPress("release", pressing));
      if (interceptsDrags) answers.push(interceptDrags(false));
      abandoned = true;
      for (const entry of queue.splice(0)) entry.done();
      await Promise.allSettled(answers);
    },
    /** Drops what waits and lets go of everything. */
    release: (): Promise<void> => {
      for (const entry of queue.splice(0)) entry.done();
      return new Promise((done) => {
        queue.push({ event: { kind: "release" }, page, done });
        void drain();
      });
    },
  };
};

export type RemoteInput = ReturnType<typeof createRemoteInput>;
