import {
  sensitive,
  type BrowserInputEvent,
  type BrowserServerToViewer,
} from "@cp/shared/browserStream";

import { h } from "./dom.ts";
import { TypingBuffer, deletion, keyMeaning, type TypingEvent } from "./typing.ts";

export type FieldKind = Exclude<Extract<BrowserServerToViewer, { type: "focus" }>["field"], "none">;

export interface KeyboardActions {
  /** false when nothing was sent, for example while someone else is in control. */
  readonly send: (event: BrowserInputEvent) => boolean;
  readonly copy: (cut: boolean) => void;
  readonly openChanged: (open: boolean) => void;
}

const INPUT_MODES: Partial<Record<FieldKind, string>> = {
  email: "email",
  url: "url",
  number: "decimal",
  tel: "tel",
  search: "search",
};
/** Names, addresses and codes must arrive as typed. */
const PLAIN_FIELDS = new Set<FieldKind>(["email", "url", "number", "tel"]);

/**
 * The fields the phone's keyboard types into. They are on the page but cannot be
 * seen: what is typed shows up in the shared page itself.
 */
export class PhoneKeyboard {
  readonly element: HTMLElement;
  readonly #actions: KeyboardActions;
  readonly #fields: {
    readonly text: HTMLTextAreaElement;
    readonly password: HTMLInputElement;
    readonly code: HTMLInputElement;
  };
  #buffer = new TypingBuffer(true);
  #active: HTMLTextAreaElement | HTMLInputElement | null = null;
  #composing = false;
  #switching = false;

  constructor(actions: KeyboardActions) {
    this.#actions = actions;
    const common = { autocorrect: "off", autocapitalize: "off", spellcheck: "false" };
    this.#fields = {
      text: h("textarea", {
        label: "Type into the page",
        attributes: { autocomplete: "off", rows: "1" },
      }),
      password: h("input", {
        label: "Type a password into the page",
        attributes: { ...common, type: "password", autocomplete: "current-password" },
      }),
      code: h("input", {
        label: "Type a code into the page",
        attributes: {
          ...common,
          type: "text",
          inputmode: "numeric",
          autocomplete: "one-time-code",
        },
      }),
    };
    this.element = h("div", { class: "typing" }, ...Object.values(this.#fields));
    for (const field of Object.values(this.#fields)) this.#listen(field);
  }

  get isOpen(): boolean {
    return this.#active !== null;
  }

  /** From a tap when possible: some versions of iOS only then show the keyboard. */
  open(kind: FieldKind): void {
    const field =
      kind === "password"
        ? this.#fields.password
        : kind === "code"
          ? this.#fields.code
          : this.#fields.text;
    if (field === this.#fields.text) {
      const plain = PLAIN_FIELDS.has(kind);
      field.setAttribute("inputmode", INPUT_MODES[kind] ?? "text");
      field.setAttribute("autocorrect", plain ? "off" : "on");
      field.setAttribute("autocapitalize", plain ? "off" : "sentences");
      field.setAttribute("spellcheck", plain ? "false" : "true");
      field.setAttribute("enterkeyhint", kind === "search" ? "search" : "enter");
    }
    if (this.#active === field) return this.caretMoved();
    this.#switching = this.#active !== null;
    this.#active?.blur();
    this.#switching = false;
    this.#active = field;
    this.#buffer = new TypingBuffer(field === this.#fields.text);
    this.#sync();
    field.focus({ preventScroll: true });
    this.#actions.openChanged(true);
  }

  close(): void {
    this.#active?.blur();
  }

  /** The caret in the page is somewhere else now, so earlier text cannot be corrected. */
  caretMoved(): void {
    this.#composing = false;
    this.#buffer.clear();
    this.#sync();
  }

  press(key: string, code = key): void {
    this.#flush("insertText");
    this.#sendKey({ key, code, modifiers: 0, repeat: false });
    this.caretMoved();
  }

  #sendKey(key: { key: string; code: string; modifiers: number; repeat: boolean }): void {
    const event = {
      kind: "key",
      key: sensitive(key.key),
      code: sensitive(key.code),
      location: 0,
      modifiers: key.modifiers,
    } as const;
    if (this.#actions.send({ ...event, phase: "down", repeat: key.repeat })) {
      this.#actions.send({ ...event, phase: "up", repeat: false });
    }
  }

  #sync(): void {
    if (this.#active && this.#active.value !== this.#buffer.value) {
      this.#active.value = this.#buffer.value;
    }
  }

  #deliver(event: TypingEvent): boolean {
    switch (event.kind) {
      case "command":
        return this.#actions.send(event);
      case "text":
        return this.#actions.send({ ...event, text: sensitive(event.text) });
      case "fill":
        return (
          this.#actions.send({ kind: "command", command: "select-all" }) &&
          this.#actions.send({ kind: "text", text: sensitive(event.text), replaceBefore: 0 })
        );
    }
  }

  #flush(inputType: string): void {
    if (!this.#active || this.#composing) return;
    const event = this.#buffer.read(this.#active.value, inputType);
    if (event && !this.#deliver(event)) return this.caretMoved();
    if (this.#buffer.isLong && /\s$/.test(this.#active.value)) this.#buffer.clear();
    this.#sync();
  }

  #listen(field: HTMLTextAreaElement | HTMLInputElement): void {
    field.addEventListener("compositionstart", () => {
      this.#composing = true;
    });
    field.addEventListener("compositionend", () => {
      this.#composing = false;
      this.#flush("insertText");
    });
    field.addEventListener("input", (event) => {
      if (!(event as InputEvent).isComposing) this.#flush((event as InputEvent).inputType ?? "");
    });
    field.addEventListener("beforeinput", (event) => {
      const { inputType } = event as InputEvent;
      if (inputType !== "insertLineBreak" && inputType !== "insertParagraph") return;
      event.preventDefault();
      this.press("Enter");
    });
    field.addEventListener("paste", (event) => {
      event.preventDefault();
      const text = (event as ClipboardEvent).clipboardData?.getData("text/plain") ?? "";
      if (text) this.#actions.send({ kind: "paste", text: sensitive(text) });
      this.caretMoved();
    });
    field.addEventListener("keydown", (event) => {
      const key = event as KeyboardEvent;
      if (key.key === "Backspace" && field.value === "" && !key.isComposing) {
        event.preventDefault();
        this.#deliver(deletion(key.altKey ? "deleteWordBackward" : ""));
        return;
      }
      const meaning = keyMeaning(key);
      if (meaning === "field") return;
      event.preventDefault();
      this.#flush("insertText");
      if (meaning === "copy" || meaning === "cut") return this.#actions.copy(meaning === "cut");
      if (meaning === "key") {
        const modifiers =
          (key.altKey ? 1 : 0) +
          (key.ctrlKey ? 2 : 0) +
          (key.metaKey ? 4 : 0) +
          (key.shiftKey ? 8 : 0);
        this.#sendKey({
          key: key.key,
          // Phone keyboards leave the code empty.
          code: key.code || key.key,
          modifiers,
          repeat: key.repeat,
        });
      } else this.#actions.send({ kind: "command", command: meaning });
      this.caretMoved();
    });
    field.addEventListener("blur", () => {
      if (this.#active !== field) return;
      this.#composing = false;
      // Nothing typed stays in the page.
      this.#buffer.clear();
      field.value = "";
      if (this.#switching) return;
      this.#active = null;
      this.#actions.openChanged(false);
    });
  }
}
