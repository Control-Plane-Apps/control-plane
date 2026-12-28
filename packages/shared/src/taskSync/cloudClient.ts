// @effect-diagnostics globalFetch:off globalTimers:off - a small promise client with an injectable fetch, so tests run against an in-memory fake without an HTTP layer.
/**
 * HTTP client for the synced task store. Plain promises over an injectable
 * fetch so tests run against an in-memory fake. Errors surface as
 * TaskSyncCloudError reasons; their user copy lives in TaskSyncError.
 */
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, randomBytes, utf8ToBytes } from "@noble/hashes/utils";

import type { TaskSyncErrorReason, TaskSyncSubscription } from "@cp/contracts";

import type { LuciveWireMembership, LuciveWirePeriod, LuciveWireTask } from "../taskSyncRecords.ts";

export interface TaskSyncConfig {
  readonly baseUrl: string;
  readonly keyId: string;
  readonly secret: string;
}

/** Which app is calling: the device platform sent at sign-in and the checkout return. */
export interface TaskSyncClientInfo {
  readonly platform: "macos" | "windows" | "linux" | "ios";
  readonly returnTo: "desktop" | "mobile";
  /** 16 random bytes; defaults to Web Crypto, which React Native may lack. */
  readonly randomBytes?: (length: number) => Uint8Array;
  /** This device's IANA time zone; defaults to the runtime's zone. */
  readonly timeZone?: () => string | undefined;
}

/** The runtime's IANA time zone, or undefined when it cannot say. */
export function deviceTimeZone(): string | undefined {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === "string" && zone.length > 0 ? zone : undefined;
  } catch {
    return undefined;
  }
}

const DESKTOP_CLIENT: TaskSyncClientInfo = { platform: "macos", returnTo: "desktop" };

export class TaskSyncCloudError extends Error {
  readonly reason: TaskSyncErrorReason;
  readonly status: number | undefined;
  constructor(reason: TaskSyncErrorReason, status?: number) {
    super(`task sync cloud error: ${reason}${status === undefined ? "" : ` (${status})`}`);
    this.reason = reason;
    this.status = status;
  }
}

export interface WireTaskWithSeq extends LuciveWireTask {
  readonly seq?: number;
  readonly entryRef?: string | null;
}

export interface WirePeriodFull extends LuciveWirePeriod {
  readonly anchorDate: string;
  readonly title: string | null;
  readonly revision: number;
  readonly createdAt: string;
}

export interface WireMembershipFull extends LuciveWireMembership {
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ChangesPage {
  readonly tasks: ReadonlyArray<WireTaskWithSeq>;
  readonly periods: ReadonlyArray<WirePeriodFull>;
  readonly memberships: ReadonlyArray<WireMembershipFull>;
  readonly nextSince: number;
  readonly hasMore: boolean;
  readonly settings?: { readonly weekStartsOn?: number };
}

export interface PushBatch {
  readonly tasks: ReadonlyArray<Record<string, unknown>>;
  readonly periods: ReadonlyArray<Record<string, unknown>>;
  readonly memberships: ReadonlyArray<Record<string, unknown>>;
}

export interface PushResult {
  readonly remaps?: { readonly periods?: ReadonlyArray<{ from: string; to: string }> };
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface TaskSyncCloudClient {
  /**
   * Whether the service has Task Sync switched on. Only a 200 with
   * `{ "available": true }` counts; any other answer (404, `available:
   * false`) means not yet. Unreachable (offline) is no answer: it throws a
   * `network` TaskSyncCloudError, so a signed-in device keeps its account.
   */
  readonly availability: () => Promise<boolean>;
  readonly requestCode: (email: string) => Promise<void>;
  readonly verify: (input: {
    email: string;
    code: string;
    deviceName: string;
  }) => Promise<{ token: string; email: string }>;
  readonly changes: (token: string, since: number) => Promise<ChangesPage>;
  readonly push: (token: string, batch: PushBatch) => Promise<PushResult>;
  readonly subscription: (token: string) => Promise<TaskSyncSubscription>;
  readonly checkout: (token: string) => Promise<string>;
  readonly portal: (token: string) => Promise<string>;
  readonly revoke: (token: string) => Promise<void>;
}

/**
 * How long one request may take, answer body included, before it counts as
 * unreachable. `answerMs` covers the small calls. `dataMs` covers a pulled
 * page and a push: 500 typical rows are about 250 KB, which a poor phone link
 * (50 KB/s) moves in seconds and a very poor one (5 KB/s) within the minute.
 */
export interface TaskSyncRequestLimits {
  readonly answerMs: number;
  readonly dataMs: number;
}

const DEFAULT_LIMITS: TaskSyncRequestLimits = { answerMs: 20_000, dataMs: 60_000 };

/** Most rows (tasks, periods and memberships together) in one page or one push. */
export const TASK_SYNC_MAX_ROWS = 500;

/**
 * Extra time for a push, at 10 KB/s. Rows are capped but long notes are not
 * small: 500 of them make a push of megabytes, and one that never fits its
 * limit would be sent again forever.
 */
const UPLOAD_BYTES_PER_MS = 10;

/** The answer as a JSON object, or null when it is empty, cut short or something else. */
function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isChangesPage(body: Record<string, unknown>): boolean {
  return (
    Array.isArray(body.tasks) &&
    Array.isArray(body.periods) &&
    Array.isArray(body.memberships) &&
    Number.isFinite(body.nextSince)
  );
}

function reasonForStatus(status: number, body: { error?: unknown }): TaskSyncErrorReason {
  // Any 402 from planning sync means the subscription is off
  // (`task_sync_inactive`; older drafts said `task_sync_not_active`).
  if (
    status === 402 ||
    body.error === "task_sync_inactive" ||
    body.error === "task_sync_not_active"
  ) {
    return "inactive";
  }
  if (status === 404 && body.error === "no_subscription") return "inactive";
  // Checkout not set up yet is our side; anything else at 503 is transient.
  if (status === 503) return body.error === "checkout_unavailable" ? "server" : "network";
  if (status === 401) return body.error === "invalid_code" ? "invalid-code" : "signed-out";
  if (status === 429) return "rate-limited";
  if (status === 400) return body.error === "invalid_email" ? "invalid-email" : "server";
  return "server";
}

/** HMAC-SHA256 keyed with the secret string itself (not hex-decoded), as the server checks it. */
export function signHandshake(secret: string, keyId: string, ts: number, nonce: string): string {
  return bytesToHex(hmac(sha256, utf8ToBytes(secret), utf8ToBytes(`${keyId}.${ts}.${nonce}`)));
}

export function makeTaskSyncCloudClient(
  config: TaskSyncConfig,
  fetchImpl: Fetch = (input, init) => fetch(input, init),
  nowMs: () => number = Date.now,
  client: TaskSyncClientInfo = DESKTOP_CLIENT,
  limits: TaskSyncRequestLimits = DEFAULT_LIMITS,
): TaskSyncCloudClient {
  let clientToken: { value: string; expiresAtMs: number } | null = null;

  /**
   * One request, read to the end within `limitMs`. No answer, a broken read
   * and a timeout all throw `network`. The race settles even when a platform's
   * fetch ignores the abort. A plain timer, because Hermes and React Native
   * have no `AbortSignal.timeout` of their own.
   */
  const send = async (
    path: string,
    init: RequestInit,
    limitMs: number,
  ): Promise<{ readonly status: number; readonly ok: boolean; readonly text: string }> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new TaskSyncCloudError("network"));
        controller.abort();
      }, limitMs);
    });
    const answered = async () => {
      const response = await fetchImpl(`${config.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
      });
      return { status: response.status, ok: response.ok, text: await response.text() };
    };
    try {
      return await Promise.race([answered(), expired]);
    } catch {
      throw new TaskSyncCloudError("network");
    } finally {
      clearTimeout(timer);
    }
  };

  const call = async (
    path: string,
    init: RequestInit & {
      readonly bearer?: string;
      readonly appClient?: boolean;
      readonly zoned?: boolean;
      readonly limitMs?: number;
      /** The caller needs only the status, so an unreadable success is still one. */
      readonly statusOnly?: boolean;
    } = {},
  ): Promise<Record<string, unknown>> => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (init.bearer !== undefined) headers.authorization = `Bearer ${init.bearer}`;
    if (init.appClient === true) headers["x-lucive-client"] = await appClientToken();
    if (init.zoned === true) {
      // Planning sync tells the account which zone "today" is in on this device.
      const zone = (client.timeZone ?? deviceTimeZone)();
      if (zone !== undefined && zone.length > 0) headers["x-lucive-time-zone"] = zone;
    }
    const answer = await send(path, { ...init, headers }, init.limitMs ?? limits.answerMs);
    const body = jsonObject(answer.text);
    if (!answer.ok)
      throw new TaskSyncCloudError(reasonForStatus(answer.status, body ?? {}), answer.status);
    // A 200 that is not the service's JSON (cut short, or a Wi-Fi sign-in
    // page) proves nothing: a push must not clear the outbox on it.
    if (body === null && init.statusOnly !== true) throw new TaskSyncCloudError("network");
    return body ?? {};
  };

  const appClientToken = async (): Promise<string> => {
    if (clientToken !== null && clientToken.expiresAtMs - 30_000 > nowMs())
      return clientToken.value;
    const ts = Math.floor(nowMs() / 1000);
    const nonce = bytesToHex((client.randomBytes ?? randomBytes)(16));
    const body = await call("/api/client/handshake", {
      method: "POST",
      body: JSON.stringify({
        keyId: config.keyId,
        ts,
        nonce,
        sig: signHandshake(config.secret, config.keyId, ts, nonce),
      }),
    });
    const token = typeof body.token === "string" ? body.token : "";
    const expiresIn = typeof body.expiresIn === "number" ? body.expiresIn : 300;
    if (token.length === 0) throw new TaskSyncCloudError("server");
    clientToken = { value: token, expiresAtMs: nowMs() + expiresIn * 1000 };
    return token;
  };

  const url = async (path: string, token: string, payload: Record<string, unknown> = {}) => {
    const body = await call(path, { method: "POST", bearer: token, body: JSON.stringify(payload) });
    if (typeof body.url !== "string" || body.url.length === 0)
      throw new TaskSyncCloudError("server");
    return body.url;
  };

  return {
    availability: async () => {
      // Offline is not an answer: `send` throws and the caller keeps what it knew.
      const answer = await send(
        "/api/task-sync/availability",
        { method: "GET", headers: { accept: "application/json" } },
        limits.answerMs,
      );
      if (answer.status !== 200) return false;
      const body = jsonObject(answer.text);
      if (body === null) throw new TaskSyncCloudError("network");
      return body.available === true;
    },
    requestCode: async (email) => {
      await call("/api/auth/request-code", {
        method: "POST",
        appClient: true,
        statusOnly: true,
        body: JSON.stringify({ email }),
      });
    },
    verify: async ({ email, code, deviceName }) => {
      const body = await call("/api/auth/verify", {
        method: "POST",
        appClient: true,
        body: JSON.stringify({
          email,
          code,
          device: { name: deviceName, platform: client.platform },
        }),
      });
      const token = typeof body.token === "string" ? body.token : "";
      const user = body.user as { email?: unknown } | undefined;
      if (token.length === 0) throw new TaskSyncCloudError("server");
      return { token, email: typeof user?.email === "string" ? user.email : email };
    },
    changes: async (token, since) => {
      const body = await call(`/api/planning/changes?since=${since}&limit=${TASK_SYNC_MAX_ROWS}`, {
        method: "GET",
        bearer: token,
        zoned: true,
        limitMs: limits.dataMs,
      });
      // Without these the cursor would be lost or rows skipped.
      if (!isChangesPage(body)) throw new TaskSyncCloudError("server");
      return body as unknown as ChangesPage;
    },
    push: async (token, batch) => {
      const body = JSON.stringify(batch);
      return (await call("/api/planning/push", {
        method: "POST",
        bearer: token,
        zoned: true,
        limitMs: limits.dataMs + body.length / UPLOAD_BYTES_PER_MS,
        body,
      })) as PushResult;
    },
    subscription: async (token) => {
      const body = await call("/api/entitlements/task-sync", { method: "GET", bearer: token });
      // `past_due` still syncs during the grace period; `canceled` is off.
      const status =
        body.status === "active"
          ? "active"
          : body.status === "past_due" || body.status === "grace"
            ? "grace"
            : "inactive";
      return {
        status,
        ...(typeof body.currentPeriodEnd === "string"
          ? { currentPeriodEnd: body.currentPeriodEnd }
          : {}),
        ...(typeof body.cancelAtPeriodEnd === "boolean"
          ? { cancelAtPeriodEnd: body.cancelAtPeriodEnd }
          : {}),
        ...(typeof body.canManage === "boolean" ? { canManage: body.canManage } : {}),
      };
    },
    checkout: async (token) => {
      try {
        return await url("/api/entitlements/task-sync/checkout", token, {
          returnTo: client.returnTo,
        });
      } catch (error) {
        // Already subscribed: managing the subscription is the useful next step.
        if (error instanceof TaskSyncCloudError && error.status === 409) {
          return url("/api/entitlements/task-sync/portal", token);
        }
        throw error;
      }
    },
    portal: (token) => url("/api/entitlements/task-sync/portal", token),
    revoke: async (token) => {
      await call("/api/auth/revoke", { method: "POST", bearer: token, body: "{}" }).catch(
        () => undefined,
      );
    },
  };
}
