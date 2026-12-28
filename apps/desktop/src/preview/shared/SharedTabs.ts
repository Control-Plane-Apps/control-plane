// @effect-diagnostics globalTimers:off -- Listener driven. Typed text and pictures must not reach spans or causes.
import * as NodeCrypto from "node:crypto";

import { inputSignalsMatch, type PreviewInputSignal } from "../InputSignal.ts";
import {
  createPagePrompts,
  MAX_FILES,
  type OpenPrompt,
  type PagePromptAnswer,
  type PagePrompts,
  type PromptCloseReason,
} from "./PagePrompts.ts";
import {
  IN_PAGE_SELECT_EXPRESSION,
  RESTORE_SELECT_EXPRESSION,
  type FocusedField,
} from "./PageScripts.ts";
import {
  createPictureFeed,
  type PictureFeed,
  type PictureMode,
  type TabPicture,
} from "./PictureFeed.ts";
import {
  createRemoteInput,
  type RemoteInput,
  type RemoteInputEvent,
  type Send,
} from "./RemoteInput.ts";
import { MAX_TRANSFER_BYTES, safeFileName, type TransferFiles } from "./TransferFiles.ts";

export interface PageSize {
  /** CSS pixels. */
  readonly width: number;
  readonly height: number;
}

export interface SharedPageState {
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
}

export type SharedTabEvent =
  /** Answer each with `acknowledge` once it was passed on. */
  | { readonly type: "picture"; readonly picture: TabPicture }
  | { readonly type: "page"; readonly page: SharedPageState }
  | ({ readonly type: "focus" } & FocusedField)
  /** A CSS cursor name. */
  | { readonly type: "cursor"; readonly cursor: string }
  | ({ readonly type: "prompt" } & OpenPrompt)
  | {
      readonly type: "prompt-closed";
      readonly promptId: string;
      readonly reason: PromptCloseReason;
    }
  /** A finished download, waiting in a temporary file. */
  | {
      readonly type: "download";
      readonly transferId: string;
      readonly name: string;
      readonly mime: string;
      readonly size: number;
      readonly path: string;
    }
  | { readonly type: "download-failed"; readonly reason: "too-large" | "failed" }
  /** The page opened another window. Watch `tabId` to see it. */
  | { readonly type: "popup"; readonly tabId: string }
  /** Another document replaced the page. */
  | { readonly type: "navigated" }
  | { readonly type: "closed" };

/** About any tab, also ones nobody watches. */
export type SharedTabNotice =
  /** The person at this machine used the tab. */
  | { readonly type: "local-input"; readonly tabId: string }
  /** Pop-ups of the tab opened, closed or went to another page. */
  | { readonly type: "popups"; readonly tabId: string }
  /** Whether an agent waits for its turn on the tab changed. */
  | { readonly type: "agent"; readonly tabId: string };

/** What the buttons around a page do. Addresses are checked by the caller. */
export type PageAction =
  | { readonly kind: "back" | "forward" | "stop" }
  | { readonly kind: "reload"; readonly ignoreCache: boolean }
  | { readonly kind: "url"; readonly url: string };

export interface WatchOptions {
  readonly mode: PictureMode;
  readonly onEvent: (event: SharedTabEvent) => void;
}

/** A tab the app window has to keep rendering, even when nobody looks at it there. */
export interface HostedTab {
  readonly tabId: string;
  /** The size a remote person asked for. Null keeps the tab's own size. */
  readonly size: PageSize | null;
}

export interface SharedTabsOptions {
  readonly isMac: boolean;
  readonly files: TransferFiles;
  /** The page of a tab, null while it is not loaded. */
  readonly contentsOf: (tabId: string) => Electron.WebContents | null;
  /** Commands for Chromium. Rejects while developer tools are open. */
  readonly connect: (contents: Electron.WebContents) => Promise<Send>;
  /** Keeps a page painting in the background until the returned call. */
  readonly keepPainting: (contents: Electron.WebContents) => Promise<() => Promise<void>>;
  /** A remote person acts on the tab: stops the agent and holds its next actions. */
  readonly takeTurn: (tabId: string) => Promise<void>;
  readonly onPress: (
    tabId: string,
    phase: "click" | "release",
    at: { readonly x: number; readonly y: number },
  ) => Promise<void>;
  /** Content size of the window that shows a page, and pixels for each point there. */
  readonly display: (
    contents: Electron.WebContents,
  ) => (PageSize & { readonly scaleFactor: number }) | null;
  readonly onHostedChange: (tabs: ReadonlyArray<HostedTab>) => void;
}

/** After this machine's own person acted, questions of the page go to them. */
const LOCAL_TURN_MS = 10_000;
/** Chromium tells about remote input within this time, when it does not say which. */
const REMOTE_ECHO_MS = 1_000;
/** A busy page reports a press only when it gets to it. */
const REPORT_WITHIN_MS = 30_000;
const MAX_UNREPORTED = 200;
const RECONNECT_MS = 1_000;
/** A page that hangs must not keep the next connection waiting for ever. */
const CLEAN_UP_MS = 5_000;
/** The page answers a release only when it is not busy, for example with a dialog. */
const RELEASE_MS = 1_000;
const FOCUS_REPORT_MS = 120;
/**
 * The click that takes control also brings a new page size. Applied at once, the
 * page would move under the button before it is released.
 */
const RESIZE_AFTER_MS = 300;
const DOWNLOAD_KEPT_MS = 600_000;
/** A download that receives nothing for this long gives its place to another. */
const DOWNLOAD_STALLED_MS = 180_000;
/**
 * Downloads are saved without a question, so a page could fill the disk. These
 * count running downloads and kept ones of a tab together with its pop-ups.
 */
const MAX_DOWNLOADS = 5;
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
/**
 * Chromium paints a page inside the window only this far beyond the visible
 * part (30%). A larger picture would repeat parts of the page.
 */
const PAINTED_BEYOND_WINDOW = 1.25;
const SHARP_PIXELS_PER_POINT = 2;
const MAX_SHARP_PIXELS = 9_000_000;
/** A blinking caret would make every page with a focused field look busy. */
const STEADY_CARET_CSS = "*{caret-animation:manual!important}";

/** Electron names a few cursors differently from CSS. */
const cssCursor = (type: string) =>
  type === "pointer"
    ? "default"
    : type === "hand"
      ? "pointer"
      : /^[a-z-]{1,64}$/.test(type)
        ? type
        : "default";

/** Waits for `work`, but not longer than this. False when it took too long. */
const within = async (ms: number, work: Promise<unknown>): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  const inTime = await Promise.race([work.then(() => true), limit]);
  clearTimeout(timer);
  return inTime;
};

interface Live {
  readonly contents: Electron.WebContents;
  readonly send: Send;
  readonly feed: PictureFeed;
  readonly input: RemoteInput;
  readonly prompts: PagePrompts;
  readonly frameSessions: Map<string, string>;
  readonly dispose: () => Promise<void>;
}

interface Tab {
  readonly tabId: string;
  /** Set for pop-ups, which live in a window of their own. */
  readonly popup: { readonly openerTabId: string; readonly window: Electron.BrowserWindow } | null;
  watch: WatchOptions | null;
  size: PageSize | null;
  resizeTimer: ReturnType<typeof setTimeout> | undefined;
  live: Live | null;
  /** Rises whenever the current page or its watcher changes. */
  generation: number;
  retry: ReturnType<typeof setTimeout> | undefined;
  /** Settles when earlier connections of the page have started and cleaned up. */
  busy: Promise<unknown>;
  /** Gives questions back to this machine, when the page still has to answer a release. */
  handBack: (() => void) | undefined;
  localInputAt: number;
  localTimer: ReturnType<typeof setTimeout> | undefined;
  remoteInputAt: number;
  /** Remote presses the page has not reported yet. */
  unreported: Array<{ readonly signal: PreviewInputSignal; readonly until: number }>;
  seq: number;
  /** The last `view` of an earlier run of the pictures, so it never goes back. */
  view: number;
  /** Running and kept downloads, by transfer. Those of pop-ups are with the page that opened them. */
  readonly downloads: Map<string, Download>;
}

interface Download {
  readonly tabId: string;
  readonly path: string;
  readonly item: Electron.DownloadItem;
  bytes: number;
  /** Ends a running one that receives nothing. */
  stalled: ReturnType<typeof setTimeout> | undefined;
  /** Set once it finished. */
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Lets people elsewhere see and use tabs of this app. Plain local interface:
 * who may watch, who is in control and how pictures travel is decided by the
 * caller. While a tab is not watched, none of this touches it.
 */
export const createSharedTabs = (options: SharedTabsOptions) => {
  const tabs = new Map<string, Tab>();
  const focusReporters = new WeakMap<Live, () => void>();
  const downloadSessions = new WeakSet<Electron.Session>();
  const noticeListeners = new Set<(notice: SharedTabNotice) => void>();
  const notify = (notice: SharedTabNotice) => {
    for (const listener of noticeListeners) listener(notice);
  };

  const tabFor = (tabId: string, popup: Tab["popup"] = null): Tab => {
    let tab = tabs.get(tabId);
    if (!tab) {
      tab = {
        tabId,
        popup,
        watch: null,
        size: null,
        resizeTimer: undefined,
        live: null,
        generation: 0,
        retry: undefined,
        busy: Promise.resolve(),
        handBack: undefined,
        localInputAt: Number.NEGATIVE_INFINITY,
        localTimer: undefined,
        remoteInputAt: Number.NEGATIVE_INFINITY,
        unreported: [],
        seq: 0,
        view: 0,
        downloads: new Map(),
      };
      tabs.set(tabId, tab);
    }
    return tab;
  };

  const popupsOf = (tabId: string) =>
    [...tabs.values()].filter((tab) => tab.popup?.openerTabId === tabId);
  const tabOf = (contents: Electron.WebContents) =>
    [...tabs.values()].find((tab) => contentsOf(tab)?.id === contents.id);

  const contentsOf = (tab: Tab): Electron.WebContents | null => {
    const contents = tab.popup
      ? tab.popup.window.isDestroyed()
        ? null
        : tab.popup.window.webContents
      : options.contentsOf(tab.tabId);
    return contents && !contents.isDestroyed() ? contents : null;
  };

  const emit = (tab: Tab, event: SharedTabEvent) => tab.watch?.onEvent(event);

  /** The tab a person sees as one: a pop-up belongs to the page that opened it. */
  const root = (tab: Tab) => (tab.popup ? (tabs.get(tab.popup.openerTabId) ?? tab) : tab);

  const usedHere = (tab: Tab) => performance.now() - root(tab).localInputAt < LOCAL_TURN_MS;
  const usedRemotely = (tab: Tab): boolean => {
    const watched = tab.watch !== null || root(tab).watch !== null;
    return watched && !usedHere(tab);
  };

  const hosted = (): ReadonlyArray<HostedTab> =>
    [...tabs.values()]
      .filter((tab) => tab.watch !== null && tab.popup === null)
      .map(({ tabId, size }) => ({ tabId, size }));
  const publishHosted = () => options.onHostedChange(hosted());

  const syncFileChooser = (tab: Tab) => {
    const live = tab.live;
    if (!live) return;
    const enabled = usedRemotely(tab);
    for (const sessionId of [undefined, ...live.frameSessions.values()]) {
      void live
        .send("Page.setInterceptFileChooserDialog", { enabled }, sessionId)
        .catch(() => undefined);
    }
  };

  const runInFrames = (contents: Electron.WebContents, expression: string) => {
    try {
      for (const frame of contents.mainFrame.framesInSubtree) {
        void frame.executeJavaScript(expression).catch(() => undefined);
      }
    } catch {
      // The page is being replaced.
    }
  };

  const pageState = (contents: Electron.WebContents): SharedPageState => ({
    url: contents.getURL(),
    title: contents.getTitle(),
    loading: contents.isLoading(),
    canGoBack: contents.navigationHistory.canGoBack(),
    canGoForward: contents.navigationHistory.canGoForward(),
  });

  const sharpScale = (contents: Electron.WebContents, view: PageSize) => {
    const display = options.display(contents);
    if (!display) return 1;
    const inWindow =
      contents.getType() === "webview"
        ? Math.min(
            (display.width * PAINTED_BEYOND_WINDOW) / view.width,
            (display.height * PAINTED_BEYOND_WINDOW) / view.height,
          )
        : Number.POSITIVE_INFINITY;
    const wanted = SHARP_PIXELS_PER_POINT / display.scaleFactor;
    const affordable =
      Math.sqrt(MAX_SHARP_PIXELS / (view.width * view.height)) / display.scaleFactor;
    return Math.min(Math.max(1, Math.min(wanted, inWindow)), affordable);
  };

  // A call, so that a check before an await is not taken as still true after it.
  const liveOf = (tab: Tab): Live | null => tab.live;

  const connect = async (tab: Tab) => {
    const contents = contentsOf(tab);
    const watch = tab.watch;
    if (!contents || !watch || tab.live) return;
    const generation = ++tab.generation;
    const stale = () => tab.generation !== generation || tab.watch === null;
    // The clean-up of an earlier connection would switch off what this one switches on.
    await settled(tab);
    if (stale()) return;
    const cleanups: Array<() => unknown> = [];
    const dispose = async () => {
      for (const cleanup of cleanups.splice(0).toReversed()) {
        try {
          await cleanup();
        } catch {
          // The page may already be gone.
        }
      }
    };
    const listen = (event: string, listener: (...args: Array<never>) => void) => {
      contents.on(event as "dom-ready", listener as () => void);
      cleanups.push(() => {
        if (!contents.isDestroyed()) contents.off(event as "dom-ready", listener as () => void);
      });
    };
    const open = async () => {
      const send = await options.connect(contents);
      if (stale()) return;
      cleanups.push(await options.keepPainting(contents));
      const frameSessions = new Map<string, string>();
      const feed = createPictureFeed({
        send,
        deliver: (picture) => emit(tab, { type: "picture", picture }),
        nextSeq: () => (tab.seq += 1),
        firstView: tab.view + 1,
        zoom: () => (contents.isDestroyed() ? 1 : contents.getZoomFactor()),
        sharpScale: (view) => sharpScale(contents, view),
        onResize: () => reportFocus(),
      });
      const input = createRemoteInput({
        send,
        contents,
        isMac: options.isMac,
        view: () => feed.view,
        beforeAct: async () => {
          root(tab).remoteInputAt = performance.now();
          root(tab).localInputAt = Number.NEGATIVE_INFINITY;
          await options.takeTurn(root(tab).tabId);
        },
        onSend: (signal) => {
          // Only the pages of tabs report, not their pop-ups.
          if (tab.popup) return;
          tab.unreported.push({ signal, until: performance.now() + REPORT_WITHIN_MS });
          if (tab.unreported.length > MAX_UNREPORTED) tab.unreported.shift();
        },
        onPress: (phase, at) => options.onPress(tab.tabId, phase, at),
        frameSession: (frameId) => frameSessions.get(frameId),
      });
      const prompts = createPagePrompts({
        contents,
        send,
        answeredRemotely: () => usedRemotely(tab),
        usedHere: () => usedHere(tab),
        onOpen: (prompt) => emit(tab, { type: "prompt", ...prompt }),
        onClose: (promptId, reason) => emit(tab, { type: "prompt-closed", promptId, reason }),
      });
      let focusTimer: ReturnType<typeof setTimeout> | undefined;
      let lastFocus = "";
      const reportFocus = () => {
        clearTimeout(focusTimer);
        focusTimer = setTimeout(async () => {
          const field = await input.focusedField();
          const next = JSON.stringify(field);
          if (!field || next === lastFocus || tab.live !== live) return;
          lastFocus = next;
          emit(tab, { type: "focus", ...field });
        }, FOCUS_REPORT_MS);
      };
      cleanups.push(() => clearTimeout(focusTimer));
      const live: Live = { contents, send, feed, input, prompts, frameSessions, dispose };
      focusReporters.set(live, reportFocus);

      let caretKey: string | undefined;
      const preparePage = () => {
        void contents
          .insertCSS(STEADY_CARET_CSS, { cssOrigin: "user" })
          .then((key) => (caretKey = key))
          .catch(() => undefined);
        runInFrames(contents, IN_PAGE_SELECT_EXPRESSION);
      };
      const reportPage = () => {
        if (!contents.isDestroyed()) emit(tab, { type: "page", page: pageState(contents) });
      };
      listen("dom-ready", preparePage);
      listen("did-frame-finish-load", () => runInFrames(contents, IN_PAGE_SELECT_EXPRESSION));
      listen("did-navigate", () => {
        input.pageChanged();
        feed.pageChanged();
        prompts.pageChanged();
        reportFocus();
        reportPage();
        emit(tab, { type: "navigated" });
      });
      for (const event of [
        "did-navigate-in-page",
        "page-title-updated",
        "did-start-loading",
        "did-stop-loading",
      ]) {
        listen(event, reportPage);
      }
      let cursor = "";
      listen("cursor-changed", ((_event: unknown, type: string) => {
        const next = cssCursor(type);
        if (next === cursor) return;
        cursor = next;
        emit(tab, { type: "cursor", cursor });
      }) as never);

      tab.handBack?.();
      prompts.start();
      cleanups.push(async () => {
        tab.view = feed.view;
        prompts.leave("page-changed");
        const handBack = () => {
          if (tab.handBack === handBack) tab.handBack = undefined;
          prompts.stop("page-changed");
        };
        tab.handBack = handBack;
        const released = input.release();
        if (await within(RELEASE_MS, released)) handBack();
        // A late answer must not touch what the next person does.
        else void Promise.all([released, input.abandon()]).then(handBack);
        await feed.stop();
        if (contents.isDestroyed()) return;
        runInFrames(contents, RESTORE_SELECT_EXPRESSION);
        if (caretKey) await contents.removeInsertedCSS(caretKey).catch(() => undefined);
        await Promise.allSettled([
          send("Page.setInterceptFileChooserDialog", { enabled: false }),
          send("Target.setAutoAttach", {
            autoAttach: false,
            waitForDebuggerOnStart: false,
            flatten: true,
          }),
          send("Emulation.setFocusEmulationEnabled", { enabled: false }),
          send("Page.disable"),
        ]);
      });
      tab.live = live;
      watchDownloads(contents.session);
      await send("Page.enable");
      // Gives frames of other sites a session, for typing and file fields there.
      await send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
      if (stale()) return;
      syncFileChooser(tab);
      preparePage();
      reportPage();
      reportFocus();
      await feed.start(watch.mode);
    };
    const attempt = async () => {
      const failed = await open().then(
        () => false,
        () => true,
      );
      if (!failed && !stale()) return true;
      if (liveOf(tab)?.dispose === dispose) tab.live = null;
      await dispose();
      return false;
    };
    if (!(await keepBusy(tab, attempt())) && !stale()) retryLater(tab);
  };

  const keepBusy = <T>(tab: Tab, work: Promise<T>): Promise<T> => {
    tab.busy = Promise.allSettled([tab.busy, work]);
    return work;
  };
  const settled = (tab: Tab) => within(CLEAN_UP_MS, tab.busy);

  const retryLater = (tab: Tab) => {
    clearTimeout(tab.retry);
    tab.retry = setTimeout(() => void connect(tab), RECONNECT_MS);
  };

  const disconnect = async (tab: Tab) => {
    tab.generation += 1;
    clearTimeout(tab.retry);
    const live = tab.live;
    tab.live = null;
    if (live) await keepBusy(tab, live.dispose());
  };

  /** `owner` is the tab that counts the download, see `root`. */
  const forgetDownload = (owner: Tab, transferId: string) => {
    const download = owner.downloads.get(transferId);
    if (!download) return;
    clearTimeout(download.stalled);
    clearTimeout(download.timer);
    owner.downloads.delete(transferId);
    void options.files.remove(download.path).catch(() => undefined);
  };

  const takeDownload = (tab: Tab, item: Electron.DownloadItem) => {
    const owner = root(tab);
    const transferId = NodeCrypto.randomUUID();
    const name = safeFileName(item.getFilename());
    const path = options.files.reserve(owner.tabId, name);
    const download: Download = {
      tabId: tab.tabId,
      path,
      item,
      bytes: 0,
      stalled: undefined,
      timer: undefined,
    };
    owner.downloads.set(transferId, download);
    let refused: "too-large" | "failed" | undefined;
    const checkSize = () => {
      if (refused) return;
      download.bytes = Math.max(item.getTotalBytes(), item.getReceivedBytes());
      const together = [...owner.downloads.values()].reduce((sum, { bytes }) => sum + bytes, 0);
      if (download.bytes > MAX_TRANSFER_BYTES) refused = "too-large";
      else if (together > MAX_DOWNLOAD_BYTES) refused = "failed";
      else return;
      item.cancel();
    };
    let received = 0;
    const expectMore = () => {
      clearTimeout(download.stalled);
      download.stalled = setTimeout(() => item.cancel(), DOWNLOAD_STALLED_MS);
    };
    item.on("updated", () => {
      checkSize();
      if (item.getReceivedBytes() === received) return;
      received = item.getReceivedBytes();
      expectMore();
    });
    item.once("done", (_event, state) => {
      clearTimeout(download.stalled);
      checkSize();
      if (state !== "completed" || refused || !tabs.has(tab.tabId)) {
        forgetDownload(owner, transferId);
        emit(tab, { type: "download-failed", reason: refused ?? "failed" });
        return;
      }
      download.timer = setTimeout(() => forgetDownload(owner, transferId), DOWNLOAD_KEPT_MS);
      emit(tab, {
        type: "download",
        transferId,
        name,
        mime: item.getMimeType().slice(0, 255),
        size: item.getReceivedBytes(),
        path,
      });
    });
    try {
      item.setSavePath(path);
    } catch (error) {
      forgetDownload(owner, transferId);
      throw error;
    }
    expectMore();
    checkSize();
  };

  const watchDownloads = (session: Electron.Session) => {
    if (downloadSessions.has(session)) return;
    downloadSessions.add(session);
    session.on("will-download", (event, item, contents) => {
      const tab = contents ? tabOf(contents) : undefined;
      if (!tab || !usedRemotely(tab)) return;
      const refuse = () => {
        // Without a place to save it, Electron would ask with a dialog here.
        event.preventDefault();
        emit(tab, { type: "download-failed", reason: "failed" });
      };
      if (root(tab).downloads.size >= MAX_DOWNLOADS) return refuse();
      try {
        takeDownload(tab, item);
      } catch {
        // A full disk, for example. Nothing would catch it outside this event.
        refuse();
      }
    });
  };

  const applySize = (tab: Tab, size: PageSize | null) => {
    const contents = contentsOf(tab);
    const display = contents && options.display(contents);
    const zoom = contents?.getZoomFactor() ?? 1;
    const fit = (wanted: number, available: number | undefined) =>
      Math.max(
        200,
        Math.round(
          available === undefined || tab.popup
            ? wanted
            : Math.min(wanted, (available * PAINTED_BEYOND_WINDOW) / zoom),
        ),
      );
    const next = size && {
      width: fit(size.width, display?.width),
      height: fit(size.height, display?.height),
    };
    if (next?.width === tab.size?.width && next?.height === tab.size?.height) return;
    tab.size = next;
    if (!tab.popup) publishHosted();
    else if (next && !tab.popup.window.isDestroyed()) {
      tab.popup.window.setContentSize(
        Math.round(next.width * zoom),
        Math.round(next.height * zoom),
      );
    }
  };

  const close = async (tab: Tab) => {
    if (!tabs.delete(tab.tabId)) return;
    clearTimeout(tab.localTimer);
    clearTimeout(tab.resizeTimer);
    const { watch } = tab;
    tab.watch = null;
    const pending = disconnect(tab);
    const owner = root(tab);
    for (const [transferId, download] of owner.downloads) {
      if (owner !== tab && download.tabId !== tab.tabId) continue;
      // Nobody can take it any more. A running one is forgotten when it says it stopped.
      if (download.timer === undefined) download.item.cancel();
      else forgetDownload(owner, transferId);
    }
    watch?.onEvent({ type: "closed" });
    await pending;
  };

  return {
    /** Removes temporary files an earlier run of the app left behind. */
    removeLeftovers: () => options.files.clean(),
    /** Removes every temporary file, when the app quits. */
    removeFiles: () => options.files.removeAll(),
    /** Hears about every tab until the returned call. */
    subscribe: (listener: (notice: SharedTabNotice) => void) => {
      noticeListeners.add(listener);
      return () => void noticeListeners.delete(listener);
    },
    /** Windows the page of a tab opened, seen or not. */
    popups: (tabId: string) =>
      popupsOf(tabId).flatMap((tab) => {
        const contents = contentsOf(tab);
        return contents ? [{ tabId: tab.tabId, page: pageState(contents) }] : [];
      }),
    /** A person elsewhere takes over: stops the agent and holds its next actions. */
    takeTurn: async (tabId: string) => {
      const tab = tabFor(tabId);
      root(tab).remoteInputAt = performance.now();
      root(tab).localInputAt = Number.NEGATIVE_INFINITY;
      await options.takeTurn(root(tab).tabId);
    },
    /** False when the tab has no page now. A page that fails to load says so itself. */
    act: (tabId: string, action: PageAction): boolean => {
      const tab = tabs.get(tabId);
      const contents = tab ? contentsOf(tab) : options.contentsOf(tabId);
      if (!contents || contents.isDestroyed()) return false;
      switch (action.kind) {
        case "back":
          if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
          return true;
        case "forward":
          if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
          return true;
        case "reload":
          if (action.ignoreCache) contents.reloadIgnoringCache();
          else contents.reload();
          return true;
        case "stop":
          contents.stop();
          return true;
        case "url":
          void contents.loadURL(action.url).catch(() => undefined);
          return true;
      }
    },
    /** Whether questions, downloads and pop-ups of the tab go to people elsewhere. */
    usedRemotely: (tabId: string) => {
      const tab = tabs.get(tabId);
      return tab !== undefined && usedRemotely(tab);
    },
    watched: (tabId: string) => tabs.get(tabId)?.watch != null,
    hosted,

    /**
     * Starts pictures and events of a tab. One caller for each tab: a second
     * call replaces the first. The tab does not have to be loaded yet.
     */
    watch: async (tabId: string, watch: WatchOptions) => {
      const tab = tabFor(tabId);
      const known = tab.watch !== null;
      if (known) await disconnect(tab);
      tab.watch = watch;
      if (!known) publishHosted();
      for (const popup of popupsOf(tabId)) watch.onEvent({ type: "popup", tabId: popup.tabId });
      await connect(tab);
    },
    unwatch: async (tabId: string) => {
      const tab = tabs.get(tabId);
      if (!tab?.watch) return;
      tab.watch = null;
      clearTimeout(tab.resizeTimer);
      tab.size = null;
      publishHosted();
      await disconnect(tab);
    },
    acknowledge: (tabId: string) => tabs.get(tabId)?.live?.feed.acknowledged(),
    setMode: (tabId: string, mode: PictureMode) => {
      const tab = tabs.get(tabId);
      if (!tab?.watch) return;
      tab.watch = { ...tab.watch, mode };
      tab.live?.feed.setMode(mode);
    },
    refresh: (tabId: string) => tabs.get(tabId)?.live?.feed.refresh(),
    view: (tabId: string) => tabs.get(tabId)?.live?.feed.view ?? null,

    /**
     * Sizes the page for the person in control. Null goes back to its own size.
     * Applied after a short pause, and never while a mouse button is down.
     */
    resize: (tabId: string, size: PageSize | null) => {
      const tab = tabs.get(tabId);
      if (!tab?.watch) return;
      const apply = () => {
        if (tab.live?.input.pressing()) {
          tab.resizeTimer = setTimeout(apply, RESIZE_AFTER_MS);
          return;
        }
        applySize(tab, size);
      };
      clearTimeout(tab.resizeTimer);
      tab.resizeTimer = setTimeout(apply, RESIZE_AFTER_MS);
    },

    /** Resolves once the page has the event. Dropped when the tab is not live. */
    input: async (tabId: string, event: RemoteInputEvent) => {
      const live = tabs.get(tabId)?.live;
      if (!live) return;
      live.feed.expectChange();
      await live.input.handle(event);
      if (event.kind !== "pointer" || event.phase !== "move") focusReporters.get(live)?.();
    },
    copy: async (tabId: string, cut: boolean) =>
      (await tabs.get(tabId)?.live?.input.copy(cut)) ?? null,

    openPrompts: (tabId: string) => tabs.get(tabId)?.live?.prompts.list() ?? [],
    /** False when the question is closed or the answer does not fit it. */
    answer: async (tabId: string, promptId: string, answer: PagePromptAnswer) =>
      (await tabs.get(tabId)?.live?.prompts.answer(promptId, answer)) ?? false,
    /** A temporary file for a file question. Null when it cannot take one. */
    startUpload: async (
      tabId: string,
      promptId: string,
      file: { readonly name: string; readonly size: number },
      alreadyStarted: number,
    ) => {
      const tab = tabs.get(tabId);
      const prompt = tab?.live?.prompts.prompt(promptId);
      if (!tab || prompt?.kind !== "files") return null;
      if (file.size > MAX_TRANSFER_BYTES) return null;
      if (alreadyStarted >= (prompt.multiple ? MAX_FILES : 1)) return null;
      const path = options.files.reserve(root(tab).tabId, file.name);
      return options.files.openUpload(path, file.size);
    },
    /** The file was passed on or declined. */
    finishDownload: (tabId: string, transferId: string) => {
      const tab = tabs.get(tabId);
      if (tab) forgetDownload(root(tab), transferId);
    },

    // The rest is called by the preview manager.

    /**
     * Input of a page arrived. True when it came from a remote person. `signal` is
     * what the page reported itself: anything not sent from here is local at once.
     */
    noteInput: (tabId: string, signal?: PreviewInputSignal): boolean => {
      const tab = tabs.get(tabId);
      if (!tab) {
        notify({ type: "local-input", tabId });
        return false;
      }
      if (signal) {
        tab.unreported = tab.unreported.filter(({ until }) => until > performance.now());
        const sent = tab.unreported.findIndex((each) => inputSignalsMatch(each.signal, signal));
        // In order, so what was sent before it is not reported any more.
        if (sent >= 0) return tab.unreported.splice(0, sent + 1).length > 0;
      } else if (performance.now() - tab.remoteInputAt < REMOTE_ECHO_MS) return true;
      tab.localInputAt = performance.now();
      notify({ type: "local-input", tabId });
      clearTimeout(tab.localTimer);
      const sync = () => {
        for (const each of [tab, ...popupsOf(tabId)]) syncFileChooser(each);
      };
      tab.localTimer = setTimeout(sync, LOCAL_TURN_MS);
      sync();
      for (const { popup } of popupsOf(tabId)) {
        if (popup && !popup.window.isDestroyed() && !popup.window.isVisible()) popup.window.show();
      }
      return false;
    },
    /** The tab has another page process, or its debugger connection was lost. */
    pageAttached: async (tabId: string) => {
      const tab = tabs.get(tabId);
      if (!tab?.watch) return;
      if (tab.live && tab.live.contents.id === contentsOf(tab)?.id) return;
      await disconnect(tab);
      await connect(tab);
    },
    connectionLost: async (contentsId: number) => {
      for (const tab of tabs.values()) {
        if (tab.live?.contents.id !== contentsId) continue;
        await disconnect(tab);
        if (tab.watch) retryLater(tab);
      }
    },
    /** True when the message was meant for this engine and needs no other handling. */
    message: (
      contentsId: number,
      method: string,
      params: Record<string, unknown>,
      sessionId: string | undefined,
    ): boolean => {
      const tab = [...tabs.values()].find((each) => each.live?.contents.id === contentsId);
      const live = tab?.live;
      if (!tab || !live) return false;
      switch (method) {
        case "Page.screencastFrame":
          live.feed.frame(params);
          return true;
        case "Page.fileChooserOpened":
          void live.prompts.fileChooserOpened(params, sessionId);
          return true;
        case "Input.dragIntercepted":
          live.input.dragIntercepted(params["data"]);
          return true;
        case "Target.attachedToTarget": {
          const info = params["targetInfo"] as { targetId?: string; type?: string } | undefined;
          const attached = params["sessionId"];
          if (info?.type !== "iframe" || !info.targetId || typeof attached !== "string")
            return true;
          live.frameSessions.set(info.targetId, attached);
          void Promise.allSettled([
            live.send("Page.enable", {}, attached),
            live.send(
              "Page.setInterceptFileChooserDialog",
              { enabled: usedRemotely(tab) },
              attached,
            ),
            // Frames inside this frame.
            live.send(
              "Target.setAutoAttach",
              { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
              attached,
            ),
          ]);
          return true;
        }
        case "Target.detachedFromTarget":
          for (const [frameId, attached] of live.frameSessions) {
            if (attached === params["sessionId"]) live.frameSessions.delete(frameId);
          }
          return true;
        default:
          return sessionId !== undefined;
      }
    },
    popupOpened: (openerTabId: string, window: Electron.BrowserWindow) => {
      const opener = tabFor(openerTabId);
      const tabId = `popup-${NodeCrypto.randomUUID()}`;
      const popup = tabFor(tabId, { openerTabId, window });
      const changed = () => notify({ type: "popups", tabId: openerTabId });
      for (const event of [
        "did-navigate",
        "did-navigate-in-page",
        "page-title-updated",
        "did-start-loading",
        "did-stop-loading",
      ]) {
        window.webContents.on(event as "did-navigate", changed);
      }
      window.once("closed", () => {
        void close(popup);
        changed();
      });
      emit(opener, { type: "popup", tabId });
      changed();
    },
    agentTurnChanged: (tabId: string) => notify({ type: "agent", tabId }),
    popupContents: (tabId: string) =>
      popupsOf(tabId).flatMap((tab) => {
        const contents = contentsOf(tab);
        return contents ? [contents] : [];
      }),
    closePopup: (tabId: string) => {
      const popup = tabs.get(tabId)?.popup;
      if (popup && !popup.window.isDestroyed()) popup.window.close();
    },
    /** The tab is gone, with its temporary files and the windows nobody saw. */
    tabClosed: async (tabId: string) => {
      const tab = tabs.get(tabId);
      if (tab) {
        for (const { popup } of popupsOf(tabId)) {
          if (popup && !popup.window.isDestroyed() && !popup.window.isVisible()) {
            popup.window.destroy();
          }
        }
        const watched = tab.watch !== null;
        await close(tab);
        if (watched) publishHosted();
      }
      await options.files.removeTab(tabId).catch(() => undefined);
    },
  };
};

export type SharedTabs = ReturnType<typeof createSharedTabs>;
