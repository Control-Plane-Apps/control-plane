// @effect-diagnostics globalTimers:off -- Driven by messages and page events. Typed text and pictures must not reach spans or causes.
/**
 * The machine's own app in the shared browser: decides who controls each tab,
 * checks every ID a viewer sends, and passes pictures, input, questions and
 * files between the pages here (`SharedTabs.ts`) and the people elsewhere.
 *
 * Nothing is queued, retried, logged or stored. The server already decided who
 * may connect. It does not check the IDs in messages, so that happens here.
 */
import type { BrowserProfile, DesktopPreviewSharedReport } from "@cp/contracts";
import {
  BROWSER_STREAM_LIMITS as LIMITS,
  BrowserStreamFormatError,
  encodeBinary,
  ownerToServer,
  sensitive,
  type BrowserFileChunkDetails,
  type BrowserInputEvent,
  type BrowserOwnerMessage,
  type BrowserQualityMode,
  type BrowserServerToOwner,
  type BrowserStreamBinary,
  type BrowserStreamFeature,
  type BrowserStreamTab,
  type BrowserViewerMessage,
} from "@cp/shared/browserStream";
import { normalizePreviewUrl } from "@cp/shared/preview";

import type { SharedTabState } from "../Manager.ts";
import {
  startDownload,
  startUpload,
  type CancelReason,
  type Download,
  type Upload,
} from "./OwnerFiles.ts";
import type { PagePromptAnswer } from "./PagePrompts.ts";
import type { FocusedField } from "./PageScripts.ts";
import type { TabPicture } from "./PictureFeed.ts";
import type { RemoteInputEvent } from "./RemoteInput.ts";
import type { PageSize, SharedPageState, SharedTabEvent, SharedTabs } from "./SharedTabs.ts";

type Message<T extends BrowserOwnerMessage["type"]> = Extract<BrowserOwnerMessage, { type: T }>;
type FailedCode = Message<"failed">["code"];

export interface BrowserOwnerOptions {
  readonly tabs: SharedTabs;
  readonly tabState: (runtimeTabId: string) => SharedTabState | null;
  readonly letAgentContinue: (runtimeTabId: string) => Promise<void>;
  readonly navigate: (runtimeTabId: string, url: string) => Promise<void>;
  /** Through the server's own list. Null when it did not work. */
  readonly openTab: (request: {
    readonly threadId: string;
    readonly url: string | null;
    readonly profileId: string | null;
  }) => Promise<string | null>;
  readonly closeTab: (request: {
    readonly threadId: string;
    readonly tabId: string;
  }) => Promise<boolean>;
  /** Threads people watch now. The app window reports their tabs through `report`. */
  readonly onThreads: (threadIds: ReadonlyArray<string>) => void;
  /** A smaller copy of a picture, for a slow line. Null when it cannot make one. */
  readonly shrink: (jpeg: Buffer) => Buffer | null;
  readonly send: (data: string | Uint8Array) => void;
}

type Controller =
  | { readonly kind: "nobody" }
  | { readonly kind: "owner" }
  | { readonly kind: "viewer"; readonly viewerId: string };
const NOBODY: Controller = { kind: "nobody" };

interface Viewer {
  readonly viewerId: string;
  readonly threadId: string;
  readonly label: string;
  readonly features: ReadonlyArray<string>;
  quality: BrowserQualityMode;
  watching: string | null;
  /** The space this viewer has for each tab, null for "keep". */
  readonly space: Map<string, PageSize | null>;
  readonly uploads: Map<string, Upload>;
  refusedAt: number;
}

/** Pictures on their way to the server, and the newest one without room. */
interface Lane {
  inFlight: number;
  waiting: TabPicture | null;
}

interface OwnerTab {
  /** As in the server's list. Pop-ups are not in that list and use the engine's ID. */
  readonly tabId: string;
  readonly thread: Thread;
  readonly openerTabId: string | null;
  /** The engine's name for the tab. It changes when the server restarts. */
  engineId: string;
  listed: { readonly profileId: string; readonly page: SharedPageState };
  /** Pop-ups share these with the page that opened them. */
  readonly control: { controller: Controller };
  watched: boolean;
  mode: BrowserQualityMode;
  askedSize: string;
  focus: FocusedField | null;
  cursor: string | null;
  seq: number;
  readonly lanes: { readonly main: Lane; readonly low: Lane };
  readonly sent: Map<number, "main" | "low">;
  lowAt: number;
  saidControl: { readonly key: string; readonly holdEndsAt: number } | null;
}

interface Thread {
  readonly threadId: string;
  readonly viewers: Map<string, Viewer>;
  readonly tabs: Map<string, OwnerTab>;
  /** False until the app window told which tabs there are. */
  known: boolean;
  profiles: ReadonlyArray<BrowserProfile>;
  saidTabs: string;
  saidTabsAt: number;
  tabsTimer: ReturnType<typeof setTimeout> | undefined;
  readonly opening: Map<string, () => void>;
}

interface Question {
  readonly tab: OwnerTab;
  readonly message: Message<"prompt">;
  readonly endsAt: number;
}

interface Offer {
  readonly tab: OwnerTab;
  readonly message: Message<"download">;
  readonly path: string;
  readonly size: number;
  /** Who may still take it. */
  readonly offeredTo: Set<string>;
  readonly downloads: Map<string, Download>;
  taken: boolean;
}

const LOW_EVERY_MS = 125;
const CONTROL_SOON_MS = 50;
/** Tab lists that differ only in what the pages say about themselves. */
const TABS_EVERY_MS = 200;
const REFUSE_EVERY_MS = 500;
const REOPEN_AFTER_MS = 500;
const PAGE_READY_MS = 10_000;
const PAGE_POLL_MS = 100;
/** A hold that ends this much later than people were told is worth a message. */
const HOLD_CHANGE_MS = 1_000;

const now = () => performance.now();
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

const emptyLane = (): Lane => ({ inFlight: 0, waiting: null });

/** The rules of a local address bar. Null when the address may not be opened. */
export const allowedAddress = (raw: string): string | null => {
  try {
    return normalizePreviewUrl(raw);
  } catch {
    return null;
  }
};

const revealInput = (event: BrowserInputEvent): RemoteInputEvent => {
  switch (event.kind) {
    case "key":
      return { ...event, key: event.key.reveal(), code: event.code.reveal() };
    case "text":
      return { ...event, text: event.text.reveal() };
    case "paste":
      return { kind: "paste", text: event.text.reveal() };
    default:
      return event;
  }
};

const isPress = (event: BrowserInputEvent) => event.kind === "pointer" && event.phase === "down";

export const createBrowserOwner = (options: BrowserOwnerOptions) => {
  const { tabs: engine } = options;
  const viewers = new Map<string, Viewer>();
  const threads = new Map<string, Thread>();
  const questions = new Map<string, Question>();
  const offers = new Map<string, Offer>();
  /** Uploads a page was given. It may read them until another page replaces it. */
  const usedUploads = new Map<Upload, { readonly tab: OwnerTab; readonly viewerId: string }>();
  /** Tabs the person at this machine used last, so a hold there is theirs. */
  const lastUsedHere = new Set<string>();
  /**
   * Starting and stopping of each page, one after the other. By the engine's name,
   * because a thread that everyone left is forgotten before its pages have stopped.
   */
  const works = new Map<string, Promise<void>>();
  const inTurn = (engineId: string, step: () => Promise<void>) => {
    const work = (works.get(engineId) ?? Promise.resolve())
      .then(step)
      .catch(() => undefined)
      .then(() => {
        if (works.get(engineId) === work) works.delete(engineId);
      });
    works.set(engineId, work);
  };

  // -------------------------------------------------------------------------
  // Sending

  const send = (encode: () => string | Uint8Array): boolean => {
    let data: string | Uint8Array;
    try {
      data = encode();
    } catch (error) {
      // Over a limit of the format. One message is lost, not the connection.
      if (error instanceof BrowserStreamFormatError) return false;
      throw error;
    }
    options.send(data);
    return true;
  };
  const tell = (threadId: string, viewerId: string | null, message: BrowserOwnerMessage) =>
    send(() => ownerToServer.encode({ type: "to-viewers", threadId, viewerId, message }));
  const tellThread = (
    thread: Thread,
    message: BrowserOwnerMessage,
    feature?: BrowserStreamFeature,
  ) => {
    if (thread.viewers.size === 0) return;
    const able = [...thread.viewers.values()].filter(
      ({ features }) => feature === undefined || features.includes(feature),
    );
    if (able.length === thread.viewers.size) return void tell(thread.threadId, null, message);
    for (const { viewerId } of able) tell(thread.threadId, viewerId, message);
  };
  const refuse = (viewer: Viewer, code: FailedCode, requestId: string | null = null) =>
    tell(viewer.threadId, viewer.viewerId, { type: "failed", requestId, code });
  const cancelTransfer = (viewer: Viewer, transferId: string, reason: CancelReason) =>
    tell(viewer.threadId, viewer.viewerId, { type: "transfer-cancel", transferId, reason });

  // -------------------------------------------------------------------------
  // Tabs

  const rootOf = (tab: OwnerTab): OwnerTab =>
    (tab.openerTabId === null ? undefined : tab.thread.tabs.get(tab.openerTabId)) ?? tab;
  /** A page with its pop-ups. They are controlled together. */
  const groupOf = (tab: OwnerTab): ReadonlyArray<OwnerTab> =>
    [...tab.thread.tabs.values()].filter((other) => other.control === tab.control);
  const byEngineId = (engineId: string): OwnerTab | undefined => {
    for (const thread of threads.values()) {
      for (const tab of thread.tabs.values()) if (tab.engineId === engineId) return tab;
    }
    return undefined;
  };

  const describeTab = (tab: OwnerTab): BrowserStreamTab => {
    const { profileId, page } = tab.listed;
    // Nearer than the server's list, which does not hear about every title.
    const state = tab.openerTabId === null ? options.tabState(tab.engineId) : null;
    const status = state && state.navStatus.kind !== "Idle" ? state.navStatus : null;
    return {
      tabId: tab.tabId,
      url: (status?.url ?? page.url).slice(0, LIMITS.urlLength),
      title: (status?.title ?? page.title).slice(0, 512),
      loading: status ? status.kind === "Loading" : page.loading,
      canGoBack: state?.canGoBack ?? page.canGoBack,
      canGoForward: state?.canGoForward ?? page.canGoForward,
      loadError:
        status?.kind === "LoadFailed"
          ? {
              code: clamp(Math.trunc(status.code), -100_000, 100_000),
              message: status.description.slice(0, 512),
            }
          : null,
      openerTabId: tab.openerTabId,
      profileId,
    };
  };

  const tabsMessage = (thread: Thread): Message<"tabs"> => ({
    type: "tabs",
    tabs: [...thread.tabs.values()].slice(0, LIMITS.tabs).map(describeTab),
    profiles: thread.profiles
      .slice(0, 32)
      .map(({ id, name, kind }) => ({ id, name: name.slice(0, 256), kind })),
  });
  const tabIds = (thread: Thread) => [...thread.tabs.keys()].join();
  /** `now` when tabs came or went. Pages may change their titles as often as they like. */
  const syncTabs = (thread: Thread, when: "now" | "soon" = "soon") => {
    if (!thread.known) return;
    const wait = when === "now" ? 0 : thread.saidTabsAt + TABS_EVERY_MS - now();
    if (wait > 0) {
      thread.tabsTimer ??= setTimeout(() => {
        thread.tabsTimer = undefined;
        if (threads.get(thread.threadId) === thread) syncTabs(thread, "now");
      }, wait);
      return;
    }
    clearTimeout(thread.tabsTimer);
    thread.tabsTimer = undefined;
    const message = tabsMessage(thread);
    const said = JSON.stringify(message);
    if (said === thread.saidTabs) return;
    thread.saidTabs = said;
    thread.saidTabsAt = now();
    tellThread(thread, message);
  };

  const makeTab = (
    thread: Thread,
    tabId: string,
    engineId: string,
    listed: OwnerTab["listed"],
    opener: OwnerTab | null,
  ): OwnerTab => {
    const tab: OwnerTab = {
      tabId,
      thread,
      openerTabId: opener?.tabId ?? null,
      engineId,
      listed,
      control: opener?.control ?? {
        controller:
          lastUsedHere.has(engineId) && options.tabState(engineId)?.hold
            ? { kind: "owner" }
            : NOBODY,
      },
      watched: false,
      mode: "normal",
      askedSize: "",
      focus: null,
      cursor: null,
      seq: 0,
      lanes: { main: emptyLane(), low: emptyLane() },
      sent: new Map(),
      lowAt: Number.NEGATIVE_INFINITY,
      saidControl: null,
    };
    thread.tabs.set(tabId, tab);
    return tab;
  };

  const syncPopups = (opener: OwnerTab) => {
    const { thread } = opener;
    const open = engine.popups(opener.engineId);
    for (const { tabId, page } of open) {
      const listed = { profileId: opener.listed.profileId, page };
      const known = thread.tabs.get(tabId);
      if (known) known.listed = listed;
      else makeTab(thread, tabId, tabId, listed, opener);
    }
    for (const tab of thread.tabs.values()) {
      if (tab.openerTabId !== opener.tabId) continue;
      if (!open.some(({ tabId }) => tabId === tab.tabId)) removeTab(tab);
    }
  };

  /** Ends everything that belongs to the page a tab had until now. */
  const endPage = (tab: OwnerTab, reason: "tab-closed" | "page-changed") => {
    discardUsedUploads((use) => use.tab === tab);
    for (const { tab: asked, message } of questions.values()) {
      if (asked === tab) closeQuestion(message.promptId, reason);
    }
    for (const [transferId, offer] of offers) {
      if (offer.tab !== tab) continue;
      offers.delete(transferId);
      for (const viewerId of new Set([...offer.offeredTo, ...offer.downloads.keys()])) {
        const viewer = viewers.get(viewerId);
        if (viewer) cancelTransfer(viewer, transferId, "tab-closed");
      }
      for (const download of offer.downloads.values()) download.stop();
      engine.finishDownload(tab.engineId, transferId);
    }
  };

  const removeTab = (tab: OwnerTab) => {
    if (!tab.thread.tabs.delete(tab.tabId)) return;
    for (const other of tab.thread.tabs.values()) {
      if (other.openerTabId === tab.tabId) removeTab(other);
    }
    endPage(tab, "tab-closed");
    for (const viewer of tab.thread.viewers.values()) {
      viewer.space.delete(tab.tabId);
      if (viewer.watching === tab.tabId) viewer.watching = null;
    }
    syncWatch(tab);
  };

  const syncOrder = (thread: Thread) => {
    // Pop-ups stand behind the page that opened them.
    const all = [...thread.tabs.values()];
    const ordered = all
      .filter((tab) => tab.openerTabId === null)
      .flatMap((tab) => [tab, ...all.filter((other) => other.openerTabId === tab.tabId)]);
    thread.tabs.clear();
    for (const tab of ordered) thread.tabs.set(tab.tabId, tab);
  };

  const refreshTabs = (tab: OwnerTab) => {
    const before = tabIds(tab.thread);
    syncPopups(rootOf(tab));
    syncOrder(tab.thread);
    syncTabs(tab.thread, tabIds(tab.thread) === before ? "soon" : "now");
    for (const each of groupOf(tab)) syncControl(each);
  };

  // -------------------------------------------------------------------------
  // Pictures

  const watchersOf = (tab: OwnerTab) =>
    [...tab.thread.viewers.values()].filter(({ watching }) => watching === tab.tabId);

  const forgetPictures = (tab: OwnerTab) => {
    tab.sent.clear();
    for (const lane of Object.values(tab.lanes)) {
      lane.inFlight = 0;
      lane.waiting = null;
    }
  };

  const sendPicture = (
    tab: OwnerTab,
    name: "main" | "low",
    picture: TabPicture,
    audience: "all" | BrowserQualityMode,
  ): boolean => {
    const seq = (tab.seq += 1);
    tab.lanes[name].inFlight += 1;
    tab.sent.set(seq, name);
    const sent = send(() =>
      encodeBinary({
        details: {
          type: "picture",
          threadId: tab.thread.threadId,
          tabId: tab.tabId,
          seq,
          view: picture.view,
          width: picture.width,
          height: picture.height,
          scale: clamp(picture.scale, 0.25, 4),
          quality: picture.quality,
          audience,
        },
        bytes: sensitive(picture.jpeg),
      }),
    );
    if (!sent && tab.sent.delete(seq)) tab.lanes[name].inFlight -= 1;
    return sent;
  };

  const offerPicture = (tab: OwnerTab, picture: TabPicture) => {
    const lane = tab.lanes.main;
    if (lane.inFlight >= LIMITS.picturesInFlight) {
      if (lane.waiting) engine.acknowledge(tab.engineId);
      lane.waiting = picture;
      return;
    }
    const watchers = watchersOf(tab);
    const wants = (mode: BrowserQualityMode) => watchers.some(({ quality }) => quality === mode);
    const both = wants("normal") && wants("low") && picture.quality === "normal";
    if (!sendPicture(tab, "main", picture, both ? "normal" : "all")) {
      engine.acknowledge(tab.engineId);
    }
    // The good picture once the page is still goes to everyone, so skipping one here is fine.
    if (!both || tab.lanes.low.inFlight >= LIMITS.picturesInFlight) return;
    if (now() - tab.lowAt < LOW_EVERY_MS) return;
    tab.lowAt = now();
    const jpeg = options.shrink(picture.jpeg);
    if (jpeg) sendPicture(tab, "low", { ...picture, jpeg, quality: "low" }, "low");
  };

  const pictureAcknowledged = (tab: OwnerTab, seq: number) => {
    const name = tab.sent.get(seq);
    if (name === undefined) return;
    tab.sent.delete(seq);
    const lane = tab.lanes[name];
    lane.inFlight -= 1;
    if (name === "low") return;
    engine.acknowledge(tab.engineId);
    const { waiting } = lane;
    lane.waiting = null;
    if (waiting) offerPicture(tab, waiting);
  };

  /** Watches a page while someone looks at it, and never longer. */
  const syncWatch = (tab: OwnerTab, fresh = false) => {
    const { engineId } = tab;
    inTurn(engineId, async () => {
      // Loaded again under another name, which has steps of its own.
      if (tab.engineId !== engineId) return;
      const watchers = watchersOf(tab);
      if (watchers.length === 0) {
        if (!tab.watched) return;
        tab.watched = false;
        tab.askedSize = "";
        tab.focus = null;
        tab.cursor = null;
        forgetPictures(tab);
        await engine.unwatch(engineId);
        return;
      }
      const mode = watchers.some(({ quality }) => quality === "normal") ? "normal" : "low";
      if (tab.watched) {
        if (mode !== tab.mode) engine.setMode(tab.engineId, mode);
        tab.mode = mode;
        if (fresh) engine.refresh(tab.engineId);
        return;
      }
      tab.watched = true;
      tab.mode = mode;
      forgetPictures(tab);
      const watching = engine.watch(engineId, {
        mode,
        onEvent: (event) => {
          if (tab.engineId === engineId) onEvent(tab, event);
        },
      });
      syncSize(tab);
      await watching;
    });
  };

  /** The page has the size of the screen of whoever controls it. */
  const syncSize = (tab: OwnerTab) => {
    if (!tab.watched) return;
    const { controller } = tab.control;
    const viewer = controller.kind === "viewer" ? viewers.get(controller.viewerId) : undefined;
    const size = viewer?.space.get(tab.tabId) ?? null;
    const asked = size ? `${size.width}x${size.height}` : "";
    if (asked === tab.askedSize) return;
    tab.askedSize = asked;
    engine.resize(tab.engineId, size);
  };

  // -------------------------------------------------------------------------
  // Control

  const holdOf = (tab: OwnerTab) => {
    const hold = options.tabState(rootOf(tab).engineId)?.hold ?? null;
    if (hold === null || hold.reason === "password") return hold;
    // The field is known before the next look at the page finds the password.
    const typing = groupOf(tab).some(
      ({ focus }) => focus?.field === "password" || focus?.field === "code",
    );
    return typing ? { ...hold, reason: "password" as const } : hold;
  };
  const takeoverOf = (tab: OwnerTab): "input" | "button" =>
    tab.control.controller.kind !== "nobody" && holdOf(tab)?.reason === "password"
      ? "button"
      : "input";

  const controlMessage = (tab: OwnerTab): Message<"control"> => {
    const { controller } = tab.control;
    const inControl = controller.kind === "viewer" ? viewers.get(controller.viewerId) : undefined;
    const hold = holdOf(tab);
    return {
      type: "control",
      tabId: tab.tabId,
      controller: inControl
        ? { kind: "viewer", viewerId: inControl.viewerId, label: inControl.label }
        : { kind: controller.kind === "owner" ? "owner" : "nobody" },
      watchers: [...tab.thread.viewers.values()]
        .filter((viewer) => viewer !== inControl)
        .slice(0, LIMITS.viewers)
        .map(({ viewerId, label }) => ({ viewerId, label })),
      takeover: takeoverOf(tab),
      agent: options.tabState(rootOf(tab).engineId)?.agent ?? "idle",
      hold: hold?.reason ?? "none",
      holdEndsInMs: hold ? Math.max(0, Math.round(hold.endsInMs)) : null,
    };
  };
  const syncControl = (tab: OwnerTab) => {
    if (!tab.thread.known) return;
    const message = controlMessage(tab);
    const holdEndsAt = message.holdEndsInMs === null ? 0 : now() + message.holdEndsInMs;
    const key = JSON.stringify({ ...message, holdEndsInMs: null });
    const said = tab.saidControl;
    if (said?.key === key && Math.abs(said.holdEndsAt - holdEndsAt) < HOLD_CHANGE_MS) return;
    tab.saidControl = { key, holdEndsAt };
    tellThread(tab.thread, message);
  };
  const soon = new Set<OwnerTab["control"]>();
  /** The hold after an input is known a moment later. */
  const syncControlSoon = (tab: OwnerTab) => {
    if (soon.has(tab.control)) return;
    soon.add(tab.control);
    setTimeout(() => {
      soon.delete(tab.control);
      if (threads.get(tab.thread.threadId) !== tab.thread) return;
      for (const each of groupOf(tab)) syncControl(each);
    }, CONTROL_SOON_MS);
  };

  const isController = (viewer: Viewer, tab: OwnerTab) => {
    const { controller } = tab.control;
    return controller.kind === "viewer" && controller.viewerId === viewer.viewerId;
  };
  const setController = (tab: OwnerTab, controller: Controller) => {
    const before = tab.control.controller;
    const same =
      before.kind === controller.kind &&
      (before.kind !== "viewer" ||
        controller.kind !== "viewer" ||
        before.viewerId === controller.viewerId);
    if (controller.kind === "viewer") lastUsedHere.delete(rootOf(tab).engineId);
    if (same) return;
    tab.control.controller = controller;
    for (const each of groupOf(tab)) {
      // Nothing the last person held down stays down.
      if (before.kind === "viewer") {
        void engine.input(each.engineId, { kind: "release" }).catch(() => undefined);
      }
      syncSize(each);
      syncControl(each);
    }
  };
  /**
   * Whether a viewer may act on a tab now. Takes control when nobody has it, or
   * by a press. Refused input is dropped.
   */
  const mayAct = (viewer: Viewer, tab: OwnerTab, press = false): FailedCode | null => {
    if (isController(viewer, tab)) return null;
    if (tab.control.controller.kind !== "nobody") {
      if (takeoverOf(tab) === "button") return "password-entry";
      if (!press) return "not-in-control";
    }
    setController(tab, { kind: "viewer", viewerId: viewer.viewerId });
    return null;
  };

  // -------------------------------------------------------------------------
  // What pages do

  const closeQuestion = (promptId: string, reason: Message<"prompt-closed">["reason"]) => {
    const question = questions.get(promptId);
    if (!question) return;
    questions.delete(promptId);
    for (const viewer of question.tab.thread.viewers.values()) {
      for (const [transferId, upload] of viewer.uploads) {
        if (upload.promptId !== promptId) continue;
        viewer.uploads.delete(transferId);
        // Files that were the answer stay until the page is done with them.
        if (!usedUploads.has(upload)) upload.discard();
      }
    }
    tellThread(question.tab.thread, { type: "prompt-closed", promptId, reason });
  };
  const discardUsedUploads = (
    which: (use: { readonly tab: OwnerTab; readonly viewerId: string }) => boolean,
  ) => {
    for (const [upload, use] of usedUploads) {
      if (!which(use)) continue;
      usedUploads.delete(upload);
      upload.discard();
    }
  };

  const PROMPT_FEATURE = {
    dialog: undefined,
    "site-login": "site-login",
    files: "uploads",
  } as const;

  const focusMessage = (tab: OwnerTab, { field, area }: FocusedField): Message<"focus"> => ({
    type: "focus",
    tabId: tab.tabId,
    field,
    area: area && {
      x: clamp(area.x, -3840, 7680),
      y: clamp(area.y, -3840, 7680),
      width: clamp(area.width, 0, 7680),
      height: clamp(area.height, 0, 7680),
    },
  });
  const cursorMessage = (tab: OwnerTab, cursor: string): Message<"cursor"> => ({
    type: "cursor",
    tabId: tab.tabId,
    cursor: cursor.slice(0, 32),
  });

  const onEvent = (tab: OwnerTab, event: SharedTabEvent) => {
    const { thread, tabId } = tab;
    switch (event.type) {
      case "picture":
        return offerPicture(tab, event.picture);
      case "page":
        if (tab.openerTabId !== null) tab.listed = { ...tab.listed, page: event.page };
        return syncTabs(thread);
      case "popup":
        return refreshTabs(tab);
      case "navigated":
        return discardUsedUploads((use) => use.tab === tab);
      case "focus":
        tab.focus = { field: event.field, area: event.area };
        tellThread(thread, focusMessage(tab, tab.focus));
        for (const each of groupOf(tab)) syncControl(each);
        return;
      case "cursor":
        tab.cursor = event.cursor;
        return tellThread(thread, cursorMessage(tab, event.cursor));
      case "prompt": {
        const { promptId, origin, endsInMs, prompt } = event;
        const message: Message<"prompt"> = {
          type: "prompt",
          promptId,
          tabId,
          origin: origin.slice(0, LIMITS.urlLength),
          endsInMs: Math.max(0, Math.round(endsInMs)),
          prompt:
            prompt.kind === "dialog"
              ? {
                  ...prompt,
                  message: prompt.message.slice(0, 8192),
                  defaultText: sensitive(prompt.defaultText.slice(0, LIMITS.textLength)),
                }
              : prompt.kind === "site-login"
                ? { ...prompt, realm: prompt.realm.slice(0, 512) }
                : {
                    ...prompt,
                    accept: prompt.accept.slice(0, 64).map((type) => type.slice(0, 255)),
                  },
        };
        questions.set(promptId, { tab, message, endsAt: now() + endsInMs });
        return tellThread(thread, message, PROMPT_FEATURE[prompt.kind]);
      }
      case "prompt-closed":
        return closeQuestion(event.promptId, event.reason);
      case "download": {
        const { transferId, name, mime, size, path } = event;
        const message: Message<"download"> = {
          type: "download",
          transferId,
          tabId,
          name: sensitive(name.slice(0, 255)),
          mime: mime.slice(0, 255),
          size,
        };
        const offeredTo = new Set(
          [...thread.viewers.values()]
            .filter(({ features }) => features.includes("downloads"))
            .map(({ viewerId }) => viewerId),
        );
        const offer: Offer = {
          tab,
          message,
          path,
          size,
          offeredTo,
          downloads: new Map(),
          taken: false,
        };
        offers.set(transferId, offer);
        tellThread(thread, message, "downloads");
        return settleOffer(transferId, offer);
      }
      case "download-failed": {
        const { controller } = tab.control;
        const viewer = controller.kind === "viewer" ? viewers.get(controller.viewerId) : undefined;
        if (viewer) refuse(viewer, event.reason);
        return;
      }
      case "closed": {
        tab.watched = false;
        tab.askedSize = "";
        forgetPictures(tab);
        if (tab.openerTabId !== null) return;
        // The app window loads the page again after a reload of its own.
        setTimeout(() => {
          if (thread.tabs.get(tabId) === tab && threads.get(thread.threadId) === thread) {
            syncWatch(tab);
          }
        }, REOPEN_AFTER_MS);
      }
    }
  };

  // -------------------------------------------------------------------------
  // Files

  /** Removes a download once nobody can still want it. */
  const settleOffer = (transferId: string, offer: Offer) => {
    if (offer.downloads.size > 0 || (!offer.taken && offer.offeredTo.size > 0)) return;
    offers.delete(transferId);
    engine.finishDownload(offer.tab.engineId, transferId);
  };

  const acceptDownload = (viewer: Viewer, transferId: string) => {
    const offer = offers.get(transferId);
    if (!offer?.offeredTo.delete(viewer.viewerId)) {
      cancelTransfer(viewer, transferId, "failed");
      return;
    }
    const { viewerId } = viewer;
    const download = startDownload({
      transferId,
      viewerId,
      path: offer.path,
      size: offer.size,
      send: (piece) => void send(() => encodeBinary(piece)),
      ended: (outcome) => {
        offer.downloads.delete(viewerId);
        if (outcome === "received") offer.taken = true;
        else cancelTransfer(viewer, transferId, "failed");
        settleOffer(transferId, offer);
      },
    });
    offer.downloads.set(viewerId, download);
  };

  const leaveDownload = (viewer: Viewer, transferId: string) => {
    const offer = offers.get(transferId);
    if (!offer) return;
    const { viewerId } = viewer;
    if (!offer.offeredTo.delete(viewerId) && !offer.downloads.has(viewerId)) return;
    offer.downloads.get(viewerId)?.stop();
    offer.downloads.delete(viewerId);
    settleOffer(transferId, offer);
  };

  const uploadStarted = (
    viewer: Viewer,
    message: Extract<BrowserViewerMessage, { type: "upload-start" }>,
  ) => {
    const { transferId, promptId, name, size } = message;
    const question = questions.get(promptId);
    if (question?.tab.thread.threadId !== viewer.threadId) {
      cancelTransfer(viewer, transferId, "prompt-closed");
      return;
    }
    const { tab } = question;
    const { prompt } = question.message;
    const problem = mayAct(viewer, tab);
    if (problem !== null || prompt.kind !== "files" || viewer.uploads.has(transferId)) {
      if (problem !== null) refuse(viewer, problem);
      cancelTransfer(viewer, transferId, "failed");
      return;
    }
    const started = [...viewer.uploads.values()].filter((other) => other.promptId === promptId);
    if (started.length >= (prompt.multiple ? LIMITS.filesPerPrompt : 1)) {
      cancelTransfer(viewer, transferId, "too-many");
      return;
    }
    const upload = startUpload({
      promptId,
      open: () =>
        engine.startUpload(tab.engineId, promptId, { name: name.reveal(), size }, started.length),
      acknowledge: (received) =>
        tell(viewer.threadId, viewer.viewerId, { type: "transfer-ack", transferId, received }),
      failed: (reason) => {
        if (viewer.uploads.get(transferId) !== upload) return;
        viewer.uploads.delete(transferId);
        cancelTransfer(viewer, transferId, reason);
      },
    });
    viewer.uploads.set(transferId, upload);
  };

  const answerQuestion = async (
    viewer: Viewer,
    { promptId, answer }: Extract<BrowserViewerMessage, { type: "prompt-answer" }>,
  ) => {
    const question = questions.get(promptId);
    // Closed a moment ago, or a question of another thread.
    if (question?.tab.thread.threadId !== viewer.threadId) return refuse(viewer, "failed");
    const { tab } = question;
    const problem = mayAct(viewer, tab);
    if (problem !== null) return refuse(viewer, problem);
    const uploads: Upload[] = [];
    let plain: PagePromptAnswer;
    switch (answer.kind) {
      case "dialog":
        plain = { ...answer, text: answer.text?.reveal() ?? null };
        break;
      case "site-login":
        plain = {
          kind: "site-login",
          user: answer.user.reveal(),
          password: answer.password.reveal(),
        };
        break;
      case "cancel":
        plain = answer;
        break;
      case "files": {
        const paths: string[] = [];
        for (const transferId of new Set(answer.transferIds)) {
          const upload = viewer.uploads.get(transferId);
          const path = upload?.promptId === promptId ? upload.path() : null;
          if (!upload || path === null) return refuse(viewer, "failed");
          paths.push(path);
          uploads.push(upload);
        }
        plain = { kind: "files", paths };
        for (const upload of uploads) usedUploads.set(upload, { tab, viewerId: viewer.viewerId });
      }
    }
    const answered = await engine.answer(tab.engineId, promptId, plain).catch(() => false);
    if (answered) return;
    // The page did not get them, so nothing else would remove them soon.
    for (const [transferId, upload] of viewer.uploads) {
      if (uploads.includes(upload)) viewer.uploads.delete(transferId);
    }
    for (const upload of uploads) {
      usedUploads.delete(upload);
      upload.discard();
    }
    if (questions.has(promptId)) refuse(viewer, "failed");
  };

  // -------------------------------------------------------------------------
  // What viewers do

  const navigate = async (
    viewer: Viewer,
    tab: OwnerTab,
    action: Extract<BrowserViewerMessage, { type: "navigate" }>["action"],
  ) => {
    const problem = mayAct(viewer, tab);
    if (problem !== null) return refuse(viewer, problem);
    const url = action.kind === "url" ? allowedAddress(action.url) : null;
    if (action.kind === "url" && url === null) return refuse(viewer, "address-not-allowed");
    await engine.takeTurn(tab.engineId);
    if (url === null) {
      if (action.kind !== "url") engine.act(tab.engineId, action);
      return;
    }
    if (tab.openerTabId !== null) return void engine.act(tab.engineId, { kind: "url", url });
    // A tab that was not in use has to be loaded by the app window first.
    const deadline = now() + PAGE_READY_MS;
    while (options.tabState(tab.engineId) === null) {
      if (now() > deadline || tab.thread.tabs.get(tab.tabId) !== tab) {
        return refuse(viewer, "failed");
      }
      await new Promise((resolve) => setTimeout(resolve, PAGE_POLL_MS));
      if (!isController(viewer, tab)) return;
    }
    await options.navigate(tab.engineId, url);
  };

  const openTab = async (
    viewer: Viewer,
    thread: Thread,
    message: Extract<BrowserViewerMessage, { type: "tab-open" }>,
  ) => {
    const { requestId, profileId } = message;
    const url = message.url === null ? null : allowedAddress(message.url);
    if (message.url !== null && url === null) {
      return refuse(viewer, "address-not-allowed", requestId);
    }
    if (thread.tabs.size >= LIMITS.tabs) return refuse(viewer, "too-many", requestId);
    if (profileId !== null && !thread.profiles.some(({ id }) => id === profileId)) {
      return refuse(viewer, "unsupported", requestId);
    }
    const tabId = await options
      .openTab({ threadId: thread.threadId, url, profileId })
      .catch(() => null);
    // The list with the new tab goes first, so the answer never names an unknown one.
    const listed =
      tabId !== null &&
      (thread.tabs.has(tabId) ||
        (await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => {
            thread.opening.delete(tabId);
            resolve(false);
          }, PAGE_READY_MS);
          thread.opening.set(tabId, () => {
            clearTimeout(timer);
            resolve(true);
          });
        })));
    if (viewers.get(viewer.viewerId) !== viewer) return;
    const tab = tabId === null ? undefined : thread.tabs.get(tabId);
    if (!listed || !tab) return refuse(viewer, "failed", requestId);
    if (tab.control.controller.kind === "nobody") {
      setController(tab, { kind: "viewer", viewerId: viewer.viewerId });
    }
    tell(viewer.threadId, viewer.viewerId, { type: "tab-opened", requestId, tabId: tab.tabId });
  };

  const closeTab = async (viewer: Viewer, tab: OwnerTab) => {
    const problem = mayAct(viewer, tab);
    if (problem !== null) return refuse(viewer, problem);
    if (tab.openerTabId !== null) return void engine.closePopup(tab.engineId);
    const closed = await options
      .closeTab({ threadId: viewer.threadId, tabId: tab.tabId })
      .catch(() => false);
    if (!closed) refuse(viewer, "failed");
  };

  const input = (viewer: Viewer, tab: OwnerTab, event: BrowserInputEvent) => {
    // Letting go is never news from someone who holds nothing.
    if (event.kind === "release" && !isController(viewer, tab)) return;
    const problem = mayAct(viewer, tab, isPress(event));
    if (problem !== null) {
      if (now() - viewer.refusedAt < REFUSE_EVERY_MS && !isPress(event)) return;
      viewer.refusedAt = now();
      refuse(viewer, problem);
      return;
    }
    void engine
      .input(tab.engineId, revealInput(event))
      .catch(() => undefined)
      .then(() => syncControlSoon(tab));
  };

  const copy = async (viewer: Viewer, tab: OwnerTab, requestId: string, cut: boolean) => {
    const problem = mayAct(viewer, tab);
    if (problem !== null) return refuse(viewer, problem, requestId);
    const text = await engine.copy(tab.engineId, cut).catch(() => null);
    if (text === null) return refuse(viewer, "failed", requestId);
    if (text.length > LIMITS.pasteLength) return refuse(viewer, "too-large", requestId);
    return tell(viewer.threadId, viewer.viewerId, {
      type: "clipboard",
      requestId,
      text: sensitive(text),
    });
  };

  const watch = (viewer: Viewer, thread: Thread, tabId: string | null) => {
    const next = tabId === null ? null : (thread.tabs.get(tabId) ?? null);
    const before = viewer.watching === null ? undefined : thread.tabs.get(viewer.watching);
    viewer.watching = next?.tabId ?? null;
    if (before && before !== next) syncWatch(before);
    if (tabId !== null && next === null) return void refuse(viewer, "unknown-tab");
    if (!next) return;
    syncWatch(next, true);
    const { threadId, viewerId } = viewer;
    if (next.focus) tell(threadId, viewerId, focusMessage(next, next.focus));
    if (next.cursor) tell(threadId, viewerId, cursorMessage(next, next.cursor));
  };

  const fromViewer = (viewer: Viewer, thread: Thread, message: BrowserViewerMessage) => {
    switch (message.type) {
      case "watch":
        return watch(viewer, thread, message.tabId);
      case "quality": {
        viewer.quality = message.mode;
        const tab = viewer.watching === null ? undefined : thread.tabs.get(viewer.watching);
        if (tab) syncWatch(tab);
        return;
      }
      case "tab-open":
        return void openTab(viewer, thread, message);
      case "prompt-answer":
        return void answerQuestion(viewer, message);
      case "upload-start":
        return uploadStarted(viewer, message);
      case "download-accept":
        return acceptDownload(viewer, message.transferId);
      case "transfer-ack":
        return offers
          .get(message.transferId)
          ?.downloads.get(viewer.viewerId)
          ?.acknowledged(message.received);
      case "transfer-cancel":
        viewer.uploads.get(message.transferId)?.discard();
        viewer.uploads.delete(message.transferId);
        return leaveDownload(viewer, message.transferId);
      default: {
        // Only tabs of the viewer's own thread are found here.
        const tab = thread.tabs.get(message.tabId);
        if (!tab) {
          const requestId = message.type === "copy" ? message.requestId : null;
          return void refuse(viewer, "unknown-tab", requestId);
        }
        return onTab(viewer, tab, message);
      }
    }
  };

  const onTab = (
    viewer: Viewer,
    tab: OwnerTab,
    message: Extract<BrowserViewerMessage, { readonly tabId: string }>,
  ) => {
    switch (message.type) {
      case "picture-request":
        if (viewer.watching === tab.tabId) syncWatch(tab, true);
        return;
      case "viewport":
        viewer.space.set(
          tab.tabId,
          message.mode === "follow" ? { width: message.width, height: message.height } : null,
        );
        return syncSize(tab);
      case "input":
        return input(viewer, tab, message.event);
      case "copy":
        return void copy(viewer, tab, message.requestId, message.cut);
      case "take-control":
        setController(tab, { kind: "viewer", viewerId: viewer.viewerId });
        return void engine
          .takeTurn(tab.engineId)
          .catch(() => undefined)
          .then(() => syncControlSoon(tab));
      case "release-control":
        if (isController(viewer, tab)) setController(tab, NOBODY);
        return;
      case "let-agent-continue":
        if (!isController(viewer, tab)) return void refuse(viewer, "not-in-control");
        return void options
          .letAgentContinue(rootOf(tab).engineId)
          .catch(() => undefined)
          .then(() => syncControlSoon(tab));
      case "navigate":
        return void navigate(viewer, tab, message.action)
          .catch(() => undefined)
          .then(() => syncControlSoon(tab));
      case "tab-close":
        return void closeTab(viewer, tab);
    }
  };

  // -------------------------------------------------------------------------
  // Viewers

  const join = (message: Extract<BrowserServerToOwner, { type: "viewer-joined" }>) => {
    const { threadId, viewerId, label, features, quality } = message;
    let thread = threads.get(threadId);
    const isNew = thread === undefined;
    if (!thread) {
      thread = {
        threadId,
        viewers: new Map(),
        tabs: new Map(),
        known: false,
        profiles: [],
        saidTabs: "",
        saidTabsAt: Number.NEGATIVE_INFINITY,
        tabsTimer: undefined,
        opening: new Map(),
      };
      threads.set(threadId, thread);
    }
    const viewer: Viewer = {
      viewerId,
      threadId,
      label,
      features,
      quality,
      watching: null,
      space: new Map(),
      uploads: new Map(),
      refusedAt: Number.NEGATIVE_INFINITY,
    };
    viewers.set(viewerId, viewer);
    thread.viewers.set(viewerId, viewer);
    if (isNew) options.onThreads([...threads.keys()]);
    if (!thread.known) return;
    tell(threadId, viewerId, tabsMessage(thread));
    for (const tab of thread.tabs.values()) {
      tab.saidControl = null;
      syncControl(tab);
    }
    for (const { tab, message: prompt, endsAt } of questions.values()) {
      const feature = PROMPT_FEATURE[prompt.prompt.kind];
      if (tab.thread !== thread || (feature && !features.includes(feature))) continue;
      const endsInMs = Math.max(0, Math.round(endsAt - now()));
      tell(threadId, viewerId, { ...prompt, endsInMs });
    }
    for (const offer of offers.values()) {
      if (offer.tab.thread !== thread || !features.includes("downloads")) continue;
      offer.offeredTo.add(viewerId);
      tell(threadId, viewerId, offer.message);
    }
  };

  const leave = (viewerId: string) => {
    const viewer = viewers.get(viewerId);
    const thread = viewer && threads.get(viewer.threadId);
    if (!viewer || !thread) return;
    viewers.delete(viewerId);
    thread.viewers.delete(viewerId);
    for (const upload of viewer.uploads.values()) upload.discard();
    viewer.uploads.clear();
    discardUsedUploads((use) => use.viewerId === viewerId);
    for (const transferId of offers.keys()) leaveDownload(viewer, transferId);
    const last = thread.viewers.size === 0;
    for (const tab of thread.tabs.values()) {
      if (isController(viewer, tab)) setController(tab, NOBODY);
      else if (!last) syncControl(tab);
      if (tab.watched) syncWatch(tab);
    }
    if (!last) return;
    threads.delete(viewer.threadId);
    clearTimeout(thread.tabsTimer);
    for (const [promptId, { tab }] of questions) {
      if (tab.thread === thread) questions.delete(promptId);
    }
    options.onThreads([...threads.keys()]);
  };

  return {
    /** A message from the server. Anything that breaks the format was refused before. */
    message: (message: BrowserServerToOwner): void => {
      switch (message.type) {
        case "ping":
          return void send(() => ownerToServer.encode({ type: "pong", n: message.n }));
        case "viewer-joined":
          return join(message);
        case "viewer-left":
          return leave(message.viewerId);
        case "picture-ack": {
          const tab = threads.get(message.threadId)?.tabs.get(message.tabId);
          if (tab) pictureAcknowledged(tab, message.seq);
          return;
        }
        case "from-viewer": {
          const viewer = viewers.get(message.viewerId);
          const thread = threads.get(message.threadId);
          if (!viewer || !thread || viewer.threadId !== message.threadId) return;
          return fromViewer(viewer, thread, message.message);
        }
        default:
          return;
      }
    },
    /** A piece of an upload. */
    piece: ({ details, bytes }: BrowserStreamBinary<BrowserFileChunkDetails>): void => {
      const viewer = details.viewerId === null ? undefined : viewers.get(details.viewerId);
      viewer?.uploads.get(details.transferId)?.piece(details, bytes.reveal());
    },
    /** The tabs the app window knows for the threads in `onThreads`. */
    report: (report: DesktopPreviewSharedReport): void => {
      for (const { threadId, tabs } of report.threads) {
        const thread = threads.get(threadId);
        if (!thread) continue;
        const before = thread.known ? tabIds(thread) : null;
        thread.known = true;
        thread.profiles = report.profiles;
        for (const { runtimeTabId, snapshot } of tabs) {
          const status = snapshot.navStatus;
          const listed: OwnerTab["listed"] = {
            profileId: snapshot.profileId ?? report.defaultProfileId,
            page: {
              url: status._tag === "Idle" ? "" : status.url,
              title: status._tag === "Idle" ? "" : status.title,
              loading: status._tag === "Loading",
              canGoBack: snapshot.canGoBack,
              canGoForward: snapshot.canGoForward,
            },
          };
          const known = thread.tabs.get(snapshot.tabId);
          if (!known) {
            makeTab(thread, snapshot.tabId, runtimeTabId, listed, null);
            continue;
          }
          known.listed = listed;
          if (known.engineId === runtimeTabId) continue;
          // The server restarted, and the page is loaded again under a new name.
          endPage(known, "page-changed");
          const { engineId } = known;
          inTurn(engineId, () => engine.unwatch(engineId));
          known.engineId = runtimeTabId;
          known.watched = false;
          known.askedSize = "";
          syncWatch(known);
        }
        for (const tab of thread.tabs.values()) {
          if (tab.openerTabId !== null) continue;
          if (tabs.some(({ snapshot }) => snapshot.tabId === tab.tabId)) syncPopups(tab);
          else removeTab(tab);
        }
        syncOrder(thread);
        syncTabs(thread, tabIds(thread) === before ? "soon" : "now");
        for (const tab of thread.tabs.values()) syncControl(tab);
        for (const [tabId, opened] of thread.opening) {
          if (!thread.tabs.has(tabId)) continue;
          thread.opening.delete(tabId);
          opened();
        }
      }
    },
    /** The page, the agent or the hold of a tab changed. */
    tabChanged: (engineId: string): void => {
      const tab = byEngineId(engineId);
      if (tab) refreshTabs(tab);
    },
    /** The person at this machine used the tab. */
    usedHere: (engineId: string): void => {
      lastUsedHere.add(engineId);
      const tab = byEngineId(engineId);
      if (!tab) return;
      setController(tab, { kind: "owner" });
      syncControlSoon(tab);
    },
    /** Where an agent or a person elsewhere points. */
    pointed: (event: {
      readonly tabId: string;
      readonly phase: "move" | "click" | "release";
      readonly by?: "person" | undefined;
      readonly x: number;
      readonly y: number;
    }): void => {
      const tab = byEngineId(event.tabId);
      if (!tab) return;
      tellThread(tab.thread, {
        type: "pointer",
        tabId: tab.tabId,
        by: event.by ?? "agent",
        x: clamp(event.x, -3840, 7680),
        y: clamp(event.y, -3840, 7680),
        pressed: event.phase === "click",
      });
    },
    /** The connection is gone, and with it everyone who was on it. */
    disconnected: (): void => {
      for (const viewerId of viewers.keys()) leave(viewerId);
    },
    threadIds: (): ReadonlyArray<string> => [...threads.keys()],
  };
};

export type BrowserOwner = ReturnType<typeof createBrowserOwner>;
