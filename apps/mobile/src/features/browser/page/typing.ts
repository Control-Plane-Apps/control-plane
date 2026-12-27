/**
 * Turns edits in the page's own text field into messages for the shared page.
 *
 * iOS types, corrects, dictates and composes in a real field. That field holds
 * only what was typed since the last tap or special key. Comparing its text
 * before and after each edit gives the characters to remove and to add.
 */

export interface TextEdit {
  readonly text: string;
  /** UTF-16 units to remove before the caret first. */
  readonly replaceBefore: number;
}

export type TypingEvent =
  | ({ readonly kind: "text" } & TextEdit)
  | {
      readonly kind: "command";
      readonly command: "delete-backward" | "delete-word-backward" | "delete-line-backward";
    }
  /** The keyboard replaced everything, for example with a saved password. */
  | { readonly kind: "fill"; readonly text: string };

/** Kept in front of the text, so Backspace still does something in an empty field. */
export const TYPING_GUARD = "\u200b";
/** Longer than any correction, shorter than what one message may remove. */
export const TYPING_KEEP = 500;

const isLowSurrogate = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;

export function textEdit(before: string, after: string): TextEdit | null {
  if (before === after) return null;
  let same = 0;
  const shortest = Math.min(before.length, after.length);
  while (same < shortest && before.charCodeAt(same) === after.charCodeAt(same)) same += 1;
  // Never cut an emoji in half.
  if (
    same > 0 &&
    (isLowSurrogate(before.charCodeAt(same)) || isLowSurrogate(after.charCodeAt(same)))
  ) {
    same -= 1;
  }
  return { text: after.slice(same), replaceBefore: before.length - same };
}

export class TypingBuffer {
  #text = "";
  readonly #guard: string;

  /** Password and code fields go without a guard, so iOS sees an empty field to fill. */
  constructor(guarded: boolean) {
    this.#guard = guarded ? TYPING_GUARD : "";
  }

  /** What the field must hold now. */
  get value(): string {
    return this.#guard + this.#text;
  }

  /** Long enough to be cut before the next word. */
  get isLong(): boolean {
    return this.#text.length > TYPING_KEEP;
  }

  clear(): void {
    this.#text = "";
  }

  /** Call after each finished edit with the field's text and the browser's `inputType`. */
  read(value: string, inputType: string): TypingEvent | null {
    const guardGone = this.#guard !== "" && !value.startsWith(this.#guard);
    const text = value.replaceAll(TYPING_GUARD, "");
    const before = this.#text;
    this.#text = text;
    if (guardGone && before === "" && text === "") return deletion(inputType);
    if (this.#guard === "" && text.length > 1 && isFill(inputType)) return { kind: "fill", text };
    const edit = textEdit(before, text);
    return edit && { kind: "text", ...edit };
  }
}

/** Autofill reports a replacement, or nothing at all. Typing and dictation report insertText. */
const isFill = (inputType: string) => inputType === "" || inputType === "insertReplacementText";

export function deletion(inputType: string): TypingEvent {
  if (inputType === "deleteWordBackward") {
    return { kind: "command", command: "delete-word-backward" };
  }
  if (inputType === "deleteSoftLineBackward" || inputType === "deleteHardLineBackward") {
    return { kind: "command", command: "delete-line-backward" };
  }
  return { kind: "command", command: "delete-backward" };
}

/** Keys sent as keys. Everything that types a character goes through the field instead. */
const NAMED_KEYS = new Set([
  "Enter",
  "Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Delete",
]);

export type KeyMeaning =
  | "key"
  | "copy"
  | "cut"
  | "select-all"
  | "undo"
  | "redo"
  /** Left to the field: characters, Backspace, paste and compositions. */
  | "field";

export function keyMeaning(event: {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly isComposing: boolean;
  readonly keyCode: number;
}): KeyMeaning {
  // 229 is a key the keyboard is still composing with.
  if (event.isComposing || event.keyCode === 229) return "field";
  if (event.metaKey) {
    switch (event.key.toLowerCase()) {
      case "c":
        return "copy";
      case "x":
        return "cut";
      case "a":
        return "select-all";
      case "z":
        return event.shiftKey ? "redo" : "undo";
      case "v":
        return "field";
    }
  }
  if (NAMED_KEYS.has(event.key)) return "key";
  return event.ctrlKey && !event.metaKey && event.key.length === 1 ? "key" : "field";
}
