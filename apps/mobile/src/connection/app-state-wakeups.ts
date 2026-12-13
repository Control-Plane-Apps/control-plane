import type { Wakeups } from "@t3tools/client-runtime/connection";

/**
 * How long the app can sit in the background before a resume throws the
 * session away without asking. A shorter absence probes the session it already
 * has: the socket usually survives a few minutes of suspension, and replacing
 * a healthy one costs a full reconnect (ticket, handshake, every subscription)
 * that shows as "not connected" on a slow cellular link. A dead socket still
 * reconnects at once, when the probe fails or times out.
 */
export const MOBILE_BACKGROUND_RECONNECT_AFTER_MS = 5 * 60_000;

export type MobileApplicationActiveWakeup = Extract<
  Wakeups.ConnectionWakeup,
  "application-active-probe" | "application-active-reconnect"
>;

export function mobileApplicationActiveWakeup(
  backgroundedAtMs: number | null,
  activeAtMs: number,
): MobileApplicationActiveWakeup {
  return backgroundedAtMs !== null &&
    activeAtMs - backgroundedAtMs >= MOBILE_BACKGROUND_RECONNECT_AFTER_MS
    ? "application-active-reconnect"
    : "application-active-probe";
}

/** An online-to-online handoff can leave a half-open socket on the previous path. */
export function trackMobilePath() {
  let path: string | undefined;
  let interrupted = false;
  return (state: { isConnected?: boolean; type?: string }) => {
    if (state.isConnected === false) {
      interrupted = path !== undefined;
      return false;
    }
    if (state.isConnected !== true || !state.type) return false;
    const changed = interrupted || (path !== undefined && path !== state.type);
    path = state.type;
    interrupted = false;
    return changed;
  };
}
