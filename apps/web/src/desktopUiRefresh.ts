import type { ThreadId } from "@t3tools/contracts";
export const uncertainSubmissions = new Map<string, ThreadId>();
declare global {
  interface Window {
    desktopUiUpdates?: {
      check(): Promise<string | null>;
      activate(revision: string): Promise<boolean>;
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

// Only this window can consume its snapshot. Ordinary reloads must not revive stale drafts.
export function takeCheckpoint(storage: Storage, url: URL) {
  const raw = storage.getItem(checkpointKey);
  if (!raw) return null;
  storage.removeItem(checkpointKey);
  const data = JSON.parse(raw) as {
    route: string;
    ticket: string | null;
    drafts: string | null;
    positions: string;
  };
  const ticket = url.searchParams.get("__uiTicket");
  return ticket && ticket !== data.ticket && data.route === route(url) ? data : null;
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

export async function activateUi(
  revision: string,
  capture: () => { drafts: string; positions: string } | null,
) {
  const bridge = window.desktopUiUpdates;
  if (!bridge || !refreshIdle()) return false;
  let accepted = false;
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
        window.sessionStorage.removeItem(checkpointKey);
      } catch {
        /* Storage unavailable. */
      }
    }
  }
}
