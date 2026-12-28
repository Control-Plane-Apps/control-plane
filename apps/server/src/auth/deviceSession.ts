/**
 * How long a paired phone or desktop app stays signed in. Using the device pushes
 * its expiry out again, so only a device left alone for the whole period has to
 * pair again. A paired browser is a device too, but keeps its fixed expiry.
 *
 * The stored expiry is what counts for sessions that renew, not the `exp` signed into
 * the token. The device keeps the token it was paired with, so there is no
 * replacement to lose, and an app version from before renewal existed gets it too.
 *
 * @module deviceSession
 */
import type { AuthEnvironmentScope } from "@cp/contracts";
import * as Duration from "effect/Duration";

import { DEVICE_SESSION_GRACE_DAYS } from "../persistence/DatabaseRetentionPolicy.ts";
import type { AuthSessionRecord } from "../persistence/AuthSessions.ts";

/** How long an unused device stays signed in, counted from its last use. */
export const DEVICE_SESSION_IDLE_LIMIT = Duration.days(180);

/**
 * Renew at most this often, so ordinary requests do not each write to the database.
 * A session younger than this is not renewed either: the desktop app starts a new one
 * for every SSH connection, and those must not each stay valid for the whole idle limit.
 */
export const DEVICE_SESSION_RENEW_INTERVAL = Duration.days(1);

/**
 * How long after its stored expiry an unrevoked device can still come back, by using
 * its token (a browser's cookie does not count). That use renews it like any other.
 * Counted from the stored expiry, so failed attempts do not stretch it, and no longer
 * than cleanup keeps the row.
 */
export const DEVICE_SESSION_GRACE = Duration.days(DEVICE_SESSION_GRACE_DAYS);

/** Subjects of the pairing links people open on a device: a normal one and the startup one. */
export const DEVICE_SUBJECTS: ReadonlySet<string> = new Set([
  "one-time-token",
  "administrative-bootstrap",
]);

/**
 * What a session must be allowed to do to count as a device. Written out rather
 * than taken from the current default scopes: a scope added there later must not
 * sign out devices paired before it.
 */
const DEVICE_SCOPES: ReadonlyArray<AuthEnvironmentScope> = [
  "orchestration:read",
  "orchestration:operate",
  "terminal:operate",
  "review:write",
  "relay:read",
];

/**
 * Whether a session belongs to a paired device, browsers included, so that revoking
 * it closes its open sockets. Everything else is not a device: machine links (they
 * renew through agentMachines/linkToken.ts), command line and bot tokens, proof-bound
 * relay tokens, the desktop app's local token, development tokens, and any token
 * narrower than a normal client.
 */
export function isDeviceSession(
  session: Pick<AuthSessionRecord, "subject" | "method" | "scopes" | "client">,
): boolean {
  return (
    DEVICE_SUBJECTS.has(session.subject) &&
    session.method !== "dpop-access-token" &&
    session.client.deviceType !== "bot" &&
    DEVICE_SCOPES.every((scope) => session.scopes.includes(scope))
  );
}

/**
 * Whether using a session extends it. A browser drops its cookie on the date set at
 * pairing, so renewing one would only help a copied cookie.
 */
export function renewsWithUse(session: Parameters<typeof isDeviceSession>[0]): boolean {
  return isDeviceSession(session) && session.method !== "browser-session-cookie";
}
