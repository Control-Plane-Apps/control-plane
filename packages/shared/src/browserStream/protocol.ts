/**
 * Shared browser stream, version 1: every message between the app that hosts a
 * page (the owner), the server on the same machine, and the apps that watch it
 * (viewers).
 *
 *   owner app  <->  server  <->  viewers
 *
 * Text messages are JSON. Pictures and file pieces are binary, see `binary.ts`.
 * A role in `hello` is a request. The server decides from its own session record.
 */
import {
  flag,
  id,
  integer,
  list,
  messages,
  number,
  oneOf,
  orNull,
  record,
  secretText,
  text,
  variants,
  type Codec,
  type TypeOf,
} from "./codec.ts";

export const BROWSER_STREAM_PATH = "/api/browser-stream";

/** Oldest and newest versions this build speaks. */
export const BROWSER_STREAM_VERSIONS = { min: 1, max: 1 } as const;

/** Optional parts. A side may only use what `welcome` lists. */
export const BROWSER_STREAM_FEATURES = [
  "clipboard",
  "uploads",
  "downloads",
  "site-login",
  "low-quality",
] as const;
export type BrowserStreamFeature = (typeof BROWSER_STREAM_FEATURES)[number];

export const BROWSER_STREAM_LIMITS = {
  /** Length of one text message as sent, in UTF-16 units. */
  messageLength: 4 * 1024 * 1024,
  /** Length of one `paste` or copied text, in UTF-16 units. */
  pasteLength: 512 * 1024,
  /** Length of one `text` event, prompt answer or password. */
  textLength: 16 * 1024,
  urlLength: 2048,
  pictureBytes: 8 * 1024 * 1024,
  fileChunkBytes: 256 * 1024,
  fileBytes: 100 * 1024 * 1024,
  filesPerPrompt: 10,
  tabs: 64,
  viewers: 16,
  /** Pictures sent but not acknowledged, on each hop. */
  picturesInFlight: 2,
  /** File pieces sent but not acknowledged, for each transfer. */
  fileChunksInFlight: 4,
  /** Viewers merge pointer moves and wheel steps down to this. */
  movesPerSecond: 60,
  /** The server closes a viewer that sends more than this. */
  viewerMessagesPerSecond: 400,
  helloWithinMs: 10_000,
  pingEveryMs: 15_000,
  silentForMs: 45_000,
  /** Page dialogs and site passwords. File pickers use `filePromptMs`. */
  promptMs: 60_000,
  filePromptMs: 600_000,
} as const;

const L = BROWSER_STREAM_LIMITS;
const COUNTER = integer(0, Number.MAX_SAFE_INTEGER);
const name = text(256);
const label = id(64);
const tabId = id();
const threadId = id();
const viewerId = id();
const transferId = id();
const promptId = id();
const requestId = id();
const url = text(L.urlLength);
const pageLength = integer(1, 3840);
const pageX = number(-3840, 7680);
const duration = integer(0, 86_400_000);
const sharpness = number(0.25, 4);
const typed = secretText(L.textLength);

// ---------------------------------------------------------------------------
// Start of a connection

const helloFields = {
  versions: record({ min: integer(1, 1_000_000), max: integer(1, 1_000_000) }),
  /** Names this build does not know are kept here and dropped by `agreeOnFeatures`. */
  features: list(id(64), 64),
  appVersion: text(64),
  platform: id(32),
};

/** "low" is for cellular or a slow line. */
const QualityMode = oneOf("normal", "low");
export type BrowserQualityMode = TypeOf<typeof QualityMode>;

const welcomeFields = {
  version: integer(1, 1_000_000),
  features: list(id(64), 64),
  /** The machine the browser runs on, as shown to people. */
  machine: label,
};

/** Either side may ping. The other answers with the same number. */
const pingFields = { ping: { n: COUNTER }, pong: { n: COUNTER } };

// ---------------------------------------------------------------------------
// Viewer to owner

/** Bits: 1 Alt, 2 Control, 4 Meta, 8 Shift (same as the Chromium protocol). */
const modifiers = integer(0, 15);

/**
 * `view` comes from the picture the person was looking at. The owner drops
 * events with an old `view`, so a click never lands on a page they had not seen.
 */
const aimed = { x: pageX, y: pageX, view: COUNTER, modifiers };

const InputEvent = variants("kind", {
  pointer: {
    ...aimed,
    phase: oneOf("move", "down", "up"),
    button: oneOf("none", "left", "middle", "right", "back", "forward"),
    /** Buttons held after this event. Bits: 1 left, 2 right, 4 middle, 8 back, 16 forward. */
    buttons: integer(0, 31),
    clickCount: integer(0, 3),
  },
  /** Positive `dy` moves down the page. CSS pixels. */
  wheel: { ...aimed, dx: number(-10_000, 10_000), dy: number(-10_000, 10_000) },
  /** DOM `KeyboardEvent` key and code. Hidden because keys spell passwords. */
  key: {
    phase: oneOf("down", "up"),
    key: secretText(32),
    code: secretText(32),
    location: integer(0, 3),
    repeat: flag,
    modifiers,
  },
  /**
   * Finished text from a composition, dictation, autocorrect or the phone
   * keyboard. First removes `replaceBefore` UTF-16 units before the caret.
   */
  text: { text: typed, replaceBefore: integer(0, 1000) },
  paste: { text: secretText(L.pasteLength) },
  command: {
    command: oneOf(
      "select-all",
      "undo",
      "redo",
      "delete-backward",
      "delete-forward",
      "delete-word-backward",
      "delete-line-backward",
    ),
  },
  /** Let go of every held key and button, for example when the viewer loses focus. */
  release: {},
});
export type BrowserInputEvent = TypeOf<typeof InputEvent>;

const PromptAnswer = variants("kind", {
  dialog: { accept: flag, text: orNull(typed) },
  "site-login": { user: typed, password: typed },
  files: { transferIds: list(transferId, L.filesPerPrompt) },
  cancel: {},
});
export type BrowserPromptAnswer = TypeOf<typeof PromptAnswer>;

const NavigateAction = variants("kind", {
  url: { url },
  back: {},
  forward: {},
  reload: { ignoreCache: flag },
  stop: {},
});

const transferFields = {
  /** The receiver has everything before `received`. */
  "transfer-ack": { transferId, received: integer(0, L.fileBytes) },
  "transfer-cancel": {
    transferId,
    reason: oneOf("person", "too-large", "too-many", "prompt-closed", "tab-closed", "failed"),
  },
};

const viewerMessageFields = {
  /** Which tab to stream. null stops pictures, for example in the background. */
  watch: { tabId: orNull(tabId) },
  quality: { mode: QualityMode },
  /** Ask for a fresh picture of the watched tab. */
  "picture-request": { tabId },
  /**
   * The space this viewer has. "follow": size the page to it while this viewer
   * is in control. "keep": never resize the page for this viewer.
   */
  viewport: {
    tabId,
    mode: oneOf("follow", "keep"),
    width: pageLength,
    height: pageLength,
    scale: sharpness,
  },
  input: { tabId, event: InputEvent },
  /** The owner answers this viewer with `clipboard` or `failed`. */
  copy: { requestId, tabId, cut: flag },
  "take-control": { tabId },
  "release-control": { tabId },
  /** End the agent's wait now. */
  "let-agent-continue": { tabId },
  navigate: { tabId, action: NavigateAction },
  /** null url opens an empty tab, null profile uses the owner's default. */
  "tab-open": { requestId, url: orNull(url), profileId: orNull(id(64)) },
  "tab-close": { tabId },
  "prompt-answer": { promptId, answer: PromptAnswer },
  /** Sent before the pieces. `prompt-answer` then lists the finished uploads. */
  "upload-start": {
    transferId,
    promptId,
    name: secretText(255),
    mime: text(255),
    size: integer(0, L.fileBytes),
  },
  "download-accept": { transferId },
  ...transferFields,
};
const ViewerMessage = variants("type", viewerMessageFields);
/** What the server passes from a viewer to the owner. */
export type BrowserViewerMessage = TypeOf<typeof ViewerMessage>;

const pictureAck = { tabId, seq: COUNTER };

const ViewerToServer = variants(
  "type",
  {
    hello: { ...helloFields, threadId, label, quality: QualityMode },
    ...pingFields,
    /** This picture was drawn or skipped, the next may come. */
    "picture-ack": pictureAck,
    ...viewerMessageFields,
  },
  ["hello"],
);
export type BrowserViewerToServer = TypeOf<typeof ViewerToServer>;

// ---------------------------------------------------------------------------
// Owner to viewers

const Tab = record({
  tabId,
  /** Never log addresses: they can carry secrets. */
  url,
  title: text(512),
  loading: flag,
  canGoBack: flag,
  canGoForward: flag,
  /** Set when the page could not load. */
  loadError: orNull(record({ code: integer(-100_000, 100_000), message: text(512) })),
  /** The tab that opened this one, for pop-ups. */
  openerTabId: orNull(tabId),
  profileId: id(64),
});
export type BrowserStreamTab = TypeOf<typeof Tab>;

const Profile = record({ id: id(64), name, kind: oneOf("persistent", "incognito") });

/** "owner" is the screen of the machine the browser runs on. */
const Controller = variants("kind", {
  nobody: {},
  owner: {},
  viewer: { viewerId, label },
});

const Prompt = variants("kind", {
  dialog: {
    style: oneOf("alert", "confirm", "prompt", "leave-page"),
    message: text(8192),
    defaultText: typed,
  },
  "site-login": { realm: text(512), proxy: flag },
  files: { multiple: flag, accept: list(text(255), 64) },
});
export type BrowserPrompt = TypeOf<typeof Prompt>;

const ownerMessageFields = {
  /** The full list for the thread, sent on joining and after every change. */
  tabs: { tabs: list(Tab, L.tabs), profiles: list(Profile, 32) },
  control: {
    tabId,
    controller: Controller,
    watchers: list(record({ viewerId, label }), L.viewers),
    /** "button": only `take-control` takes over, used during password entry. */
    takeover: oneOf("input", "button"),
    agent: oneOf("idle", "acting", "waiting"),
    /** Why agent actions wait: a person is active, or is in a password field. */
    hold: oneOf("none", "person", "password"),
    /** Time left when sent. null without a hold. */
    holdEndsInMs: orNull(duration),
  },
  /** The focused field, so a phone can show the right keyboard. */
  focus: {
    tabId,
    field: oneOf(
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
    ),
    /** In page CSS pixels. null when there is no field or it is unknown. */
    area: orNull(record({ x: pageX, y: pageX, width: number(0, 7680), height: number(0, 7680) })),
  },
  /** A CSS cursor name. */
  cursor: { tabId, cursor: id(32) },
  /** Where the agent or the person in control points, for everyone watching. */
  pointer: { tabId, by: oneOf("agent", "person"), x: pageX, y: pageX, pressed: flag },
  prompt: { promptId, tabId, origin: text(L.urlLength), endsInMs: duration, prompt: Prompt },
  "prompt-closed": {
    promptId,
    reason: oneOf("answered", "timed-out", "page-changed", "tab-closed"),
  },
  "tab-opened": { requestId, tabId },
  clipboard: { requestId, text: secretText(L.pasteLength) },
  /** size is null when the site does not say. */
  download: {
    transferId,
    tabId,
    name: secretText(255),
    mime: text(255),
    size: orNull(integer(0, L.fileBytes)),
  },
  /** Something was refused. requestId is null for messages without one. */
  failed: {
    requestId: orNull(requestId),
    code: oneOf(
      "not-in-control",
      "password-entry",
      "unknown-tab",
      "address-not-allowed",
      "too-large",
      "too-many",
      "unsupported",
      "failed",
    ),
  },
  ...transferFields,
};
const OwnerMessage = variants("type", ownerMessageFields);
/** What the server passes from the owner to viewers. */
export type BrowserOwnerMessage = TypeOf<typeof OwnerMessage>;

const ServerToViewer = variants("type", {
  welcome: { ...welcomeFields, viewerId },
  ...pingFields,
  ...ownerMessageFields,
});
export type BrowserServerToViewer = TypeOf<typeof ServerToViewer>;

const OwnerToServer = variants(
  "type",
  {
    hello: helloFields,
    ...pingFields,
    /** To one viewer, or to every viewer of the thread when viewerId is null. */
    "to-viewers": { threadId, viewerId: orNull(viewerId), message: OwnerMessage },
  },
  ["hello"],
);
export type BrowserOwnerToServer = TypeOf<typeof OwnerToServer>;

const ServerToOwner = variants("type", {
  welcome: welcomeFields,
  ...pingFields,
  "viewer-joined": {
    threadId,
    viewerId,
    label,
    platform: id(32),
    features: list(id(64), 64),
    quality: QualityMode,
  },
  "viewer-left": { threadId, viewerId },
  /** The server fills in threadId and viewerId from its own records. */
  "from-viewer": { threadId, viewerId, message: ViewerMessage },
  "picture-ack": { threadId, ...pictureAck },
});
export type BrowserServerToOwner = TypeOf<typeof ServerToOwner>;

const wire = <T>(codec: Codec<T>) => messages(codec, L.messageLength);

/** One strict encoder and decoder for each direction. */
export const viewerToServer = wire(ViewerToServer);
export const serverToViewer = wire(ServerToViewer);
export const ownerToServer = wire(OwnerToServer);
export const serverToOwner = wire(ServerToOwner);

// ---------------------------------------------------------------------------
// Agreement and closing

export interface BrowserStreamVersions {
  readonly min: number;
  readonly max: number;
}

/** The newest shared version, or which side has to update. */
export const agreeOnVersion = (
  theirs: BrowserStreamVersions,
  ours: BrowserStreamVersions = BROWSER_STREAM_VERSIONS,
): number | "client-too-old" | "server-too-old" => {
  if (theirs.max < ours.min) return "client-too-old";
  if (theirs.min > ours.max) return "server-too-old";
  return Math.min(theirs.max, ours.max);
};

/** Known features that every side has. */
export const agreeOnFeatures = (
  ...sides: ReadonlyArray<ReadonlyArray<string>>
): ReadonlyArray<BrowserStreamFeature> =>
  BROWSER_STREAM_FEATURES.filter((feature) => sides.every((side) => side.includes(feature)));

/**
 * Sent as the WebSocket close code, with the name as the close reason.
 * `next` is what the closed side does: nothing, reconnect with growing pauses,
 * or show that something must be fixed first.
 */
export const BROWSER_STREAM_CLOSE = {
  "protocol-error": { code: 4400, next: "stop" },
  /** This device was removed. */
  revoked: { code: 4401, next: "stop" },
  /** The sign-in ran out. Reconnect only after renewing it. */
  expired: { code: 4402, next: "sign-in" },
  "not-allowed": { code: 4403, next: "stop" },
  "thread-gone": { code: 4404, next: "stop" },
  /** The app on the browser's machine is not running, or stopped. */
  "owner-gone": { code: 4405, next: "reconnect" },
  /** Another connection of the same app took the owner's place. */
  "owner-replaced": { code: 4406, next: "stop" },
  silent: { code: 4407, next: "reconnect" },
  "too-many-viewers": { code: 4408, next: "stop" },
  "too-many-messages": { code: 4409, next: "stop" },
  "client-too-old": { code: 4410, next: "update-this-app" },
  "server-too-old": { code: 4411, next: "update-that-machine" },
  "server-stopping": { code: 4412, next: "reconnect" },
} as const;
export type BrowserStreamCloseReason = keyof typeof BROWSER_STREAM_CLOSE;
export type BrowserStreamNextStep = (typeof BROWSER_STREAM_CLOSE)[BrowserStreamCloseReason]["next"];

/** null for an ordinary close or a lost connection: reconnect with growing pauses. */
export const closeReasonOf = (code: number): BrowserStreamCloseReason | null => {
  for (const [reason, close] of Object.entries(BROWSER_STREAM_CLOSE)) {
    if (close.code === code) return reason as BrowserStreamCloseReason;
  }
  return null;
};
