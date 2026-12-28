import type { SharedBrowserConnection, SharedBrowserControl, SharedBrowserState } from "./client";

/** Whoever is in control, as people see it. null for this window or nobody. */
export function otherInControl(
  control: SharedBrowserControl | undefined,
  viewerId: string | null,
  machine: string,
): string | null {
  if (control?.controller.kind === "owner") return machine;
  if (control?.controller.kind !== "viewer" || control.controller.viewerId === viewerId) {
    return null;
  }
  return control.controller.label;
}

export interface ControlNote {
  readonly text: string;
  readonly action: "take-control" | "let-agent-continue" | null;
}

/** The small note in the corner of the page, or null when there is nothing to say. */
export function controlNote(
  control: SharedBrowserControl | undefined,
  viewerId: string | null,
  machine: string,
): ControlNote | null {
  if (!control) return null;
  const waiting = control.agent === "waiting";
  const other = otherInControl(control, viewerId, machine);
  if (other !== null) {
    return {
      text: waiting ? `${other} has control. Agent is waiting` : `${other} has control`,
      action: "take-control",
    };
  }
  if (waiting) {
    const mine = control.controller.kind === "viewer";
    return { text: "Agent is waiting", action: mine ? "let-agent-continue" : null };
  }
  if (control.agent === "acting") return { text: "Agent controlling browser", action: null };
  const watched = control.watchers.some((watcher) => watcher.viewerId !== viewerId);
  return control.controller.kind === "viewer" && watched
    ? { text: "You have control", action: null }
    : null;
}

export interface ConnectionText {
  readonly heading: string;
  readonly detail: string | null;
  readonly busy: boolean;
}

/** What to show in place of the page. null while there is a page to show. */
export function connectionText(
  connection: SharedBrowserConnection,
  machine: string,
  hasPage: boolean,
): ConnectionText | null {
  switch (connection.kind) {
    case "connected":
      return null;
    case "connecting":
      return { heading: `Connecting to ${machine}`, detail: null, busy: true };
    case "reconnecting":
      // The last picture stays, with a note in the corner.
      return hasPage ? null : { heading: `Reconnecting to ${machine}`, detail: null, busy: true };
    case "not-running":
      return {
        heading: `The browser on ${machine} is not running`,
        detail: `Open Control Plane on ${machine}. This page comes back by itself.`,
        busy: false,
      };
    case "ended":
      return { ...endedText(connection.reason, machine), busy: false };
  }
}

/** Why a new tab did not open. */
export function newTabFailedText(connection: SharedBrowserConnection, machine: string): string {
  switch (connection.kind) {
    case "connected":
      return `The browser on ${machine} did not open a tab. Try again.`;
    case "connecting":
    case "reconnecting":
      return `The browser on ${machine} did not answer. Try again.`;
    case "not-running":
      return `The browser on ${machine} is not running.`;
    case "ended": {
      const { heading, detail } = endedText(connection.reason, machine);
      return detail ? `${heading}. ${detail}` : `${heading}.`;
    }
  }
}

/** What to show in place of the page in the floating player. null while it shows. */
export function floatingText(
  state: SharedBrowserState | null,
  tabId: string,
  machine: string,
): Pick<ConnectionText, "heading" | "detail"> | null {
  const hasPage = state?.page?.tabId === tabId;
  const connection = connectionText(state?.connection ?? { kind: "connecting" }, machine, hasPage);
  if (connection) return connection;
  if (state?.tabs?.every((tab) => tab.tabId !== tabId)) {
    return { heading: "This tab is closed", detail: null };
  }
  if (hasPage) return null;
  // Only one tab at a time gets pictures, and the panel goes first.
  return state?.watching && state.watching !== tabId
    ? { heading: "Showing another tab in the panel", detail: null }
    : { heading: "Loading preview…", detail: null };
}

function endedText(
  reason: Extract<SharedBrowserConnection, { kind: "ended" }>["reason"],
  machine: string,
): Pick<ConnectionText, "heading" | "detail"> {
  switch (reason) {
    case "revoked":
    case "not-allowed":
      return {
        heading: "Access ended",
        detail: `This computer can no longer use the browser on ${machine}. Pair it again to get access back.`,
      };
    case "expired":
      return {
        heading: "Access ended",
        detail: `This computer's sign-in to ${machine} ran out.`,
      };
    case "client-too-old":
      return {
        heading: "Update Control Plane on this computer",
        detail: `The browser on ${machine} needs a newer version.`,
      };
    case "server-too-old":
      return {
        heading: `Update Control Plane on ${machine}`,
        detail: "This version cannot share its browser with this computer.",
      };
    case "too-many-viewers":
      return {
        heading: "Too many devices are watching",
        detail: "Close this browser on another device, then try again.",
      };
    case "thread-gone":
      return { heading: "This thread is gone", detail: `It is no longer on ${machine}.` };
    default:
      return { heading: `The browser on ${machine} stopped answering`, detail: null };
  }
}

/** Why the last thing did not happen, for the line under the address bar. */
export function refusedText(
  code: NonNullable<SharedBrowserState["refused"]>["code"],
  other: string | null,
): string {
  switch (code) {
    case "password-entry":
      return `${other ?? "Another device"} is typing a password. Use Take control to take over.`;
    case "not-in-control":
      return `${other ?? "Another device"} has control. Use Take control to take over.`;
    case "address-not-allowed":
      return "That address cannot be opened here.";
    case "too-large":
      return "That is too large to send.";
    case "too-many":
      return "That is too many at once.";
    case "unknown-tab":
      return "This tab is closed.";
    case "unsupported":
      return "This browser cannot do that.";
    case "failed":
      return "That did not work. Try again.";
  }
}
