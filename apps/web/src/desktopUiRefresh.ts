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
  let claimed = JSON.stringify({ ...data, ticket });
  storage.setItem(checkpointKey, claimed);
  return {
    drafts: data.drafts,
    positions: data.positions,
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
  function reportRender() {
    const bridge = window.desktopUiUpdates;
    if (!bridge || rendered) return;
    bridge.rendered();
    rendered = true;
  }
  return {
    // The initial router.load() waits for authentication before React mounts.
    // The bundled splash is already on screen while that request is pending.
    loadAuth<T>(resolveAuth: () => Promise<T>) {
      if (window.desktopUiUpdates && document.getElementById("boot-shell")) reportRender();
      return resolveAuth();
    },
    rendered: reportRender,
    connected() {
      const bridge = window.desktopUiUpdates;
      if (!bridge || connected) return;
      // The welcome observer mounts inside the rendered route. Child effects
      // may run before the root's render effect.
      reportRender();
      bridge.connected();
      connected = true;
      try {
        checkpoint?.complete();
      } catch {
        // Storage can become unavailable after startup.
      }
    },
  };
}

export const desktopUiReceipts = createUiReceipts(restoredUi);

export async function activateUi(
  revision: string,
  capture: () => { drafts: string; positions: string } | null,
) {
  const bridge = window.desktopUiUpdates;
  if (!bridge || !refreshIdle()) return false;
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
