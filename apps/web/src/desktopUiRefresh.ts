import type { ThreadId } from "@cp/contracts";
export const uncertainSubmissions = new Map<string, ThreadId>();
type UiTarget = string | { recover: string };
declare global {
  interface Window {
    desktopUiUpdates?: {
      onEvidenceProbe?(ready: () => boolean): () => void;
      onStaged?(check: () => void): () => void;
      check(): Promise<UiTarget | null>;
      activate(revision: UiTarget): Promise<boolean>;
      waitingForAuth?(waiting: boolean): void;
      rendered(): void;
      connected(): void;
    };
  }
}

const checkpointKey = "control-plane:ui-refresh:v1";
interface ThreadCheckpoint {
  key: string;
  turnId: string | null;
  stream: { id: string; length: number } | null;
}

interface ThreadDetail {
  readonly latestTurn: { readonly turnId: string } | null;
  readonly messages: readonly {
    readonly id: string;
    readonly text: string;
    readonly streaming: boolean;
    readonly turnId: string | null;
  }[];
}
let pending = 0;
let activating = false;
export function createSendGuard() {
  let sending = false;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get current() {
      return sending || activating;
    },
    set current(value: boolean) {
      if (value === sending) return;
      pending += value ? 1 : -1;
      sending = value;
      for (const listener of listeners) listener();
    },
  };
}

/**
 * Whether a chat cannot send yet. Enter and the send button both ask this. The
 * guard outlives the view, whose own busy state is gone after a switch.
 */
export function isSendBlocked(isSendBusy: boolean, guard: { readonly current: boolean }) {
  return isSendBusy || guard.current;
}

export function refreshIdle(recovering = false) {
  return (
    (recovering || desktopUiReceipts.ready()) &&
    !activating &&
    pending === 0 &&
    uncertainSubmissions.size === 0
  );
}

function route(url: URL) {
  const copy = new URL(url);
  copy.searchParams.delete("__uiTicket");
  return copy.href;
}

// Claim once per navigation. A fallback gets a new ticket and needs the same
// draft and scroll snapshot if the candidate died before its server welcome.
export function takeCheckpoint(storage: Storage, url: URL) {
  const raw = storage.getItem(checkpointKey);
  if (!raw) return null;
  const data = JSON.parse(raw) as {
    route: string;
    ticket: string | null;
    drafts: string | null;
    positions: string;
    thread?: ThreadCheckpoint | null;
  };
  const ticket = url.searchParams.get("__uiTicket");
  if (!ticket || ticket === data.ticket || data.route !== route(url)) return null;
  const metadata = { route: data.route, positions: data.positions, thread: data.thread, ticket };
  let claimed = JSON.stringify({ ...metadata, drafts: data.drafts });
  storage.setItem(checkpointKey, claimed);
  return {
    thread: data.thread,
    drafts: data.drafts,
    positions: data.positions,
    // Keep this window's snapshot current until welcome. An older document
    // must never overwrite a fallback that has already claimed the ticket.
    persistedDrafts(drafts: string | null) {
      if (!claimed || storage.getItem(checkpointKey) !== claimed) return;
      let next = JSON.stringify({ ...metadata, drafts });
      try {
        storage.setItem(checkpointKey, next);
      } catch {
        // Local persistence already succeeded. If the larger snapshot exceeds
        // session quota, defer to it instead of reviving the old draft.
        next = JSON.stringify({ ...metadata, drafts: null });
        storage.setItem(checkpointKey, next);
      }
      claimed = next;
    },
    complete() {
      if (storage.getItem(checkpointKey) === claimed) storage.removeItem(checkpointKey);
      claimed = "";
    },
  };
}

function restore() {
  try {
    return window.desktopUiUpdates
      ? takeCheckpoint(window.sessionStorage, new URL(window.location.href))
      : null;
  } catch {
    return null;
  }
}

export const restoredUi = restore();

export function createUiReceipts(
  checkpoint: { complete(): void; thread?: ThreadCheckpoint | null | undefined } | null,
) {
  let rendered = false;
  let connected = false;
  let authRequests = 0;
  let welcomed = false;
  let selected: { key: string; detail: ThreadDetail | null } | null = null;
  const expected = checkpoint?.thread;
  function acknowledge() {
    const bridge = window.desktopUiUpdates;
    if (!bridge || connected || !welcomed) return;
    if (expected) {
      if (selected?.key !== expected.key || !selected.detail) return;
      const { latestTurn, messages } = selected.detail;
      if (
        expected.turnId &&
        latestTurn?.turnId !== expected.turnId &&
        !messages.some((message) => message.turnId === expected.turnId)
      )
        return;
      const stream = expected.stream;
      if (
        stream &&
        !messages.some(
          (message) =>
            message.id === stream.id &&
            message.turnId === expected.turnId &&
            (!message.streaming || message.text.length >= stream.length),
        )
      )
        return;
    }
    bridge.connected();
    connected = true;
    completeIfReady();
  }
  function completeIfReady() {
    if (!rendered || !connected) return;
    try {
      checkpoint?.complete();
    } catch {
      // Storage can become unavailable after startup.
    }
  }
  return {
    async loadAuth<T>(resolveAuth: () => Promise<T>) {
      const bridge = window.desktopUiUpdates;
      if (!bridge || rendered) return resolveAuth();
      if (++authRequests === 1) bridge.waitingForAuth?.(true);
      try {
        return await resolveAuth();
      } finally {
        if (--authRequests === 0) bridge.waitingForAuth?.(false);
      }
    },
    rendered() {
      const bridge = window.desktopUiUpdates;
      if (!bridge || rendered) return;
      bridge.rendered();
      rendered = true;
      completeIfReady();
    },
    authenticatedWelcome(welcome: string | undefined, configured: string | undefined) {
      welcomed = !!welcome && welcome === configured;
      acknowledge();
    },
    observeThread(key: string, detail: ThreadDetail | null) {
      const view = { key, detail };
      selected = view;
      acknowledge();
      return () => {
        if (selected === view) selected = null;
      };
    },
    evidenceReady() {
      return rendered && connected && welcomed && (!selected || !!selected.detail);
    },
    ready() {
      return !selected || !!selected.detail;
    },
    capture(): ThreadCheckpoint | null {
      if (!selected?.detail) return null;
      const turnId = selected.detail.latestTurn?.turnId ?? null;
      const stream = turnId
        ? selected.detail.messages.findLast(
            (message) => message.turnId === turnId && message.streaming,
          )
        : null;
      return {
        key: selected.key,
        turnId,
        stream: stream ? { id: stream.id, length: stream.text.length } : null,
      };
    },
  };
}

export const desktopUiReceipts = createUiReceipts(restoredUi);

// A newly mounted thread follows the end. Leave a reader's current viewport
// and selection intact until they return to the latest message.
export function readingHistory() {
  return Boolean(
    document.querySelector("[data-chat-scroll-caret]") ||
    document.getSelection()?.isCollapsed === false,
  );
}

export async function activateUi(
  revision: UiTarget,
  capture: () => { drafts: string; positions: string } | null,
  canCommit: () => boolean = () => true,
) {
  const bridge = window.desktopUiUpdates;
  if (!bridge || !refreshIdle(typeof revision !== "string") || readingHistory()) return false;
  let accepted = false;
  let written: string | undefined;
  let previous: string | null = null;
  const body = document.body;
  const inert = body.inert;
  activating = true;
  try {
    const snapshot = capture();
    if (!snapshot) return false;
    const url = new URL(window.location.href);
    const raw = JSON.stringify({
      ...snapshot,
      thread: desktopUiReceipts.capture(),
      route: route(url),
      ticket: url.searchParams.get("__uiTicket"),
    });
    previous = window.sessionStorage.getItem(checkpointKey);
    window.sessionStorage.setItem(checkpointKey, raw);
    written = raw;
    if (window.sessionStorage.getItem(checkpointKey) !== raw) return false;
    body.inert = true;
    if (!canCommit()) return false;
    accepted = await bridge.activate(revision);
    return accepted;
  } catch {
    return false;
  } finally {
    if (!accepted) {
      activating = false;
      body.inert = inert;
      try {
        if (written && window.sessionStorage.getItem(checkpointKey) === written) {
          if (previous !== null) window.sessionStorage.setItem(checkpointKey, previous);
          else window.sessionStorage.removeItem(checkpointKey);
        }
      } catch {
        /* Storage unavailable. */
      }
    }
  }
}
