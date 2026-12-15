import {
  type OrchestrationThreadShell,
  type ProviderDriverKind,
  type ProviderSession,
  type ThreadId,
} from "@t3tools/contracts";
import { AGENT_STOP_PREFIX } from "./agentProtocol.ts";
import * as Effect from "effect/Effect";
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

  const cancel = (threadId: ThreadId, key: string) =>
    sql`
    UPDATE provider_session_rotation SET handoff=NULL, prepared_at=NULL
    WHERE thread_id=${threadId} AND session_key=${key}
  `.pipe(Effect.asVoid);
  // The Stop handler may still be queued behind the start that spawned this
  // session. Consult durable intent, including a manager Stop receipt.
  const reserved = (threadId: ThreadId, messageId: string, sequence: number) =>
    sql`SELECT 1 FROM projection_turns t JOIN projection_thread_messages m
         ON m.thread_id=t.thread_id AND m.message_id=t.pending_message_id
       WHERE t.thread_id=${threadId} AND t.state='pending' AND t.turn_id IS NULL
         AND t.pending_message_id=${messageId}
         AND NOT EXISTS (SELECT 1 FROM projection_pending_approvals a
           WHERE a.thread_id=t.thread_id AND a.status='pending')
         AND NOT EXISTS (SELECT 1 FROM orchestration_events e
           WHERE e.aggregate_kind='thread' AND e.stream_id=t.thread_id AND e.sequence>${sequence}
             AND e.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested',
                                  'thread.archived','thread.settled','thread.deleted'))
         AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts c
           WHERE c.status='accepted' AND c.command_id=${AGENT_STOP_PREFIX} || json_extract(m.source_json,'$.replyTo')
             || ':' || m.thread_id || ':' || m.message_id)
        LIMIT 1`.pipe(Effect.map((rows) => rows.length === 1));
  return {
    due,
    reserved,
    prepare,
    observe,
    cancel,
    hasHandoff: (threadId: ThreadId) =>
      read(threadId).pipe(Effect.map((row) => Boolean(row?.handoff))),
  };
}
