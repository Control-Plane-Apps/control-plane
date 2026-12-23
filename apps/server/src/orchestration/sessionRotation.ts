import {
  type OrchestrationThreadShell,
  type ProviderDriverKind,
  type ProviderSession,
  type ThreadId,
} from "@cp/contracts";
import { AGENT_PUSH_MESSAGE_PREFIX, AGENT_STOP_PREFIX } from "./agentProtocol.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

function positive(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const rotationPolicy = (env: Readonly<Record<string, string | undefined>>) => ({
  compactions: Math.ceil(positive(env.CPLANE_ROTATION_COMPACTIONS, 5)),
  maxAgeMs: positive(env.CPLANE_ROTATION_HOURS, 12) * 3_600_000,
});

// Only use the stable native identifier. Claude updates its cursor after each turn.
export function sessionKey(provider: ProviderDriverKind, instance: string, cursor: unknown) {
  if (!cursor || typeof cursor !== "object") return undefined;
  const id =
    provider === "codex"
      ? "threadId" in cursor && cursor.threadId
      : provider === "claudeAgent"
        ? "resume" in cursor && cursor.resume
        : "sessionId" in cursor && cursor.sessionId;
  return typeof id === "string" && id.length > 0
    ? JSON.stringify([provider, instance, id])
    : undefined;
}

export function rotationIdle(
  thread: OrchestrationThreadShell,
  active: ProviderSession | undefined,
  reserved = false,
) {
  return (
    thread.archivedAt == null &&
    !thread.hasPendingApprovals &&
    !thread.hasPendingUserInput &&
    !thread.backgroundLiveness &&
    thread.latestTurn?.state !== "running" &&
    (reserved
      ? thread.session?.status === "starting"
      : thread.session?.status === "ready" || thread.session?.status === "stopped") &&
    thread.session?.activeTurnId === null &&
    (!active ||
      (active.status === "ready" && !active.activeTurnId && !active.claudeHasBackgroundWork))
  );
}

const ROTATION_SOURCE_KEY = "rotationSource";

/**
 * The conversation a rotation is leaving, kept in the binding's runtime payload
 * until the replacement is known to be saved. `sent` is written before the
 * replacement's first prompt. While it is false, nothing was delivered.
 */
export interface RotationSource {
  readonly cursor: unknown;
  readonly sent: boolean;
  /** A second message was sent, so refusing the first no longer proves the replacement unused. */
  readonly shared?: boolean;
}

export const rotationSourcePayload = (source: RotationSource | null) => ({
  [ROTATION_SOURCE_KEY]: source,
});

export function readRotationSource(payload: unknown): RotationSource | undefined {
  if (!payload || typeof payload !== "object" || !(ROTATION_SOURCE_KEY in payload)) return;
  const source = payload[ROTATION_SOURCE_KEY];
  return source && typeof source === "object" && "cursor" in source
    ? {
        cursor: source.cursor,
        sent: !("sent" in source) || source.sent !== false,
        ...("shared" in source && source.shared === true ? { shared: true } : {}),
      }
    : undefined;
}

/** Claude records the last reply in its cursor, so its presence means the conversation was saved. */
export const claudeReplySaved = (cursor: unknown) =>
  Boolean(cursor && typeof cursor === "object" && "resumeSessionAt" in cursor);

const decodeSessionKey = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String])),
);

/**
 * Rotations begun before the source cursor was kept only left the stable key.
 * Claude needs just the session ID and account, so rebuild those.
 */
function claudeCursorFromKey(key: string, instance: string, replacement: object) {
  const [provider, owner, resume] = Option.getOrElse(decodeSessionKey(key), () => []);
  if (provider !== "claudeAgent" || owner !== instance || !resume) return undefined;
  return {
    ...("threadId" in replacement ? { threadId: replacement.threadId } : {}),
    ...("claudeAccountId" in replacement ? { claudeAccountId: replacement.claudeAccountId } : {}),
    resume,
    // The key has no turn history. One unknown boundary makes an undo refuse
    // instead of treating the next turn as the conversation's first.
    turnStartMessageIds: [null],
  };
}

interface RotationRow {
  readonly session_key: string;
  readonly started_at: string;
  readonly handoff: string | null;
  readonly prepared_at: string | null;
}

export function sessionRotation(sql: SqlClient.SqlClient) {
  const read = (threadId: ThreadId) =>
    sql<RotationRow>`
    SELECT session_key, started_at, handoff, prepared_at
    FROM provider_session_rotation WHERE thread_id = ${threadId}
  `.pipe(Effect.map(([row]) => row));

  const due = Effect.fnUntraced(function* (input: {
    threadId: ThreadId;
    key: string;
    startedAt: string;
    now: number;
    policy: ReturnType<typeof rotationPolicy>;
  }) {
    const row = yield* read(input.threadId);
    // A crash after binding the replacement leaves its first prompt owed.
    if (row?.handoff && row.session_key !== input.key) return false;
    const start = row?.session_key === input.key ? row.started_at : input.startedAt;
    if (input.now - Date.parse(start) >= input.policy.maxAgeMs) return true;
    const [result] = yield* sql<{ count: number }>`
      SELECT COUNT(DISTINCT COALESCE(json_extract(payload_json, '$.requestId'), activity_id)) AS count
      FROM projection_thread_activities
      WHERE thread_id = ${input.threadId} AND kind = 'context-compaction' AND created_at >= ${start}
    `;
    return (result?.count ?? 0) >= input.policy.compactions;
  });

  const prepare = Effect.fnUntraced(function* (
    threadId: ThreadId,
    key: string,
    startedAt: string,
    handoff: string,
    now: string,
  ) {
    if (!handoff.trim()) return false;
    yield* sql`
      INSERT INTO provider_session_rotation (thread_id, session_key, started_at, handoff, prepared_at)
      VALUES (${threadId}, ${key}, ${startedAt}, ${handoff}, ${now})
      ON CONFLICT(thread_id) DO UPDATE SET handoff=excluded.handoff, prepared_at=excluded.prepared_at
      WHERE session_key=excluded.session_key
    `;
    const saved = yield* read(threadId);
    if (saved?.session_key === key && saved.handoff === handoff && saved.prepared_at === now)
      return true;
    yield* cancel(threadId, key);
    return false;
  });

  // Keep the source key until sendTurn accepts the brief. It distinguishes a
  // restart on the old session from a crash after starting the replacement.
  const observe = Effect.fnUntraced(function* (threadId: ThreadId, key: string, startedAt: string) {
    const row = yield* read(threadId);
    if (row?.session_key === key) return undefined;
    if (row?.handoff && row.prepared_at) {
      return {
        text: row.handoff,
        acknowledge: sql`
          UPDATE provider_session_rotation
          SET session_key=${key}, started_at=prepared_at, handoff=NULL, prepared_at=NULL
          WHERE thread_id=${threadId} AND session_key=${row.session_key} AND prepared_at=${row.prepared_at}
        `.pipe(Effect.asVoid),
      };
    }
    yield* sql`
      INSERT INTO provider_session_rotation (thread_id, session_key, started_at)
      VALUES (${threadId}, ${key}, ${startedAt})
      ON CONFLICT(thread_id) DO UPDATE SET session_key=excluded.session_key, started_at=excluded.started_at
      WHERE handoff IS NULL
    `;
    return undefined;
  });

  /**
   * The conversation to return to when a binding names a replacement that never
   * finished its first turn. Undefined when no rotation is unfinished, or when
   * the replacement has a saved reply and so holds the conversation. With
   * `sent`, the replacement may hold the turn, so use the source only once the
   * provider confirms the replacement was never saved.
   */
  const unfinished = Effect.fnUntraced(function* (binding: {
    readonly threadId: ThreadId;
    readonly provider: ProviderDriverKind;
    readonly providerInstanceId?: string | undefined;
    readonly resumeCursor?: unknown;
    readonly runtimePayload?: unknown;
  }) {
    const instance = binding.providerInstanceId;
    const cursor = binding.resumeCursor;
    const key = instance && sessionKey(binding.provider, instance, cursor);
    if (!key || !cursor || typeof cursor !== "object") return undefined;
    if (binding.provider === "claudeAgent" && claudeReplySaved(cursor)) return undefined;
    const row = yield* read(binding.threadId);
    if (!row) return undefined;
    const saved = readRotationSource(binding.runtimePayload);
    const savedKey = saved && sessionKey(binding.provider, instance, saved.cursor);
    const owed = Boolean(row.handoff) && row.session_key !== key;
    if (saved && savedKey && savedKey === row.session_key && owed && !saved.sent)
      return { key: savedKey, ...saved };
    // Only Claude can name a conversation it never saved, and can confirm it.
    if (binding.provider !== "claudeAgent") return undefined;
    if (saved && savedKey && savedKey !== key && (row.session_key === key || owed))
      return { key: savedKey, cursor: saved.cursor, sent: true };
    const rebuilt = owed ? claudeCursorFromKey(row.session_key, instance, cursor) : undefined;
    return rebuilt && { key: row.session_key, cursor: rebuilt, sent: true };
  });

  const cancel = (threadId: ThreadId, key: string) =>
    sql`
    UPDATE provider_session_rotation SET handoff=NULL, prepared_at=NULL
    WHERE thread_id=${threadId} AND session_key=${key}
  `.pipe(Effect.asVoid);
  // The Stop handler may still be queued behind the start that spawned this
  // session. Consult durable intent, including a manager Stop receipt.
  // This turn has no ID yet, so an interrupt that names one is for an earlier
  // turn and never cancels an agent result, as without a rotation. For the
  // user's own message it can be a Stop from a client that had not caught up.
  const reserved = (threadId: ThreadId, messageId: string, sequence: number) =>
    sql`SELECT 1 FROM projection_turns t JOIN projection_thread_messages m
         ON m.thread_id=t.thread_id AND m.message_id=t.pending_message_id
       WHERE t.thread_id=${threadId} AND t.state='pending' AND t.turn_id IS NULL
         AND t.pending_message_id=${messageId}
         AND NOT EXISTS (SELECT 1 FROM projection_pending_approvals a
           WHERE a.thread_id=t.thread_id AND a.status='pending')
         AND NOT EXISTS (SELECT 1 FROM orchestration_events e
           WHERE e.aggregate_kind='thread' AND e.stream_id=t.thread_id AND e.sequence>${sequence}
             AND (e.event_type IN ('thread.session-stop-requested','thread.archived',
                                   'thread.settled','thread.deleted')
               OR (e.event_type='thread.turn-interrupt-requested'
                 AND (t.pending_message_id NOT GLOB ${AGENT_PUSH_MESSAGE_PREFIX + "*"}
                   OR json_extract(e.payload_json,'$.turnId') IS NULL))))
         AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts c
           WHERE c.status='accepted' AND c.command_id=${AGENT_STOP_PREFIX} || json_extract(m.source_json,'$.replyTo')
             || ':' || m.thread_id || ':' || m.message_id)
        LIMIT 1`.pipe(Effect.map((rows) => rows.length === 1));
  return {
    due,
    reserved,
    prepare,
    observe,
    unfinished,
    cancel,
    hasHandoff: (threadId: ThreadId) =>
      read(threadId).pipe(Effect.map((row) => Boolean(row?.handoff))),
  };
}
