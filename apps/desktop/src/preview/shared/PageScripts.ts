/**
 * Scripts the shared browser runs inside a page. Each is one expression. They
 * return plain values and never report what a field contains, except for the
 * text a person asked to copy.
 */

/** Finds the focused element, through shadow roots and frames of the same site. */
const FOCUSED = `
  let element = document.activeElement;
  for (;;) {
    if (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    else if (/^I?FRAME$/.test(element?.tagName ?? "") && element.contentDocument?.activeElement)
      element = element.contentDocument.activeElement;
    else break;
  }
  const doc = element?.ownerDocument ?? document;`;

/** The frame element when focus is in a page of another site, otherwise null. */
export const FOREIGN_FRAME_EXPRESSION = `(() => {${FOCUSED}
  return /^I?FRAME$/.test(element?.tagName ?? "") ? element : null;
})()`;

/** Selects `count` characters before the caret, so that typed text replaces them. */
export const selectBeforeCaretExpression = (count: number) => `(() => {${FOCUSED}
  if (typeof element?.selectionStart === "number") {
    const end = element.selectionEnd;
    element.setSelectionRange(Math.max(0, element.selectionStart - ${count}), end);
    return;
  }
  const selection = doc.getSelection();
  if (!selection) return;
  for (let index = 0; index < ${count}; index += 1) selection.modify("extend", "backward", "character");
})()`;

export type EditingCommand =
  | "select-all"
  | "undo"
  | "redo"
  | "delete-backward"
  | "delete-forward"
  | "delete-word-backward"
  | "delete-line-backward";

const EDITING_COMMANDS: Record<
  EditingCommand,
  { readonly run: string; readonly extend?: string; readonly inputType?: string }
> = {
  "select-all": { run: "selectAll" },
  undo: { run: "undo", inputType: "historyUndo" },
  redo: { run: "redo", inputType: "historyRedo" },
  "delete-backward": { run: "delete", inputType: "deleteContentBackward" },
  "delete-forward": { run: "forwardDelete", inputType: "deleteContentForward" },
  "delete-word-backward": {
    run: "delete",
    extend: "word",
    inputType: "deleteWordBackward",
  },
  "delete-line-backward": {
    run: "delete",
    extend: "lineboundary",
    inputType: "deleteSoftLineBackward",
  },
};

export const editingCommandExpression = (command: EditingCommand) => {
  const { run, extend, inputType } = EDITING_COMMANDS[command];
  return `(() => {${FOCUSED}
    ${
      inputType
        ? `if (element && !element.dispatchEvent(new InputEvent("beforeinput", {
            inputType: ${JSON.stringify(inputType)}, bubbles: true, cancelable: true, composed: true,
          }))) return;`
        : ""
    }
    ${
      extend
        ? `const collapsed = typeof element?.selectionStart === "number"
            ? element.selectionStart === element.selectionEnd
            : doc.getSelection()?.isCollapsed;
          if (collapsed) doc.getSelection()?.modify("extend", "backward", ${JSON.stringify(extend)});`
        : ""
    }
    doc.execCommand(${JSON.stringify(run)});
  })()`;
};

/** Pastes plain text the way the page would see a real paste. */
export const pasteExpression = (text: string) => `(() => {${FOCUSED}
  if (!element) return;
  const text = ${JSON.stringify(text)};
  const transfer = new DataTransfer();
  transfer.setData("text/plain", text);
  if (!element.dispatchEvent(new ClipboardEvent("paste", {
    clipboardData: transfer, bubbles: true, cancelable: true, composed: true,
  }))) return;
  if (!element.dispatchEvent(new InputEvent("beforeinput", {
    inputType: "insertFromPaste", data: text, dataTransfer: transfer,
    bubbles: true, cancelable: true, composed: true,
  }))) return;
  doc.execCommand("insertText", false, text);
})()`;

/**
 * The selected text, or what the page puts on the clipboard itself. Null for a
 * password field and when nothing is selected.
 */
export const copyExpression = (cut: boolean) => `(() => {${FOCUSED}
  if (element?.type === "password") return null;
  const transfer = new DataTransfer();
  const handled = element && !element.dispatchEvent(new ClipboardEvent(${JSON.stringify(cut ? "cut" : "copy")}, {
    clipboardData: transfer, bubbles: true, cancelable: true, composed: true,
  }));
  if (handled) return transfer.getData("text/plain") || null;
  const field = typeof element?.selectionStart === "number";
  const text = field
    ? element.value.slice(element.selectionStart, element.selectionEnd)
    : String(doc.getSelection() ?? "");
  if (!text) return null;
  ${cut ? `doc.execCommand("delete");` : ""}
  return text;
})()`;

export type FocusedFieldKind =
  | "none"
  | "text"
  | "multiline"
  | "email"
  | "url"
  | "number"
  | "tel"
  | "search"
  | "password"
  | "code";

export interface FocusedField {
  readonly field: FocusedFieldKind;
  readonly area: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  } | null;
}

const FIELD_KINDS: ReadonlySet<string> = new Set([
  "none",
  "text",
  "multiline",
  "email",
  "url",
  "number",
  "tel",
  "search",
  "password",
  "code",
]);

export const isFocusedField = (value: unknown): value is FocusedField =>
  typeof value === "object" &&
  value !== null &&
  "field" in value &&
  typeof value.field === "string" &&
  FIELD_KINDS.has(value.field) &&
  "area" in value;

/** What kind of field takes the typing, so a phone shows a fitting keyboard. */
export const focusedFieldExpression = (secretExpression: string) => `(() => {${FOCUSED}
  const none = { field: "none", area: null };
  const tag = element?.tagName;
  const editable = element?.isContentEditable;
  if (tag !== "INPUT" && tag !== "TEXTAREA" && !editable) return none;
  if (element.readOnly || element.disabled) return none;
  const types = { text: "text", email: "email", url: "url", number: "number", tel: "tel",
    search: "search", password: "password" };
  let field = tag === "INPUT" ? types[element.type] : "multiline";
  if (!field) return none;
  if (field !== "password" && tag === "INPUT" && (${secretExpression}).secret) {
    field = /password/i.test(element.getAttribute("autocomplete") ?? "") ? "password" : "code";
  }
  if (tag === "INPUT" && /^(numeric|decimal)$/.test(element.inputMode) && field === "text") field = "number";
  const area = element.getBoundingClientRect();
  let x = area.x, y = area.y;
  for (let view = doc.defaultView; view && view !== window; view = view.parent) {
    const frame = view.frameElement?.getBoundingClientRect();
    if (!frame) break;
    x += frame.x; y += frame.y;
  }
  return { field, area: { x, y, width: area.width, height: area.height } };
})()`;

/**
 * Chromium shows the list of a drop-down in a native menu on the machine's own
 * screen, where nobody watching can see or click it. This makes the list part
 * of the page while it is open. Safe to run again in the same document.
 */
export const IN_PAGE_SELECT_EXPRESSION = `(() => {
  const key = Symbol.for("shared-browser.select");
  if (window[key]) return;
  const attribute = "data-shared-browser-open";
  const sheet = new CSSStyleSheet();
  sheet.replaceSync("select[" + attribute + "], select[" + attribute + "]::picker(select)" +
    "{appearance:base-select!important} select[" + attribute + "]::picker-icon{display:none}" +
    "select[" + attribute + "]::picker(select){max-height:60vh;overflow:auto;background:Canvas;color:CanvasText}");
  let current = null;
  const restore = () => {
    current?.removeAttribute(attribute);
    current = null;
  };
  const prepare = (event) => {
    const select = event.composedPath().find((node) => node?.tagName === "SELECT");
    if (current && current !== select) restore();
    if (!select || current || select.multiple || select.size > 1 || select.disabled) return;
    if (event.type === "keydown" && !/^( |Enter|ArrowUp|ArrowDown|F4)$/.test(event.key)) return;
    const root = select.getRootNode();
    if (!root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets.push(sheet);
    select.setAttribute(attribute, "");
    // The list opens right after this event, so the style has to be in place.
    void getComputedStyle(select).appearance;
    current = select;
  };
  const closed = (event) => {
    if (event.target === current) setTimeout(() => {
      if (current && !current.matches(":open")) restore();
    }, 0);
  };
  window.addEventListener("pointerdown", prepare, true);
  window.addEventListener("keydown", prepare, true);
  window.addEventListener("change", closed, true);
  window.addEventListener("blur", closed, true);
  window[key] = () => {
    restore();
    window.removeEventListener("pointerdown", prepare, true);
    window.removeEventListener("keydown", prepare, true);
    window.removeEventListener("change", closed, true);
    window.removeEventListener("blur", closed, true);
    delete window[key];
  };
})()`;

export const RESTORE_SELECT_EXPRESSION = `window[Symbol.for("shared-browser.select")]?.()`;
