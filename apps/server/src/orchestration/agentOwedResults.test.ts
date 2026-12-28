/**
 * `listOwedResults` against the statement it replaced. `replaced` is that
 * statement, kept as it was (0.0.149), so any difference in rows or order fails.
 */
import { ProjectId } from "@cp/contracts";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import {
  AGENT_DELIVERY_START_PREFIX,
  AGENT_PUSH_MESSAGE_PREFIX,
  AGENT_STOP_PREFIX,
  agentDeliveryStartId,
  agentPushId,
  agentStopId,
} from "./agentProtocol.ts";
import {
  FOLDED_RESULT_WINDOW_MS,
  followsDeliveryStart,
  makeAgentPushQueries,
} from "./agentPushes.ts";

const project = ProjectId.make("project");
const now = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const recent = iso(now - 60_000);
const old = iso(now - FOLDED_RESULT_WINDOW_MS - 60_000);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const replaced = (sql: SqlClient.SqlClient) => sql<{ agentThreadId: string; requestId: string }>`
      SELECT m.thread_id AS "agentThreadId", m.message_id AS "requestId",
             json_extract(m.source_json, '$.replyTo') AS "replyTo",
             json_extract(m.source_json, '$.replyPath') AS "replyPath"
      FROM projection_thread_messages m
      JOIN projection_threads a ON a.thread_id = m.thread_id
      LEFT JOIN projection_thread_sessions s ON s.thread_id = a.thread_id
      WHERE a.project_id = ${project} AND a.deleted_at IS NULL AND a.archived_at IS NULL
        -- Both terms are answered by idx_projection_thread_messages_user_requests,
        -- so only requests from agents reach the message rows. A NULL source
        -- has no replyTo, which is why it needs no test of its own.
        AND m.role = 'user'
        AND json_extract(m.source_json, '$.replyTo') IS NOT NULL
        -- Results are terminal even if replayed history carries a stale replyTo.
        AND m.message_id NOT GLOB ${`${AGENT_PUSH_MESSAGE_PREFIX}*`}
        -- Stop consumes the start receipt with an activity to prevent replay.
        -- That is a cancellation, never a request awaiting an answer.
        AND NOT EXISTS (
          SELECT 1 FROM projection_thread_activities dropped
          WHERE dropped.thread_id = m.thread_id AND dropped.kind = 'agent-send.dropped'
            AND json_extract(dropped.payload_json, '$.messageId') = m.message_id
        )
        AND (s.status IS NULL OR s.status NOT IN ('starting', 'running'))
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_command_receipts c
          WHERE c.command_id = ${AGENT_PUSH_MESSAGE_PREFIX} || m.thread_id || ':' || m.message_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_command_receipts c
          WHERE c.status = 'accepted'
            AND c.command_id = ${AGENT_STOP_PREFIX} || json_extract(m.source_json, '$.replyTo')
                               || ':' || m.thread_id || ':' || m.message_id
        )
        AND (
          EXISTS (
            SELECT 1 FROM projection_turns t
            WHERE t.thread_id = m.thread_id AND t.pending_message_id = m.message_id
              AND t.turn_id IS NOT NULL AND t.state IN ('completed', 'error', 'interrupted')
          )
          OR EXISTS (
            SELECT 1 FROM projection_thread_activities f
            WHERE f.thread_id = m.thread_id AND f.kind = 'provider.turn.start.failed'
              AND json_extract(f.payload_json, '$.requestId') = m.message_id
          )
          OR (
            -- Another message displaced an accepted start. A user turn can
            -- answer both. A later automated delivery cannot (see findAgentResult).
            -- Recent requests only, so an upgrade never replays old ones.
            m.created_at >= ${iso(now - FOLDED_RESULT_WINDOW_MS)}
            AND EXISTS (
              SELECT 1 FROM orchestration_command_receipts c
              WHERE c.command_id = ${AGENT_DELIVERY_START_PREFIX} || m.message_id
                AND c.status = 'accepted'
            )
            AND NOT EXISTS (
              SELECT 1 FROM projection_turns t
              WHERE t.thread_id = m.thread_id AND t.pending_message_id = m.message_id
            )
            AND EXISTS (
              SELECT 1 FROM projection_turns later
              JOIN projection_thread_messages lm ON lm.message_id = later.pending_message_id
              WHERE later.thread_id = m.thread_id AND lm.rowid > m.rowid
                AND ${followsDeliveryStart(sql)}
                AND later.turn_id IS NOT NULL
                AND later.state IN ('completed', 'error', 'interrupted')
            )
          )
          OR (
            -- A start no turn adopted: a restart settled the starting session,
            -- or the agent was stopped. The pending row is gone and nothing
            -- else reports it. A later turn means the request was folded into
            -- it; a held send that never started is still a delivery.
            s.status IN ('error', 'stopped', 'interrupted')
            AND NOT EXISTS (
              SELECT 1 FROM projection_turns t
              WHERE t.thread_id = m.thread_id AND t.pending_message_id = m.message_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM projection_turns later
              JOIN projection_thread_messages lm ON lm.message_id = later.pending_message_id
              WHERE later.thread_id = m.thread_id AND lm.rowid > m.rowid
                AND ${followsDeliveryStart(sql)}
            )
            AND (
              (
                m.message_id NOT GLOB ${"cp-send:*"}
                AND m.message_id NOT GLOB ${"cp-schedule:*"}
                AND m.message_id NOT GLOB ${"cp-status:*"}
              )
              OR EXISTS (
                SELECT 1 FROM orchestration_command_receipts c
                WHERE c.command_id = ${AGENT_DELIVERY_START_PREFIX} || m.message_id
                  AND c.status = 'accepted'
              )
            )
          )
        )
      ORDER BY m.rowid
    `;

/** One request `id` in its own thread, and what else the server knows about it. */
interface Case {
  readonly owed: boolean;
  /** The request's message id. */
  readonly id?: string;
  readonly thread?: { projectId?: string; deleted?: true; archived?: true };
  readonly session?: string | null;
  readonly source?: unknown;
  readonly role?: string;
  readonly createdAt?: string;
  /** Turns of the thread: state, turn id (null while pending), and the message they took. */
  readonly turns?: ReadonlyArray<{
    state: string;
    turnId: string | null;
    of?: "later" | "earlier";
  }>;
  readonly started?: "accepted" | "rejected";
  /** A turn-start-requested event for the later message, after the request's own start. */
  readonly laterStart?: "after" | "before";
  readonly failed?: unknown;
  readonly dropped?: { messageId: unknown; kind?: string; elsewhere?: true };
  /** Other messages dropped in the same thread. */
  readonly alsoDropped?: ReadonlyArray<string>;
  readonly stopped?: "accepted" | "rejected";
  readonly reported?: "accepted" | "rejected";
}

const ended = { state: "completed", turnId: "turn" };
const later = { ...ended, of: "later" } as const;
const SELF = "$self";
const cases: Record<string, Case> = {
  // Its own turn ended.
  "own turn completed": { owed: true, turns: [ended] },
  "own turn failed": { owed: true, turns: [{ state: "error", turnId: "turn" }] },
  "own turn interrupted": { owed: true, turns: [{ state: "interrupted", turnId: "turn" }] },
  "own turn running": { owed: false, turns: [{ state: "running", turnId: "turn" }] },
  "own turn has no id": { owed: false, turns: [{ state: "completed", turnId: null }] },
  "no turn, session ready": { owed: false },
  // Its start failed.
  "start failed": { owed: true, failed: { requestId: SELF } },
  "another start failed": { owed: false, failed: { requestId: "other" } },
  // A later turn answered it.
  "folded, recent": { owed: true, started: "accepted", turns: [later], laterStart: "after" },
  "folded, old": {
    owed: false,
    createdAt: old,
    started: "accepted",
    turns: [later],
    laterStart: "after",
  },
  "folded, later start came first": {
    owed: false,
    started: "accepted",
    turns: [later],
    laterStart: "before",
  },
  "folded, no later start": { owed: false, started: "accepted", turns: [later] },
  "folded, own start rejected": { owed: false, started: "rejected", turns: [later] },
  "folded, no own start": { owed: false, turns: [later] },
  "folded into a running turn": {
    owed: false,
    started: "accepted",
    turns: [{ state: "running", turnId: "turn", of: "later" }],
    laterStart: "after",
  },
  "folded, but a turn took it": {
    owed: false,
    started: "accepted",
    turns: [{ state: "running", turnId: "own" }, later],
    laterStart: "after",
  },
  "only an earlier turn": {
    owed: false,
    started: "accepted",
    turns: [{ ...ended, of: "earlier" }],
  },
  // No turn adopted its start.
  "unadopted, session error": { owed: true, session: "error" },
  "unadopted, session stopped": { owed: true, session: "stopped" },
  "unadopted, session interrupted": { owed: true, session: "interrupted" },
  "unadopted, session idle": { owed: false, session: "idle" },
  "unadopted, old": { owed: true, session: "stopped", createdAt: old },
  "unadopted, pending turn": {
    owed: false,
    session: "stopped",
    turns: [{ state: "pending", turnId: null }],
  },
  "unadopted, later running turn": {
    owed: false,
    session: "stopped",
    turns: [{ state: "running", turnId: "turn", of: "later" }],
  },
  "unadopted, later turn started before it": {
    owed: true,
    session: "stopped",
    started: "accepted",
    turns: [later],
    laterStart: "before",
  },
  ...Object.fromEntries(
    ["cp-send:", "cp-schedule:", "cp-status:"].flatMap((prefix) => [
      [`unadopted ${prefix} never started`, { owed: false, session: "stopped", id: prefix }],
      [
        `unadopted ${prefix} started`,
        { owed: true, session: "stopped", id: prefix, started: "accepted" },
      ],
      [
        `unadopted ${prefix} start rejected`,
        { owed: false, session: "stopped", id: prefix, started: "rejected" },
      ],
    ]),
  ),
  // Dropped.
  dropped: { owed: false, turns: [ended], dropped: { messageId: SELF } },
  "dropped, but another message": { owed: true, turns: [ended], dropped: { messageId: "other" } },
  "dropped without a message id": { owed: true, turns: [ended], dropped: { messageId: undefined } },
  "dropped with a null message id": { owed: true, turns: [ended], dropped: { messageId: null } },
  "dropped, and another message too": {
    owed: false,
    turns: [ended],
    dropped: { messageId: SELF },
    alsoDropped: ["other"],
  },
  "two other messages dropped": {
    owed: true,
    turns: [ended],
    alsoDropped: ["other", "another"],
  },
  // The sender's thread gets a notice of the same kind, and can owe results itself.
  "dropped notice in another thread only": {
    owed: true,
    turns: [ended],
    dropped: { messageId: SELF, elsewhere: true },
  },
  "named by another kind of activity": {
    owed: true,
    turns: [ended],
    dropped: { messageId: SELF, kind: "provider.user-steer.accepted" },
  },
  "dropped, id stored as a number": {
    owed: false,
    id: "4711",
    turns: [ended],
    dropped: { messageId: 4711 },
  },
  // Stopped by the sender, or already reported.
  "stop accepted": { owed: false, turns: [ended], stopped: "accepted" },
  "stop rejected": { owed: true, turns: [ended], stopped: "rejected" },
  "result accepted": { owed: false, turns: [ended], reported: "accepted" },
  "result rejected": { owed: false, turns: [ended], reported: "rejected" },
  // Sessions.
  "no session": { owed: true, session: null, turns: [ended] },
  "session starting": { owed: false, session: "starting", turns: [ended] },
  "session running": { owed: false, session: "running", turns: [ended] },
  // Threads and messages that are never asked.
  "thread archived": { owed: false, turns: [ended], thread: { archived: true } },
  "thread deleted": { owed: false, turns: [ended], thread: { deleted: true } },
  "other project": { owed: false, turns: [ended], thread: { projectId: "other" } },
  "stale replyTo on a result": { owed: false, id: AGENT_PUSH_MESSAGE_PREFIX, turns: [ended] },
  "no replyTo": { owed: false, source: { kind: "agent", threadId: "requester" }, turns: [ended] },
  "null replyTo": { owed: false, source: { kind: "agent", replyTo: null }, turns: [ended] },
  "no source": { owed: false, source: null, turns: [ended] },
  "assistant message": { owed: false, role: "assistant", turns: [ended] },
  "with a reply path": {
    owed: true,
    source: {
      kind: "agent",
      threadId: "requester",
      replyTo: "requester",
      replyPath: ["requester", "root"],
    },
    turns: [ended],
  },
};

const names = Object.keys(cases);
const threadOf = (name: string) =>
  `t${String(names.length - names.indexOf(name)).padStart(3, "0")}`;
const requestOf = (name: string) => {
  const id = cases[name]!.id ?? "request:";
  return id.endsWith(":") ? `${id}${threadOf(name)}` : id;
};

const seed = Effect.gen(function* () {
  yield* runMigrations();
  const sql = yield* SqlClient.SqlClient;
  let sequence = 0;
  const message = (id: string, thread: string, role: string, at: string, source: unknown) =>
    sql`INSERT INTO projection_thread_messages
      (message_id, thread_id, role, text, is_streaming, created_at, updated_at, source_json)
      VALUES (${id}, ${thread}, ${role}, 'text', 0, ${at}, ${at},
        ${source === null ? null : encodeJson(source)})`;
  const activity = (thread: string, kind: string, payload: unknown) =>
    sql`INSERT INTO projection_thread_activities
      (activity_id, thread_id, tone, kind, summary, payload_json, created_at)
      VALUES (${`activity-${++sequence}`}, ${thread}, 'info', ${kind}, 's', ${encodeJson(payload)}, ${recent})`;
  const receipt = (id: string, thread: string, status: string) =>
    sql`INSERT INTO orchestration_command_receipts
      (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
      VALUES (${id}, 'thread', ${thread}, ${recent}, ${++sequence}, ${status})`;
  const turnStart = (thread: string, messageId: string) => {
    sequence++;
    return sql`INSERT INTO orchestration_events
      (sequence, event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
       command_id, actor_kind, payload_json, metadata_json)
      VALUES (${sequence}, ${`event-${sequence}`}, 'thread', ${thread}, ${sequence},
        'thread.turn-start-requested', ${recent}, ${`command-${sequence}`}, 'server',
        ${encodeJson({ messageId })}, '{}')`;
  };
  // Threads in the reverse order of their requests, so thread order is not request order.
  for (const name of names.toReversed()) {
    const { thread, session = "ready" } = cases[name]!;
    const id = threadOf(name);
    yield* sql`INSERT INTO projection_threads
      (thread_id, project_id, title, created_at, updated_at, archived_at, deleted_at)
      VALUES (${id}, ${thread?.projectId ?? project}, 'Agent', ${recent}, ${recent},
        ${thread?.archived ? recent : null}, ${thread?.deleted ? recent : null})`;
    if (session !== null)
      yield* sql`INSERT INTO projection_thread_sessions (thread_id, status, updated_at)
        VALUES (${id}, ${session}, ${recent})`;
  }
  for (const name of names) {
    const it = cases[name]!;
    const thread = threadOf(name);
    const request = requestOf(name);
    const self = (value: unknown) => (value === SELF ? request : value);
    yield* message(`earlier-${thread}`, thread, "user", recent, null);
    yield* message(
      request,
      thread,
      it.role ?? "user",
      it.createdAt ?? recent,
      it.source === undefined
        ? { kind: "agent", threadId: "requester", replyTo: "requester" }
        : it.source,
    );
    yield* message(`later-${thread}`, thread, "user", recent, null);
    if (it.laterStart === "before") yield* turnStart(thread, `later-${thread}`);
    if (it.started) yield* receipt(agentDeliveryStartId(request), thread, it.started);
    if (it.laterStart === "after") yield* turnStart(thread, `later-${thread}`);
    if (it.stopped) yield* receipt(agentStopId("requester", thread, request), thread, it.stopped);
    if (it.reported) yield* receipt(agentPushId(thread, request), "requester", it.reported);
    for (const turn of it.turns ?? [])
      yield* sql`INSERT INTO projection_turns
        (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
        VALUES (${thread}, ${turn.turnId}, ${turn.of ? `${turn.of}-${thread}` : request},
          ${turn.state}, ${recent}, '[]')`;
    if (it.failed)
      yield* activity(thread, "provider.turn.start.failed", {
        requestId: self((it.failed as { requestId: unknown }).requestId),
      });
    if (it.dropped)
      yield* activity(
        it.dropped.elsewhere ? threadOf("own turn completed") : thread,
        it.dropped.kind ?? "agent-send.dropped",
        {
          detail: "why",
          messageId: self(it.dropped.messageId),
        },
      );
    for (const messageId of it.alsoDropped ?? [])
      yield* activity(thread, "agent-send.dropped", { detail: "why", messageId });
  }
});

it.effect("owes exactly the requests the replaced statement did, in the same order", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    yield* seed;
    const sql = yield* SqlClient.SqlClient;
    const before = yield* replaced(sql);
    // Each case must decide a row of the replaced statement by itself.
    const owed = new Set(before.map((row) => row.requestId));
    assert.deepStrictEqual(
      Object.fromEntries(names.map((name) => [name, owed.has(requestOf(name))])),
      Object.fromEntries(names.map((name) => [name, cases[name]!.owed])),
    );
    assert.deepStrictEqual(
      before.map((row) => row.requestId),
      names.filter((name) => cases[name]!.owed).map(requestOf),
    );
    const after = yield* makeAgentPushQueries(sql).listOwedResults(project);
    assert.deepStrictEqual(
      after.map((row) => ({ ...row, replyPath: row.replyPath && encodeJson(row.replyPath) })),
      before.map((row) => ({ ...row })) as never,
    );
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
