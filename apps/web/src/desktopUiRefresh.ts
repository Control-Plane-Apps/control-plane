import type { ThreadId } from "@t3tools/contracts";
export const uncertainSubmissions = new Map<string, ThreadId>();
declare global {
  interface Window {
    desktopUiUpdates?: {
      onStaged?(check: () => void): () => void;
      check(): Promise<string | null>;
      activate(revision: string): Promise<boolean>;
      waitingForAuth?(waiting: boolean): void;
      rendered(): void;
      connected(): void;
    };
  }
}

const checkpointKey = "control-plane:ui-refresh:v1";
let pending = 0;
let activating = false;
export function createSendGuard() {
  let sending = false;
  return {
    get current() {
      return sending || activating;
    },
    set current(value: boolean) {
      if (value !== sending) pending += value ? 1 : -1;
      sending = value;
    },
  };
}

export function refreshIdle() {
  return !activating && pending === 0 && uncertainSubmissions.size === 0;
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
  };
  const ticket = url.searchParams.get("__uiTicket");
  if (!ticket || ticket === data.ticket || data.route !== route(url)) return null;
  const metadata = { route: data.route, positions: data.positions, ticket };
  let claimed = JSON.stringify({ ...metadata, drafts: data.drafts });
  storage.setItem(checkpointKey, claimed);
  return {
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

export function createUiReceipts(checkpoint: { complete(): void } | null) {
  let rendered = false;
  let connected = false;
  let authRequests = 0;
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
    connected() {
      const bridge = window.desktopUiUpdates;
      if (!bridge || connected) return;
      // The child welcome effect can run before the root commit receipt.
      bridge.connected();
      connected = true;
      completeIfReady();
    },
  };
}

export const desktopUiReceipts = createUiReceipts(restoredUi);

// A newly mounted thread follows the end. Leave a reader's current viewport
// and selection intact until they return to the latest message.
export function readingHistory() {
  return Boolean(
    document.querySelector("[data-chat-scroll-caret]") || document.getSelection()?.isCollapsed === false,
  );
}

export async function activateUi(
  revision: string,
  capture: () => { drafts: string; positions: string } | null,
) {
  const bridge = window.desktopUiUpdates;
  if (!bridge || !refreshIdle() || readingHistory()) return false;
  let accepted = false;
  let written: string | undefined;
  const body = document.body;
  const inert = body.inert;
  activating = true;
  try {
    const snapshot = capture();
    if (!snapshot) return false;
    const url = new URL(window.location.href);
    const raw = JSON.stringify({
      ...snapshot,
      route: route(url),
      ticket: url.searchParams.get("__uiTicket"),
    });
    window.sessionStorage.setItem(checkpointKey, raw);
    written = raw;
    if (window.sessionStorage.getItem(checkpointKey) !== raw) return false;
    body.inert = true;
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
          window.sessionStorage.removeItem(checkpointKey);
        }
      } catch {
        /* Storage unavailable. */
      }
    }
  }
}
