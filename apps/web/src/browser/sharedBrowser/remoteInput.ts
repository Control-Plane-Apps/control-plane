/** Turns mouse and keyboard events into messages for a browser on another machine. */
import { BROWSER_STREAM_LIMITS, sensitive, type BrowserInputEvent } from "@cp/shared/browserStream";

type PointerInput = Extract<BrowserInputEvent, { kind: "pointer" }>;
type WheelInput = Extract<BrowserInputEvent, { kind: "wheel" }>;
type EditCommand = Extract<BrowserInputEvent, { kind: "command" }>["command"];

interface ModifierKeys {
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}

export const modifierBits = (event: ModifierKeys): number =>
  (event.altKey ? 1 : 0) |
  (event.ctrlKey ? 2 : 0) |
  (event.metaKey ? 4 : 0) |
  (event.shiftKey ? 8 : 0);

const BUTTONS = ["left", "middle", "right", "back", "forward"] as const;
export const buttonName = (button: number): PointerInput["button"] => BUTTONS[button] ?? "none";

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Where on the page a point on the screen is, in the page's own pixels. */
export const pagePoint = (
  client: { readonly clientX: number; readonly clientY: number },
  box: { readonly left: number; readonly top: number; readonly width: number },
  page: { readonly width: number },
): { readonly x: number; readonly y: number } => {
  const scale = box.width > 0 ? page.width / box.width : 1;
  return {
    x: clamp((client.clientX - box.left) * scale, -3840, 7680),
    y: clamp((client.clientY - box.top) * scale, -3840, 7680),
  };
};

const DOUBLE_CLICK_MS = 500;
const DOUBLE_CLICK_DISTANCE = 5;

/** Counts single, double and triple clicks. Pointer events do not carry it. */
export const createClickCounter = () => {
  let last = { at: -Infinity, x: 0, y: 0, button: -1, count: 0 };
  return (at: number, x: number, y: number, button: number): number => {
    const again =
      button === last.button &&
      at - last.at <= DOUBLE_CLICK_MS &&
      Math.abs(x - last.x) <= DOUBLE_CLICK_DISTANCE &&
      Math.abs(y - last.y) <= DOUBLE_CLICK_DISTANCE;
    const count = again ? (last.count % 3) + 1 : 1;
    last = { at, x, y, button, count };
    return count;
  };
};

const CLICK_DISTANCE = 5;

/**
 * Keeps a click in one place. Taking control moves and resizes the page while
 * the button is still down, and the release has to land where the press did.
 * Returns null for a move that only looks like one because of that.
 */
export const createPressKeeper = () => {
  let press: { shown: string; clientX: number; clientY: number; x: number; y: number } | null =
    null;
  return (
    phase: PointerInput["phase"],
    client: { readonly clientX: number; readonly clientY: number },
    point: { readonly x: number; readonly y: number },
    /** Anything that changes when the page moves or resizes on screen. */
    shown: string,
  ): { readonly x: number; readonly y: number } | null => {
    if (phase === "down") {
      press = { shown, clientX: client.clientX, clientY: client.clientY, ...point };
      return point;
    }
    const held = press;
    if (phase === "up") press = null;
    if (
      !held ||
      held.shown === shown ||
      Math.abs(client.clientX - held.clientX) > CLICK_DISTANCE ||
      Math.abs(client.clientY - held.clientY) > CLICK_DISTANCE
    ) {
      return point;
    }
    return phase === "up" ? { x: held.x, y: held.y } : null;
  };
};

const LINE_PIXELS = 40;

/** Wheel steps in page pixels, whatever unit the mouse reports. */
export const wheelPixels = (
  event: { readonly deltaX: number; readonly deltaY: number; readonly deltaMode: number },
  page: { readonly width: number; readonly height: number },
): { readonly dx: number; readonly dy: number } => {
  const unitX = event.deltaMode === 1 ? LINE_PIXELS : event.deltaMode === 2 ? page.width : 1;
  const unitY = event.deltaMode === 1 ? LINE_PIXELS : event.deltaMode === 2 ? page.height : 1;
  return { dx: event.deltaX * unitX, dy: event.deltaY * unitY };
};

/**
 * Merges moves and wheel steps down to the allowed rate. The first one goes out
 * at once, and `flush` sends what is left before a click so order is kept.
 */
export const createMoveMerger = (send: (event: PointerInput | WheelInput) => void) => {
  const gapMs = 1000 / BROWSER_STREAM_LIMITS.movesPerSecond;
  let move: PointerInput | null = null;
  let wheel: WheelInput | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    const pending = [move, wheel];
    move = null;
    wheel = null;
    for (const event of pending) if (event) send(event);
  };
  const tick = () => {
    timer = null;
    if (!move && !wheel) return;
    flush();
    timer = setTimeout(tick, gapMs);
  };
  const schedule = () => {
    if (timer === null) tick();
  };
  return {
    move: (event: PointerInput) => {
      move = event;
      schedule();
    },
    wheel: (event: WheelInput) => {
      // Steps for another page or key combination must not be added together.
      if (wheel && (wheel.view !== event.view || wheel.modifiers !== event.modifiers)) flush();
      wheel = {
        ...event,
        dx: clamp((wheel?.dx ?? 0) + event.dx, -10_000, 10_000),
        dy: clamp((wheel?.dy ?? 0) + event.dy, -10_000, 10_000),
      };
      schedule();
    },
    flush,
    dispose: () => {
      if (timer) clearTimeout(timer);
      timer = null;
      move = null;
      wheel = null;
    },
  };
};

// ---------------------------------------------------------------------------
// Keys

export interface KeyLike extends ModifierKeys {
  readonly key: string;
  readonly code: string;
  readonly location: number;
  readonly repeat: boolean;
  readonly isComposing: boolean;
  readonly keyCode?: number;
  readonly getModifierState?: (key: "AltGraph") => boolean;
}

export type KeyPlan =
  /** Let this app or the system have it. */
  | { readonly kind: "local" }
  /** The text field collects it: accents, Japanese, Chinese, and pasting. */
  | { readonly kind: "compose" }
  | { readonly kind: "copy"; readonly cut: boolean }
  | { readonly kind: "send"; readonly events: ReadonlyArray<BrowserInputEvent> };

const MAC_COMMANDS: Readonly<Record<string, EditCommand>> = {
  a: "select-all",
  z: "undo",
  "shift+z": "redo",
  backspace: "delete-line-backward",
};
const OTHER_COMMANDS: Readonly<Record<string, EditCommand>> = {
  a: "select-all",
  z: "undo",
  "shift+z": "redo",
  y: "redo",
  backspace: "delete-word-backward",
};

/** Command and Control keys that belong to the window or the system. */
const WINDOW_KEYS = new Set([
  "q",
  "w",
  "h",
  "m",
  "n",
  "t",
  "r",
  ",",
  "`",
  "-",
  "=",
  "+",
  "0",
  "tab",
]);

export const keyEvent = (event: KeyLike, phase: "down" | "up"): BrowserInputEvent => ({
  kind: "key",
  phase,
  key: sensitive(event.key.slice(0, 32)),
  code: sensitive(event.code.slice(0, 32)),
  location: clamp(event.location, 0, 3),
  repeat: event.repeat,
  modifiers: modifierBits(event),
});

/** What the punctuation keys of a US keyboard give, without and with Shift. */
const US_PUNCTUATION: Readonly<Record<string, string>> = {
  Backquote: "`~",
  Minus: "-_",
  Equal: "=+",
  BracketLeft: "[{",
  BracketRight: "]}",
  Backslash: "\\|",
  Semicolon: ";:",
  Quote: "'\"",
  Comma: ",<",
  Period: ".>",
  Slash: "/?",
};

/**
 * Windows and Linux report AltGr as Control and Alt, as in "@" on a German
 * keyboard. The same two keys with a key's usual character are a shortcut.
 */
const isAltGrText = (event: KeyLike): boolean => {
  if (!event.ctrlKey || !event.altKey || event.metaKey) return false;
  if ([...event.key].length !== 1) return false;
  if (event.getModifierState?.("AltGraph")) return true;
  return (
    !/^[a-z0-9 ]$/i.test(event.key) &&
    !(event.shiftKey && event.code.startsWith("Digit")) &&
    !US_PUNCTUATION[event.code]?.includes(event.key)
  );
};

/** What to do with a pressed key. App shortcuts are checked before this. */
export const planKeyDown = (event: KeyLike, isMac: boolean): KeyPlan => {
  if (event.isComposing || event.keyCode === 229 || event.key === "Dead") {
    return { kind: "compose" };
  }
  if (event.key === "Unidentified") return { kind: "local" };
  if (!isMac && isAltGrText(event)) {
    return {
      kind: "send",
      events: [{ kind: "text", text: sensitive(event.key), replaceBefore: 0 }],
    };
  }
  const primary = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  const key = event.key.toLowerCase();
  if (primary) {
    // The paste event brings the text. Option changes the key, so use the code.
    if (key === "v" || event.code === "KeyV") return { kind: "compose" };
    if (!event.altKey) {
      if (!event.shiftKey && (key === "c" || key === "x"))
        return { kind: "copy", cut: key === "x" };
      const command = (isMac ? MAC_COMMANDS : OTHER_COMMANDS)[
        event.shiftKey ? `shift+${key}` : key
      ];
      if (command) return { kind: "send", events: [{ kind: "command", command }] };
    }
    if (WINDOW_KEYS.has(key)) return { kind: "local" };
    // macOS sends no key-up while Command is held, so let go at once.
    return { kind: "send", events: [keyEvent(event, "down"), keyEvent(event, "up")] };
  }
  if (event.metaKey) return { kind: "local" };
  if (isMac && event.altKey && !event.ctrlKey && key === "backspace") {
    return { kind: "send", events: [{ kind: "command", command: "delete-word-backward" }] };
  }
  return { kind: "send", events: [keyEvent(event, "down")] };
};
