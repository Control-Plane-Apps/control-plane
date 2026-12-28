import {
  sensitive,
  type BrowserPrompt,
  type BrowserServerToViewer,
  type Sensitive,
} from "@cp/shared/browserStream";
import { resolveBrowserAddress } from "@cp/shared/browserAddress";

import { button, h, icon, iconButton } from "./dom.ts";
import type { AddressProblem, AppToPage, LivePageSetup, PageToApp } from "./hostMessages.ts";
import { PhoneKeyboard, type FieldKind } from "./keyboard.ts";
import type { Picture } from "./pictureQueue.ts";
import {
  BrowserSession,
  NotAllowed,
  SignInNeeded,
  type DownloadTarget,
  type SessionHost,
  type StreamSocket,
} from "./session.ts";
import { PictureView, TouchReader, type Point } from "./touch.ts";

declare global {
  interface Window {
    readonly ReactNativeWebView?: { readonly postMessage: (data: string) => void };
  }
}

const app = {
  post: (message: PageToApp) => window.ReactNativeWebView?.postMessage(JSON.stringify(message)),
};

// ---------------------------------------------------------------------------
// The app's side of a session

const addresses = new Map<
  number,
  { readonly done: (address: string) => void; readonly failed: (error: Error) => void }
>();
const writes = new Map<string, { readonly done: () => void; readonly failed: () => void }>();
let requests = 0;

const addressError = (reason: AddressProblem): Error => {
  switch (reason) {
    case "sign-in":
      return new SignInNeeded();
    case "not-allowed":
      return new NotAllowed();
    case "unreachable":
      return new Error("unreachable");
  }
};

const askForAddress = (renew: boolean) =>
  new Promise<string>((done, failed) => {
    const request = ++requests;
    addresses.set(request, { done, failed });
    app.post({ type: "need-address", request, renew });
  });

function connect(address: string): StreamSocket {
  const socket = new WebSocket(address);
  socket.binaryType = "arraybuffer";
  const stream: StreamSocket = {
    send: (data) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(data);
    },
    close: (code, reason) => socket.close(code, reason),
    onOpen: () => {},
    onMessage: () => {},
    onClose: () => {},
  };
  socket.addEventListener("open", () => stream.onOpen());
  socket.addEventListener("message", (event: MessageEvent<string | ArrayBuffer>) =>
    stream.onMessage(typeof event.data === "string" ? event.data : new Uint8Array(event.data)),
  );
  socket.addEventListener("close", (event) => stream.onClose(event.code));
  return stream;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}

function openDownload(transferId: string, name: Sensitive<string>, mime: string): DownloadTarget {
  app.post({ type: "file-start", transferId, name: name.reveal(), mime });
  return {
    write: (bytes, last) =>
      new Promise((done, reject) => {
        writes.set(transferId, { done, failed: () => reject(new Error("not written")) });
        app.post({ type: "file-piece", transferId, base64: toBase64(bytes), last });
      }),
    cancel: () => {
      writes.delete(transferId);
      app.post({ type: "file-cancel", transferId });
    },
  };
}

// ---------------------------------------------------------------------------
// Elements

const canvas = h("canvas", { attributes: { role: "img", "aria-label": "Shared page" } });
const agentDot = h("div", { class: "agent-dot", attributes: { hidden: "" } });
const overlay = h("div", { class: "overlay" });
const strip = h("div", { class: "strip", attributes: { role: "status" } });
const toast = h("div", { class: "toast", attributes: { role: "status", hidden: "" } });
const stage = h("div", { class: "stage" }, canvas, agentDot, strip, overlay, toast);
const sheets = h("div", { class: "sheets" });
const keys = h("div", { class: "keys" });
const bar = h("div", { class: "bar" });
const cover = h("div", { class: "cover", attributes: { hidden: "" } });
const root = h("main", {}, stage, sheets, keys, bar, cover);

const view = new PictureView();
let session: BrowserSession | null = null;
let setup: LivePageSetup | null = null;
let lift = 0;

// ---------------------------------------------------------------------------
// Pictures

async function decode(bytes: Uint8Array): Promise<ImageBitmap> {
  return createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "image/jpeg" }));
}

async function draw(picture: Picture, isCurrent: () => boolean): Promise<void> {
  const bitmap = await decode(picture.bytes.reveal());
  if (isCurrent()) {
    if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
    }
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
    view.setPage(picture.details.width, picture.details.height);
    place();
  }
  bitmap.close();
}

function forgetPicture(): void {
  canvas.width = 1;
  canvas.height = 1;
  agentDot.hidden = true;
}

function place(): void {
  canvas.style.width = `${view.width}px`;
  canvas.style.height = `${view.height}px`;
  canvas.style.transform = `translate(${view.left}px, ${view.top - lift}px)`;
  const at = session?.agentAt;
  agentDot.hidden = !at || !session?.hasPicture;
  if (!at) return;
  const x = view.left + at.x * view.scale;
  const y = view.top - lift + at.y * view.scale;
  agentDot.style.transform = `translate(${x}px, ${y}px)`;
}

// ---------------------------------------------------------------------------
// Layout: the page area keeps its size under the keyboard, only the picture moves up.

let spaceTimer = 0;
function layout(): void {
  const visible = window.visualViewport;
  const height = visible?.height ?? window.innerHeight;
  root.style.height = `${height}px`;
  root.style.transform = `translateY(${visible?.offsetTop ?? 0}px)`;
  const { width, height: stageHeight } = stage.getBoundingClientRect();
  const typing = keyboard.isOpen || document.activeElement instanceof HTMLInputElement;
  if (!typing) {
    view.setStage(width, stageHeight);
    // Not while the keyboard slides away: the page would change size twice.
    window.clearTimeout(spaceTimer);
    spaceTimer = window.setTimeout(
      () => session?.setSpace(view.stage.width, view.stage.height, window.devicePixelRatio),
      400,
    );
  }
  const area = session?.focus?.area;
  lift = keyboard.isOpen && area ? view.reveal(area, stageHeight) : 0;
  place();
}

// ---------------------------------------------------------------------------
// Keyboard and touch

const keyboard = new PhoneKeyboard({
  send: (event) => {
    if (!session) return false;
    if (session.type(event)) return true;
    if (session.phase === "live") tellWatching();
    return false;
  },
  copy: (cut) => copySelection(cut),
  openChanged: (open) => {
    if (!open) session?.release();
    renderKeys();
    layout();
  },
});
stage.append(keyboard.element);

let closing = 0;
function onFocus(focus: Extract<BrowserServerToViewer, { type: "focus" }>): void {
  window.clearTimeout(closing);
  if (focus.field === "none") {
    // Moving from one field to the next passes through "none".
    closing = window.setTimeout(() => keyboard.close(), 350);
    return;
  }
  if (keyboard.isOpen || session?.choseField) keyboard.open(focus.field);
  layout();
}

const isIn = (area: { x: number; y: number; width: number; height: number }, at: Point) =>
  at.x >= area.x && at.y >= area.y && at.x <= area.x + area.width && at.y <= area.y + area.height;

const onPicture = (point: Point): Point => ({ x: point.x, y: point.y + lift });

const touch = new TouchReader({
  tap: (at, count) => {
    const page = view.toPage(onPicture(at));
    if (!page || !session?.click(page, "left", count)) return;
    keyboard.caretMoved();
    const { focus } = session;
    if (focus && focus.field !== "none" && focus.area && isIn(focus.area, page)) {
      keyboard.open(focus.field);
    }
  },
  longPress: (at) => {
    const page = view.toPage(onPicture(at));
    if (page) session?.click(page, "right", 1);
  },
  drag: (start, dx, dy) => {
    const rest = view.pan(dx, dy);
    place();
    const page = view.toPage(onPicture(start));
    if (!page || !session) return;
    scrolled.at = page;
    scrolled.x -= rest.x / view.scale;
    scrolled.y -= rest.y / view.scale;
    wake();
  },
  pinch: (factor, center, dx, dy) => {
    view.zoomBy(factor, onPicture(center));
    view.pan(dx, dy);
    place();
  },
});

const scrolled = { at: { x: 0, y: 0 }, x: 0, y: 0 };
let awake = false;
/** One frame at a time, and none at rest: this also keeps scrolling at 60 messages a second. */
function wake(): void {
  if (awake) return;
  awake = true;
  requestAnimationFrame(() => {
    awake = false;
    touch.frame(performance.now());
    if (Math.abs(scrolled.x) >= 0.5 || Math.abs(scrolled.y) >= 0.5) {
      const limit = (value: number) => Math.max(-10_000, Math.min(10_000, value));
      const sent = session?.scroll(scrolled.at, limit(scrolled.x), limit(scrolled.y));
      if (!sent && session?.phase === "live") tellWatching();
      scrolled.x = 0;
      scrolled.y = 0;
    }
    if (touch.isMoving) wake();
  });
}

function fingers(event: TouchEvent): Point[] {
  const { left, top } = stage.getBoundingClientRect();
  return Array.from(event.targetTouches, (finger) => ({
    x: finger.clientX - left,
    y: finger.clientY - top,
  }));
}

const listenToTouch = (
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  run: (points: Point[]) => void,
) =>
  canvas.addEventListener(
    type,
    (event) => {
      // Also keeps the keyboard open: the browser would move the caret away.
      event.preventDefault();
      run(fingers(event));
      wake();
    },
    { passive: false },
  );
listenToTouch("touchstart", (points) => touch.down(points, performance.now()));
listenToTouch("touchmove", (points) => touch.move(points, performance.now()));
listenToTouch("touchend", (points) => touch.up(points, performance.now()));
listenToTouch("touchcancel", () => touch.cancel());

// ---------------------------------------------------------------------------
// Copy and paste

async function copySelection(cut: boolean): Promise<void> {
  if (!session) return;
  closeSheet();
  const text = session.copy(cut);
  try {
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") throw new Error();
    // Safari only allows this inside the tap, so it gets a promise.
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": text.then((value) => new Blob([value.reveal()], { type: "text/plain" })),
      }),
    ]);
    tell("Copied");
  } catch {
    text.then(
      (value) => openSheet({ kind: "copied", text: value }),
      () => tell("Select some text in the page first."),
    );
  }
}

async function pasteFromClipboard(): Promise<void> {
  closeSheet();
  let text: string;
  try {
    if (!navigator.clipboard?.readText) throw new Error();
    text = await navigator.clipboard.readText();
  } catch {
    return openSheet({ kind: "paste" });
  }
  paste(text);
}

function paste(text: string): void {
  if (text === "") return;
  if (!session?.type({ kind: "paste", text: sensitive(text) })) tellWatching();
  keyboard.caretMoved();
}

// ---------------------------------------------------------------------------
// Sheets

type Sheet =
  | { readonly kind: "tabs" | "menu" | "paste" }
  | { readonly kind: "copied"; readonly text: Sensitive<string> };
let sheet: Sheet | null = null;
let shownSheet = "";

function openSheet(next: Sheet): void {
  sheet = next;
  shownSheet = "";
  render();
}
function closeSheet(): void {
  sheet = null;
  render();
}

const siteOf = (address: string) => {
  try {
    const { host, protocol } = new URL(address);
    return host || protocol;
  } catch {
    return address;
  }
};

const sheetBox = (title: string, ...children: ReadonlyArray<Node | string | null | false>) =>
  h(
    "section",
    { class: "sheet", attributes: { role: "dialog", "aria-label": title } },
    h("h2", {}, title),
    ...children,
  );

function tabsSheet(live: BrowserSession): HTMLElement {
  return sheetBox(
    "Tabs",
    h(
      "ul",
      {},
      ...live.tabs.map((tab) =>
        h(
          "li",
          { class: tab.tabId === live.tabId ? "current" : "" },
          h(
            "button",
            {
              class: "row",
              onClick: () => {
                closeSheet();
                live.show(tab.tabId);
              },
            },
            h("b", {}, tab.title || siteOf(tab.url) || "New tab"),
            h("small", {}, tab.openerTabId ? `Pop-up, ${siteOf(tab.url)}` : siteOf(tab.url)),
          ),
          iconButton("close", `Close ${tab.title || "tab"}`, () => live.closeTab(tab.tabId)),
        ),
      ),
    ),
    h(
      "div",
      { class: "actions" },
      button("New tab", () => {
        closeSheet();
        live.openTab(null);
      }),
      button("Done", closeSheet, true),
    ),
  );
}

function menuSheet(live: BrowserSession): HTMLElement {
  const item = (text: string, run: () => void, detail?: string, checked?: boolean) =>
    h(
      "li",
      {},
      h(
        "button",
        {
          class: "row",
          onClick: run,
          ...(checked === undefined
            ? {}
            : { attributes: { role: "switch", "aria-checked": String(checked) } }),
        },
        h("b", {}, text),
        detail ? h("small", {}, detail) : null,
        checked ? icon("check") : null,
      ),
    );
  const { device } = setup!;
  return sheetBox(
    "Browser",
    h(
      "ul",
      {},
      item(
        `Fit to ${device === "device" ? "this device" : device}`,
        () => {
          live.setFitToPhone(!live.fitToPhone);
          closeSheet();
        },
        "While you are in control",
        live.fitToPhone,
      ),
      live.has("clipboard") &&
        item("Copy selected text", () => void copySelection(false), "Double tap a word to select"),
      item("Paste", () => void pasteFromClipboard()),
      live.tabId !== null &&
        item("Close tab", () => {
          closeSheet();
          live.closeTab(live.tabId!);
        }),
    ),
    h("div", { class: "actions" }, button("Done", closeSheet, true)),
  );
}

function pasteSheet(): HTMLElement {
  const field = h("textarea", {
    class: "field",
    label: "Paste here",
    attributes: { rows: "2", placeholder: "Touch and hold here, then tap Paste" },
  });
  const take = (text: string) => {
    field.value = "";
    closeSheet();
    paste(text);
  };
  field.addEventListener("paste", (event) => {
    event.preventDefault();
    take(event.clipboardData?.getData("text/plain") ?? "");
  });
  return sheetBox(
    "Paste into the page",
    field,
    h(
      "div",
      { class: "actions" },
      button("Cancel", closeSheet),
      button("Send", () => take(field.value), true),
    ),
  );
}

function copiedSheet(text: Sensitive<string>): HTMLElement {
  return sheetBox(
    "Text from the page",
    h(
      "div",
      { class: "actions" },
      button("Cancel", closeSheet),
      button(
        "Copy",
        () => {
          const field = h("textarea", { class: "offscreen" });
          field.value = text.reveal();
          document.body.append(field);
          field.select();
          const copied = document.execCommand("copy");
          field.remove();
          closeSheet();
          tell(copied ? "Copied" : "The text could not be copied.");
        },
        true,
      ),
    ),
  );
}

type Prompt = NonNullable<BrowserSession["prompt"]>;

function promptSheet(live: BrowserSession, prompt: Prompt): HTMLElement {
  const site = siteOf(prompt.origin);
  const cancel = () => live.answer(prompt.promptId, { kind: "cancel" });
  if (live.otherController !== null) {
    return sheetBox(
      `${site} is asking something`,
      h("p", {}, `${live.otherController} is in control and can answer.`),
      h(
        "div",
        { class: "actions" },
        button("Take control", () => live.takeControl(), true),
      ),
    );
  }
  switch (prompt.prompt.kind) {
    case "dialog":
      return dialogSheet(live, prompt, prompt.prompt, site);
    case "site-login": {
      const user = h("input", {
        class: "field",
        label: "User name",
        attributes: {
          autocomplete: "username",
          autocapitalize: "off",
          autocorrect: "off",
          spellcheck: "false",
          placeholder: "User name",
        },
      });
      const password = h("input", {
        class: "field",
        label: "Password",
        attributes: {
          type: "password",
          autocomplete: "current-password",
          placeholder: "Password",
        },
      });
      const form = h(
        "form",
        {},
        user,
        password,
        h("div", { class: "actions" }, button("Cancel", cancel), submitButton("Sign in")),
      );
      onSubmit(form, () => {
        live.answer(prompt.promptId, {
          kind: "site-login",
          user: sensitive(user.value),
          password: sensitive(password.value),
        });
        user.value = "";
        password.value = "";
      });
      return sheetBox(
        `Sign in to ${site}`,
        h("p", {}, prompt.prompt.realm || (prompt.prompt.proxy ? "The proxy asks for this." : "")),
        form,
      );
    }
    case "files": {
      const { multiple, accept } = prompt.prompt;
      const picker = h("input", {
        label: "Choose files",
        attributes: {
          type: "file",
          ...(multiple ? { multiple: "" } : {}),
          ...(accept.length > 0 ? { accept: accept.join(",") } : {}),
        },
      });
      picker.addEventListener("change", () => {
        live.upload(prompt.promptId, Array.from(picker.files ?? []));
        picker.value = "";
      });
      const sending = live.uploading?.promptId === prompt.promptId;
      return sheetBox(
        multiple ? `Choose files for ${site}` : `Choose a file for ${site}`,
        sending ? h("progress", { label: "Upload", attributes: { max: "1", value: "0" } }) : null,
        h(
          "div",
          { class: "actions" },
          button("Cancel", () => {
            live.cancelUpload();
            cancel();
          }),
          sending
            ? null
            : h("label", { class: "primary" }, multiple ? "Choose files" : "Choose a file", picker),
        ),
      );
    }
  }
}

const submitButton = (text: string) =>
  h("button", { class: "primary", attributes: { type: "submit" } }, text);

const onSubmit = (form: HTMLFormElement, run: () => void) => {
  // The other buttons of a form must not submit it.
  for (const other of form.querySelectorAll("button:not([type])")) {
    other.setAttribute("type", "button");
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    run();
  });
};

function dialogSheet(
  live: BrowserSession,
  { promptId }: Prompt,
  dialog: Extract<BrowserPrompt, { kind: "dialog" }>,
  site: string,
): HTMLElement {
  const answer = (accept: boolean, text: string | null = null) =>
    live.answer(promptId, {
      kind: "dialog",
      accept,
      text: text === null ? null : sensitive(text),
    });
  if (dialog.style === "leave-page") {
    return sheetBox(
      "Leave this page?",
      h("p", {}, dialog.message || "Changes on it may not be saved."),
      h(
        "div",
        { class: "actions" },
        button("Stay", () => answer(false)),
        button("Leave", () => answer(true), true),
      ),
    );
  }
  const title = `${site} says`;
  const message = h("p", { class: "message" }, dialog.message);
  if (dialog.style === "alert") {
    return sheetBox(
      title,
      message,
      h(
        "div",
        { class: "actions" },
        button("OK", () => answer(true), true),
      ),
    );
  }
  if (dialog.style === "confirm") {
    return sheetBox(
      title,
      message,
      h(
        "div",
        { class: "actions" },
        button("Cancel", () => answer(false)),
        button("OK", () => answer(true), true),
      ),
    );
  }
  const field = h("input", {
    class: "field",
    label: "Answer",
    attributes: { autocomplete: "off" },
  });
  field.value = dialog.defaultText.reveal();
  const form = h(
    "form",
    {},
    field,
    h(
      "div",
      { class: "actions" },
      button("Cancel", () => answer(false)),
      submitButton("OK"),
    ),
  );
  onSubmit(form, () => {
    answer(true, field.value);
    field.value = "";
  });
  return sheetBox(title, message, form);
}

const sizeText = (bytes: number | null) =>
  bytes === null
    ? ""
    : bytes < 1_000_000
      ? `${Math.max(1, Math.round(bytes / 1000))} KB`
      : `${(bytes / 1_000_000).toFixed(1)} MB`;

function downloadSheet(live: BrowserSession): HTMLElement {
  const download = live.downloads[0]!;
  const { transferId } = download;
  const running = download.state === "running";
  return sheetBox(
    running ? "Downloading" : `Save to this ${setup!.device}?`,
    h("p", { class: "message" }, download.name.reveal(), h("small", {}, sizeText(download.size))),
    h(
      "div",
      { class: "actions" },
      button(running ? "Cancel" : "Not now", () => live.dismissDownload(transferId)),
      running ? null : button("Save", () => live.acceptDownload(transferId), true),
    ),
  );
}

/** What is open, and a name for it: a sheet is only rebuilt when its name changes. */
function currentSheet(live: BrowserSession): readonly [string, () => HTMLElement] | null {
  const { prompt } = live;
  if (live.phase !== "live") return null;
  if (prompt) {
    const sending = live.uploading?.promptId === prompt.promptId;
    return [
      `prompt ${prompt.promptId} ${live.otherController ?? ""} ${sending}`,
      () => promptSheet(live, prompt),
    ];
  }
  if (sheet?.kind === "tabs") {
    return [`tabs ${live.tabId} ${JSON.stringify(live.tabs)}`, () => tabsSheet(live)];
  }
  if (sheet?.kind === "menu") return [`menu ${live.fitToPhone}`, () => menuSheet(live)];
  if (sheet?.kind === "paste") return ["paste", pasteSheet];
  if (sheet?.kind === "copied") {
    const { text } = sheet;
    return ["copied", () => copiedSheet(text)];
  }
  const download = live.downloads[0];
  return download
    ? [`download ${download.transferId} ${download.state}`, () => downloadSheet(live)]
    : null;
}

function renderSheet(live: BrowserSession): void {
  const current = currentSheet(live);
  const name = current?.[0] ?? "";
  if (name !== shownSheet) {
    shownSheet = name;
    // A page behind a sheet should not keep the keyboard.
    if (current) keyboard.close();
    sheets.replaceChildren(
      ...(current
        ? [
            h("div", { class: "shade", onClick: () => (live.prompt ? undefined : closeSheet()) }),
            current[1](),
          ]
        : []),
    );
  }
  const { uploading } = live;
  const progress = sheets.querySelector("progress");
  if (progress && uploading) progress.value = uploading.sent / Math.max(1, uploading.size);
}

// ---------------------------------------------------------------------------
// Status line, messages and the bar

let toastTimer = 0;
function tell(text: string): void {
  toast.textContent = text;
  toast.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.hidden = true;
  }, 3500);
}

function tellWatching(): void {
  if (!session) return;
  const { otherController } = session;
  if (otherController !== null)
    tell(`${otherController} is in control. Tap the page to take over.`);
}

function renderStrip(live: BrowserSession): void {
  const { control, otherController, inControl, agentWaits } = live;
  let text = "";
  let action: readonly [string, () => void] | null = null;
  if (live.phase === "live" && live.tabId !== null) {
    if (otherController !== null) {
      text =
        control.takeover === "button"
          ? `${otherController} is typing a password`
          : `${otherController} is in control`;
      action = ["Take control", () => live.takeControl()];
    } else if (agentWaits !== null) {
      text = `Agent waits, ${agentWaits} s`;
      if (inControl) action = ["Let agent continue", () => live.letAgentContinue()];
    } else if (control.agent === "acting") text = "The agent is using this page";
  }
  strip.hidden = text === "";
  const key = `${text}|${action?.[0] ?? ""}`;
  if (strip.dataset.key === key) return;
  strip.dataset.key = key;
  strip.replaceChildren(
    ...(text === ""
      ? []
      : [h("span", {}, text), ...(action ? [button(action[0], action[1])] : [])]),
  );
}

function renderOverlay(live: BrowserSession): void {
  const { notice, tab } = live;
  let content: ReadonlyArray<Node> = [];
  let key = "";
  if (notice) {
    key = `notice ${notice.title}`;
    content = [
      h("h2", {}, notice.title),
      h("p", {}, notice.detail),
      ...(notice.retry ? [button("Try again", () => live.retry(), true)] : []),
    ];
  } else if (live.phase === "paused") key = "paused";
  else if (live.phase !== "live") {
    key = "connecting";
    content = [h("p", {}, `Connecting to ${live.machine}...`)];
  } else if (tab === null) {
    key = "no-tab";
    content = [
      h("h2", {}, "No page is open"),
      h("p", {}, "Type an address below, or let the agent open one."),
    ];
  } else if (tab.loadError) {
    key = `error ${tab.tabId} ${tab.loadError.code} ${tab.url}`;
    content = [
      h("h2", {}, "This page did not load"),
      h("p", {}, tab.loadError.message),
      button("Try again", () => live.navigate({ kind: "reload", ignoreCache: false }), true),
    ];
  } else if (!live.hasPicture) {
    key = "loading";
    content = [h("p", {}, "Loading the page...")];
  }
  if (overlay.dataset.key === key) return;
  overlay.dataset.key = key;
  overlay.hidden = key === "";
  overlay.replaceChildren(...content);
}

const backButton = iconButton("back", "Back", () => session?.navigate({ kind: "back" }));
const forwardButton = iconButton("forward", "Forward", () =>
  session?.navigate({ kind: "forward" }),
);
const reloadButton = h("button", { class: "icon reload", label: "Reload" }, icon("reload"));
reloadButton.addEventListener("click", () =>
  session?.navigate(
    session.tab?.loading ? { kind: "stop" } : { kind: "reload", ignoreCache: false },
  ),
);
const addressText = h("span", {});
const addressButton = h(
  "button",
  { class: "address", label: "Address", onClick: () => editAddress() },
  addressText,
);
const keyboardButton = iconButton("keyboard", "Keyboard", () => {
  const field = session?.focus?.field;
  keyboard.open(field && field !== "none" ? field : ("text" satisfies FieldKind));
});
const tabsButton = h("button", { class: "icon tabs", label: "Tabs" });
tabsButton.addEventListener("click", () => openSheet({ kind: "tabs" }));
const moreButton = iconButton("more", "More", () => openSheet({ kind: "menu" }));
const mainBar = [
  backButton,
  forwardButton,
  h("div", { class: "pill" }, addressButton, reloadButton),
  keyboardButton,
  tabsButton,
  moreButton,
];
bar.append(...mainBar);

function editAddress(): void {
  const field = h("input", {
    class: "field",
    label: "Address or search",
    attributes: {
      type: "text",
      autocomplete: "off",
      autocapitalize: "off",
      autocorrect: "off",
      spellcheck: "false",
      enterkeyhint: "go",
      placeholder: "Address or search",
    },
  });
  field.value = session?.tab?.url ?? "";
  const done = () => {
    bar.replaceChildren(...mainBar);
    layout();
  };
  const form = h("form", { class: "edit" }, field, button("Cancel", done));
  onSubmit(form, () => {
    const target = resolveBrowserAddress(field.value, "google");
    if (target?._tag === "Invalid") return tell(target.message);
    if (target) session?.navigate({ kind: "url", url: target.url });
    done();
  });
  field.addEventListener("blur", () => window.setTimeout(done, 100));
  bar.replaceChildren(form);
  field.focus();
  field.select();
}

function renderBar(live: BrowserSession): void {
  const { tab } = live;
  const isLive = live.phase === "live";
  backButton.disabled = !isLive || !tab?.canGoBack;
  forwardButton.disabled = !isLive || !tab?.canGoForward;
  reloadButton.disabled = !isLive || !tab;
  addressButton.disabled = !isLive;
  keyboardButton.disabled = !isLive || !tab;
  tabsButton.disabled = !isLive;
  moreButton.disabled = !isLive;
  addressText.textContent = tab ? siteOf(tab.url) || "New tab" : "Address or search";
  tabsButton.textContent = String(live.tabs.length);
  tabsButton.setAttribute("aria-label", `Tabs, ${live.tabs.length} open`);
  const loading = tab?.loading === true;
  if (reloadButton.dataset.loading !== String(loading)) {
    reloadButton.dataset.loading = String(loading);
    reloadButton.setAttribute("aria-label", loading ? "Stop" : "Reload");
    reloadButton.replaceChildren(icon(loading ? "close" : "reload"));
  }
}

function renderKeys(): void {
  keys.hidden = !keyboard.isOpen;
  bar.hidden = keyboard.isOpen;
}
/** Buttons above the keyboard must not take the caret away from it. */
const key = (element: HTMLButtonElement) => {
  for (const type of ["touchstart", "mousedown"] as const) {
    element.addEventListener(type, (event) => event.preventDefault(), { passive: false });
  }
  // A cancelled touch makes no click, so act when the finger lifts.
  element.addEventListener("touchend", (event) => {
    event.preventDefault();
    element.click();
  });
  return element;
};
keys.append(
  ...[
    button("Tab", () => keyboard.press("Tab")),
    button("Esc", () => keyboard.press("Escape")),
    iconButton("back", "Left", () => keyboard.press("ArrowLeft")),
    iconButton("forward", "Right", () => keyboard.press("ArrowRight")),
    iconButton("up", "Up", () => keyboard.press("ArrowUp")),
    iconButton("down", "Down", () => keyboard.press("ArrowDown")),
    button("Paste", () => void pasteFromClipboard()),
    button("Done", () => keyboard.close(), true),
  ].map(key),
);

let renderQueued = false;
function render(): void {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    if (!session) return;
    if (!session.hasPicture) forgetPicture();
    if (session.phase !== "live") keyboard.close();
    if (session.phase === "stopped") {
      // Copied text and an address being edited go too.
      sheet = null;
      if (bar.firstChild !== backButton) bar.replaceChildren(...mainBar);
    }
    renderStrip(session);
    renderOverlay(session);
    renderBar(session);
    renderSheet(session);
    renderKeys();
    layout();
  });
}

// ---------------------------------------------------------------------------
// Messages from the app

function begin(next: LivePageSetup): void {
  if (session) return;
  setup = next;
  const host: SessionHost = {
    address: askForAddress,
    connect,
    draw,
    changed: render,
    focused: onFocus,
    tell,
    openDownload,
    now: () => performance.now(),
    later: (ms, run) => {
      const timer = window.setTimeout(run, ms);
      return () => window.clearTimeout(timer);
    },
    random: Math.random,
  };
  session = new BrowserSession(next, host);
  session.setCellular(cellular);
  if (presence !== "stopped") session.start();
}

let cellular = false;
let presence: "active" | "covered" | "stopped" = "active";

function setPresence(next: typeof presence): void {
  const before = presence;
  presence = next;
  cover.hidden = next === "active";
  if (!session || before === next) return;
  touch.cancel();
  if (next === "stopped") {
    keyboard.close();
    session.pause();
    forgetPicture();
  } else if (before === "stopped") session.start();
}

function receive(message: AppToPage): void {
  switch (message.type) {
    case "setup":
      return begin(message);
    case "theme":
      document.documentElement.style.colorScheme = message.dark ? "dark" : "light";
      for (const [name, value] of Object.entries(message.colors)) {
        document.documentElement.style.setProperty(`--${name}`, value);
      }
      return;
    case "address":
      addresses.get(message.request)?.done(message.address);
      addresses.delete(message.request);
      return;
    case "address-failed":
      addresses.get(message.request)?.failed(addressError(message.reason));
      addresses.delete(message.request);
      return;
    case "presence":
      return setPresence(message.presence);
    case "network":
      cellular = message.cellular;
      session?.setCellular(cellular);
      return;
    case "file-written": {
      const write = writes.get(message.transferId);
      writes.delete(message.transferId);
      if (message.ok) write?.done();
      else write?.failed();
    }
  }
}

function onMessage(event: Event): void {
  const { data } = event as MessageEvent<unknown>;
  if (typeof data === "string") receive(JSON.parse(data) as AppToPage);
}

document.body.append(root);
// iOS delivers on window, Android on document.
window.addEventListener("message", onMessage);
document.addEventListener("message", onMessage);
window.visualViewport?.addEventListener("resize", layout);
window.visualViewport?.addEventListener("scroll", layout);
window.addEventListener("resize", layout);
window.setInterval(() => {
  if (!session || session.phase === "paused") return;
  session.tick();
  renderStrip(session);
}, 1000);
renderKeys();
layout();
app.post({ type: "ready" });
