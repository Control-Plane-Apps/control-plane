/**
 * The record of accepted turn starts without an outcome, and what a server does
 * with the ones an exited server left behind. Fork-owned.
 *
 * Between its commit and the provider, a message waits only in memory: behind
 * a session start, a compaction, a rotation or the thread's own queue. Events do
 * not replay, so a killed process forgets it. Each start therefore keeps one row
 * from the commit until its outcome:
 * - the engine writes it in the transaction that accepts the start, and removes
 *   it in the one that records its turn, its steer receipt or its failure;
 * - the command reactor stamps `handed_over_at` right before the provider call,
 *   and notes the turn the provider answered with.
 *
 * So a row without a stamp proves the provider never saw the message, and it can
 * be sent under its own id. A stamped one may have arrived. It is reported, never
 * repeated. A release that does not know the table proves nothing about its own
 * sends. `last_sequence` follows every event this release writes, so an event it
 * did not write breaks the chain for good and the row is only ever reported.
 *
 * A linked home from before this record tells its sender that a message did not
 * arrive when it gets no answer, and never asks again. Its start is `unanswered`
 * until right before the answer goes out, and after a restart such a one is not
 * sent. If that home had it in a queue, it finds the failure in the thread's turns.
 *
 * This holds for a killed or crashed process. A power failure or a kernel crash
 * can take the last commits with it: a message together with its row, or a stamp
 * alone, and then a message may be sent twice. Syncing each write would close
 * that, but it blocks the main thread for milliseconds per message.
 */
import {
  AGENT_PUSH_MESSAGE_PREFIX,
  CommandId,
  EventId,
  MessageId,
  ThreadId,
  ThreadTurnStartRequestedPayload,
  type OrchestrationEvent,
  type OrchestrationAgentMessageSource,
  type OrchestrationMessageSource,
  type ProviderInstanceId,
  type RuntimeMode,
} from "@cp/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type * as Statement from "effect/unstable/sql/Statement";

import type { ProjectionThreadMessageRepositoryShape } from "../persistence/Services/ProjectionThreadMessages.ts";
import {
  AGENT_DELIVERY_RETRY_PREFIX,
  AGENT_FIRST_MESSAGE_PREFIX,
  AGENT_SEND_MESSAGE_PREFIX,
  AGENT_STOP_PREFIX,
  MANAGER_PHASE_PREFIX,
  REQUEST_JOINED_KIND,
  agentSendId,
} from "./agentProtocol.ts";
import { instructionBlock, managerTurnUndone } from "./coordinatorInstruction.ts";
import { resumingTurn } from "./projectQuestions.ts";
import { ENDED_BY_RESTART } from "./restartStop.ts";
import type { OrchestrationEngineShape } from "./Services/OrchestrationEngine.ts";

/** A message that takes the server down on every start is given up after this many resends. */
const MAX_RESENDS = 3;

/** After this long a message is reported instead: what it asked for may no longer apply. */
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;

/** Keeps the rows in step with an event, inside the transaction that commits it. */
export const recordWaitingStart = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  event: OrchestrationEvent,
  options: { readonly resendsWaitingStart: boolean; readonly unansweredStart: boolean },
) {
  const resent = options.resendsWaitingStart;
  // Retention may drop an event in between, hence no strict equality.
  yield* sql`UPDATE waiting_turn_starts SET last_sequence = ${event.sequence}
    WHERE last_sequence >= (
      SELECT COALESCE(MAX(sequence), 0) FROM orchestration_events WHERE sequence < ${event.sequence}
    )`;
  if (event.type === "thread.turn-start-requested") {
    const now = DateTime.formatIso(yield* DateTime.now);
    // A start that is requested again keeps its place in the thread's order.
    yield* sql`INSERT INTO waiting_turn_starts
        (thread_id, message_id, sequence, position, last_sequence, accepted_at, unanswered)
      VALUES (${event.payload.threadId}, ${event.payload.messageId}, ${event.sequence},
        ${event.sequence}, ${event.sequence}, ${now}, ${options.unansweredStart ? 1 : 0})
      ON CONFLICT (thread_id, message_id) DO UPDATE SET sequence = excluded.sequence,
        last_sequence = excluded.last_sequence, handed_over_at = NULL, accepted_turn = NULL,
        accepted_at = ${resent ? sql`accepted_at` : now}, attempts = attempts + ${resent ? 1 : 0}`;
    return;
  }
  if (event.type === "thread.session-set") {
    const { threadId, session } = event.payload;
    if (session.status === "running" && session.activeTurnId !== null)
      // A turn can adopt a message that still waits. Only a stamp says it was sent.
      yield* sql`DELETE FROM waiting_turn_starts
        WHERE thread_id = ${threadId} AND handed_over_at IS NOT NULL
          AND (accepted_turn = ${session.activeTurnId} OR message_id = (
            SELECT pending_message_id FROM projection_turns
            WHERE thread_id = ${threadId} AND turn_id = ${session.activeTurnId}))`;
    else if (
      session.status === "error" ||
      session.status === "stopped" ||
      session.status === "interrupted"
    )
      yield* sql`DELETE FROM waiting_turn_starts
        WHERE thread_id = ${threadId} AND accepted_turn IS NOT NULL`;
    return;
  }
  if (event.type !== "thread.activity-appended") return;
  const { kind, payload } = event.payload.activity;
  if (!OUTCOMES.has(kind)) return;
  const about = payload as { readonly requestId?: unknown; readonly messageId?: unknown } | null;
  const messageId = about?.requestId ?? about?.messageId;
  if (typeof messageId === "string")
    yield* removeWaitingStart(sql, event.payload.threadId, messageId);
});

const OUTCOMES = new Set([
  "provider.turn.start.failed",
  "agent-send.dropped",
  "provider.user-steer.accepted",
  "context-compaction",
  REQUEST_JOINED_KIND,
]);

/** The message has its outcome, or nothing will send it any more. */
export const removeWaitingStart = (sql: SqlClient.SqlClient, threadId: string, messageId: string) =>
  sql`DELETE FROM waiting_turn_starts WHERE thread_id = ${threadId} AND message_id = ${messageId}`.pipe(
    Effect.asVoid,
  );

/** Call right before the answer to the home that sent this goes out. */
export const markAnswered = (sql: SqlClient.SqlClient, threadId: string, messageId: string) =>
  sql`UPDATE waiting_turn_starts SET unanswered = 0
    WHERE thread_id = ${threadId} AND message_id = ${messageId}`.pipe(Effect.asVoid);

/**
 * Whether a home that never looks a start up may have sent this one directly. It then
 * reports a missing answer at once. It keeps what it queues first, and sends that again or
 * waits for its turn: a result, a peer message and a user's decision, whose id is a bare digest.
 */
export const mayBeReportedByHome = (threadId: string, messageId: string) => {
  const prefix = `cp-remote-send:${threadId}:`;
  return (
    messageId.startsWith(prefix) &&
    !/^(result:|peer:(?!reply:)|[0-9a-f]{64}$)/.test(messageId.slice(prefix.length))
  );
};

/**
 * What the home of a linked agent does about this message. It `waits` until the thread shows
 * an outcome, with everything it has queued behind it, and `tells` the sender if that is
 * owed a result. Null if no home waits. Only the message shows this: its sender can be
 * another agent of that home on this machine, or a coordinator that moved away and left its
 * old thread here. A home's messages never say `replyTo`, and a first message from here does.
 */
export const homeRole = (threadId: string, messageId: string, replyTo: string | null) => {
  if (messageId.startsWith(AGENT_FIRST_MESSAGE_PREFIX)) return replyTo === null ? "tells" : null;
  const prefix = `cp-remote-send:${threadId}:`;
  if (!messageId.startsWith(prefix)) return null;
  const id = messageId.slice(prefix.length);
  // A reply joins the turn of an earlier request, and the home waits for that one.
  if (/^(peer:)?reply:/.test(id)) return null;
  // Between linked agents, and for an answer to one, no result is owed.
  return id.startsWith(`peer:${agentSendId(threadId, "peer:")}`) ? "waits" : "tells";
};

/**
 * Call right before anything that may give the message to a provider. If this
 * fails, the message must not be sent: a restart would send it again.
 */
export const markHandedOver = (
  sql: SqlClient.SqlClient,
  threadId: string,
  messageId: string,
  sequence: number,
) =>
  DateTime.now.pipe(
    Effect.flatMap(
      (now) =>
        sql`UPDATE waiting_turn_starts SET handed_over_at = ${DateTime.formatIso(now)}
        WHERE thread_id = ${threadId} AND message_id = ${messageId} AND sequence = ${sequence}`,
    ),
    Effect.asVoid,
  );

/**
 * The provider answered with a turn. The row stays until that turn is recorded:
 * until then nothing else shows that the message arrived.
 */
export const markAccepted = (
  sql: SqlClient.SqlClient,
  start: { readonly threadId: string; readonly messageId: string; readonly sequence: number },
  turnId: string,
  /** A receipt for this message follows, and it removes the row. */
  receiptFollows: boolean,
) =>
  Effect.gen(function* () {
    const own = sql`thread_id = ${start.threadId} AND message_id = ${start.messageId}
      AND sequence = ${start.sequence}`;
    yield* sql`UPDATE waiting_turn_starts SET accepted_turn = ${turnId} WHERE ${own}`;
    // A turn takes its message when it starts to run. One that still waits then joined
    // a turn that was running, so none will ever take it. It must not hold up others.
    yield* sql`DELETE FROM projection_turns WHERE thread_id = ${start.threadId}
      AND turn_id IS NULL AND state = 'pending' AND checkpoint_turn_count IS NULL
      AND pending_message_id = ${start.messageId}
      AND EXISTS (SELECT 1 FROM waiting_turn_starts WHERE ${own})
      AND EXISTS (SELECT 1 FROM projection_turns ran
        WHERE ran.thread_id = ${start.threadId} AND ran.turn_id = ${turnId}
          AND (ran.state <> 'running' OR EXISTS (SELECT 1 FROM projection_thread_sessions s
            WHERE s.thread_id = ran.thread_id AND s.status = 'running'
              AND s.active_turn_id = ran.turn_id)))`;
    if (receiptFollows) return;
    yield* sql`DELETE FROM waiting_turn_starts WHERE ${own} AND EXISTS (
      SELECT 1 FROM projection_turns WHERE thread_id = ${start.threadId} AND turn_id = ${turnId})`;
  });

/**
 * Whether nothing will start this message any more: its outcome is known, or the provider
 * took it and no turn followed. Only for one that has waited long in an idle thread.
 */
export const isAbandonedStart = (sql: SqlClient.SqlClient, threadId: string, messageId: string) =>
  sql`SELECT 1 FROM waiting_turn_starts WHERE thread_id = ${threadId}
    AND message_id = ${messageId} AND accepted_turn IS NULL`.pipe(
    Effect.map((rows) => rows.length === 0),
  );

interface WaitingRow {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly sequence: number;
  readonly position: number;
  readonly lastSequence: number;
  readonly handedOverAt: string | null;
  readonly acceptedAt: string;
  readonly acceptedTurn: string | null;
  readonly attempts: number;
  readonly unanswered: number;
  /** Another release wrote events since, so nothing here proves what became of the message. */
  readonly foreign: number;
  /** The start as it was requested. */
  readonly start: string | null;
  /** The command that first asked for the start. */
  readonly requestedBy: string | null;
  readonly title: string;
  readonly deletedAt: string | null;
  readonly archivedAt: string | null;
  readonly settledAt: string | null;
  readonly needsUser: number;
  readonly projectId: string | null;
  readonly projectClosed: number;
  readonly coordinatorId: ThreadId | null;
  readonly sessionStatus: string | null;
  readonly activeTurnId: string | null;
  readonly providerName: string | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly runtimeMode: RuntimeMode | null;
  readonly retried: number;
}

/** Set once startup has prepared the thread's interrupted turn, until it asks to continue it. */
const preparedTurn = (sql: SqlClient.SqlClient, threadId: Statement.Fragment) => sql`
  SELECT 1 FROM provider_session_runtime r
  JOIN projection_threads owner ON owner.thread_id = r.thread_id
  WHERE r.thread_id = ${threadId} AND r.status = 'starting'
    AND json_extract(r.runtime_payload_json, '$.continueAfterServerUpdatePrepared') = 1
    AND NOT EXISTS (
      SELECT 1 FROM provider_restart_attempts tried
      WHERE tried.thread_id = r.thread_id AND tried.thread_created_at = owner.created_at
        AND tried.previous_turn
          = json_extract(r.runtime_payload_json, '$.continueAfterServerUpdate')
    )`;

/** Only messages without an outcome have a row, so this reads a handful of threads by key. */
const listWaitingStarts = (sql: SqlClient.SqlClient) =>
  sql<WaitingRow>`
    SELECT w.thread_id AS "threadId", w.message_id AS "messageId", w.sequence, w.position,
      w.last_sequence AS "lastSequence",
      w.handed_over_at AS "handedOverAt", w.accepted_at AS "acceptedAt",
      w.accepted_turn AS "acceptedTurn", w.attempts, w.unanswered,
      w.last_sequence < (SELECT MAX(sequence) FROM orchestration_events) AS "foreign",
      e.payload_json AS start, first.command_id AS "requestedBy",
      COALESCE(t.title, '') AS title, t.deleted_at AS "deletedAt",
      t.archived_at AS "archivedAt", t.settled_at AS "settledAt",
      COALESCE(t.pending_approval_count > 0 OR t.pending_user_input_count > 0, 0) AS "needsUser",
      t.project_id AS "projectId",
      p.deleted_at IS NOT NULL OR json_extract(p.assistant_json, '$.archivedAt') IS NOT NULL
        AS "projectClosed",
      json_extract(p.assistant_json, '$.coordinatorThreadId') AS "coordinatorId",
      s.status AS "sessionStatus", s.active_turn_id AS "activeTurnId",
      s.provider_name AS "providerName", s.provider_instance_id AS "providerInstanceId",
      COALESCE(s.runtime_mode, t.runtime_mode) AS "runtimeMode",
      EXISTS (
        SELECT 1 FROM orchestration_command_receipts retry
        WHERE retry.command_id = ${AGENT_DELIVERY_RETRY_PREFIX} || w.message_id
      ) AS retried
    FROM waiting_turn_starts w
    LEFT JOIN projection_threads t ON t.thread_id = w.thread_id
    LEFT JOIN projection_projects p ON p.project_id = t.project_id
    LEFT JOIN projection_thread_sessions s ON s.thread_id = w.thread_id
    LEFT JOIN orchestration_events e ON e.sequence = w.sequence
    LEFT JOIN orchestration_events first ON first.sequence = w.position
    ORDER BY w.position
  `;

/** Stops an agent or the server itself asked for. The user's own Stop has a client's id. */
const STOPS_NOT_BY_THE_USER = [
  AGENT_STOP_PREFIX,
  "mcp-agent-stop:",
  "mcp-agent-session-stop:",
  "cp-remote-stop:",
  "cp-remote-session-stop:",
  "session-stop-for-archive:",
  "assistant-home:yield-interrupt:",
];

/** Who stopped the thread after this message was accepted, or null. */
const stoppedBy = (sql: SqlClient.SqlClient, row: WaitingRow) =>
  sql<{ commandId: string | null }>`
    SELECT command_id AS "commandId" FROM orchestration_events
    WHERE aggregate_kind = 'thread' AND stream_id = ${row.threadId}
      AND event_type IN ('thread.session-stop-requested', 'thread.turn-interrupt-requested')
      AND sequence > ${row.sequence}
      -- An interrupt that names a turn is about that turn alone.
      AND (event_type = 'thread.session-stop-requested'
        OR json_extract(payload_json, '$.turnId') IS NULL)
      -- Settling and moving a thread also stop its session. Neither is a Stop.
      AND (command_id GLOB 'session-stop-for-settle:*'
        OR command_id GLOB 'cp-handoff-stop:*') IS NOT 1`.pipe(
    Effect.map((stops) =>
      stops.length === 0
        ? null
        : stops.every(({ commandId }) =>
              STOPS_NOT_BY_THE_USER.some((prefix) => commandId?.startsWith(prefix)),
            )
          ? ("agent" as const)
          : ("user" as const),
    ),
  );

/** Whether the thread's own history already shows what became of the message. */
const isConcluded = (sql: SqlClient.SqlClient, row: WaitingRow) =>
  sql`
    SELECT 1 FROM projection_turns
    WHERE thread_id = ${row.threadId} AND turn_id IS NOT NULL
      AND (turn_id = ${row.acceptedTurn} OR (pending_message_id = ${row.messageId}
        -- A turn also adopts the message that waited when it began. This release
        -- saw that turn begin and still had not sent the message.
        AND NOT (${row.handedOverAt === null ? 1 : 0} AND EXISTS (
          SELECT 1 FROM orchestration_events began
          WHERE began.aggregate_kind = 'thread' AND began.stream_id = ${row.threadId}
            AND began.sequence > ${row.position} AND began.sequence <= ${row.lastSequence}
            AND began.event_type = 'thread.session-set'
            AND json_extract(began.payload_json, '$.session.activeTurnId')
              = projection_turns.turn_id
        ))))
    UNION ALL
    SELECT 1 FROM projection_thread_activities
    WHERE thread_id = ${row.threadId}
      AND kind IN ('provider.user-steer.accepted', 'agent-send.dropped', 'context-compaction')
      AND COALESCE(json_extract(payload_json, '$.requestId'),
        json_extract(payload_json, '$.messageId')) = ${row.messageId}
    UNION ALL
    -- The sender already has its result.
    SELECT 1 FROM orchestration_command_receipts
    WHERE command_id = ${AGENT_PUSH_MESSAGE_PREFIX} || ${row.threadId} || ':' || ${row.messageId}
      AND status = 'accepted'
    UNION ALL
    -- A retry reuses the id, so only a failure after this start counts.
    SELECT 1 FROM orchestration_events
    WHERE aggregate_kind = 'thread' AND stream_id = ${row.threadId}
      AND event_type = 'thread.activity-appended' AND json_valid(payload_json)
      AND json_extract(payload_json, '$.activity.kind') = 'provider.turn.start.failed'
      AND json_extract(payload_json, '$.activity.payload.requestId') = ${row.messageId}
      AND sequence > ${row.sequence}
    LIMIT 1`.pipe(Effect.map((found) => found.length > 0));

/**
 * Whether the agent ran a message that was sent after this one. A message that
 * waited behind a compaction is requested a second time, so its first request
 * decides which of the two came later.
 */
const isOvertaken = (sql: SqlClient.SqlClient, row: WaitingRow) =>
  sql`
    SELECT 1 FROM orchestration_events later
    WHERE later.aggregate_kind = 'thread' AND later.stream_id = ${row.threadId}
      AND later.event_type = 'thread.turn-start-requested' AND later.sequence > ${row.position}
      -- IN, not a join: SQLite then reads the thread's turns once.
      AND json_extract(later.payload_json, '$.messageId') IN (
        SELECT ran.pending_message_id FROM projection_turns ran
        WHERE ran.thread_id = ${row.threadId} AND ran.turn_id IS NOT NULL
          AND ran.pending_message_id <> ${row.messageId}
      )
      AND json_extract(later.payload_json, '$.messageId') NOT IN (
        SELECT message_id FROM waiting_turn_starts
        WHERE thread_id = ${row.threadId} AND handed_over_at IS NULL
      )
      AND json_extract(later.payload_json, '$.messageId') NOT IN (
        SELECT json_extract(earlier.payload_json, '$.messageId') FROM orchestration_events earlier
        WHERE earlier.aggregate_kind = 'thread' AND earlier.stream_id = ${row.threadId}
          AND earlier.event_type = 'thread.turn-start-requested'
          AND earlier.sequence < ${row.position}
      )
    LIMIT 1`.pipe(Effect.map((found) => found.length > 0));

const decodeStart = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ThreadTurnStartRequestedPayload),
);

/**
 * The claim of the turn that sent this, whether it was sent at once or queued:
 * a coordinator's `instruction`, or an `answer`, which is also anything a manager sent.
 */
const sendingClaim = (row: WaitingRow, kind: "instruction" | "answer") => {
  const prefix = `cp-managed-send:${kind}-`;
  const queued = `${AGENT_SEND_MESSAGE_PREFIX}${row.threadId}:managed-v2:`;
  const command = row.messageId.startsWith(queued)
    ? row.messageId.slice(queued.length)
    : row.requestedBy;
  return command?.startsWith(prefix) ? command.slice(prefix.length) : null;
};

export interface WaitingMessage {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly source: OrchestrationMessageSource | null;
  readonly text: string;
}

interface Deps {
  readonly sql: SqlClient.SqlClient;
  readonly engine: OrchestrationEngineShape;
  readonly messages: Pick<ProjectionThreadMessageRepositoryShape, "getByMessageId">;
  /** Tells a manager on another machine what became of it. False if that is not possible. */
  readonly tellLinkedManager: (request: LostRequest) => Effect.Effect<boolean>;
  /** This one start alone, in a server that already runs: its provider took it and ran nothing. */
  readonly only?: { readonly threadId: ThreadId; readonly messageId: MessageId } | undefined;
}

/** A message of a manager on another machine that gets no result from its agent here. */
export interface LostRequest {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectId: string | null;
  readonly coordinatorId: ThreadId | null;
  readonly messageId: MessageId;
  readonly source: OrchestrationAgentMessageSource;
  readonly text: string;
  readonly detail: string;
}

/** Starts by the thread they wait for, as `sequence`. A start requested again gets a new one. */
export type DeferredStarts = Map<ThreadId, ReadonlySet<number>>;

const makeRecovery = ({ sql, engine, messages, tellLinkedManager, only }: Deps) => {
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const append = (input: {
    readonly id: string;
    readonly threadId: ThreadId;
    readonly kind: string;
    readonly summary: string;
    readonly payload: Record<string, unknown>;
  }) =>
    Effect.gen(function* () {
      const createdAt = yield* nowIso;
      yield* engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(input.id),
        threadId: input.threadId,
        activity: {
          id: EventId.make(input.id),
          turnId: null,
          createdAt,
          tone: "error",
          kind: input.kind,
          summary: input.summary,
          payload: input.payload,
        },
        createdAt,
      });
    });

  /**
   * The thread that hears about a message whose sender gets no result back. A
   * sender that asked for one gets it, unless the agent is gone from its lists.
   * The coordinator stands in for a sender that is gone or cannot be reached.
   */
  const noticeThread = (row: WaitingRow, source: OrchestrationMessageSource | null) =>
    Effect.gen(function* () {
      if (source?.kind !== "agent" || source.scheduleId) return null;
      if (row.messageId.startsWith(AGENT_PUSH_MESSAGE_PREFIX)) return null;
      const closed = row.archivedAt !== null || row.deletedAt !== null;
      if (source.replyTo && !closed) return null;
      const sender = source.replyTo ?? source.threadId ?? null;
      const [local] = yield* sql<{ id: ThreadId; isSender: number }>`
        SELECT thread_id AS id, thread_id = ${sender} AS "isSender" FROM projection_threads
        WHERE thread_id IN (${sender}, ${row.coordinatorId})
          AND thread_id <> ${row.threadId} AND deleted_at IS NULL AND archived_at IS NULL
          -- A Project that moves or has moved takes no more writes here.
          AND project_id NOT IN (SELECT project_id FROM project_move_fences)
        ORDER BY thread_id = ${sender} DESC LIMIT 1`;
      if (!local) return null;
      const route = local.isSender ? "To" : `From "${source.threadTitle ?? "another agent"}" to`;
      return { threadId: local.id, route: `${route} "${row.title}"` };
    });

  /** Without an error, the session waits for the message that was just sent again. */
  const setSession = Effect.fnUntraced(function* (
    row: WaitingRow,
    lastError: string | null,
    waiting: "starting" | "ready" = "starting",
  ) {
    const { threadId } = row;
    const createdAt = yield* nowIso;
    yield* engine.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make(
        `${lastError === null ? "cp-waiting-starting" : "cp-waiting-session"}:${row.sequence}`,
      ),
      threadId,
      session: {
        threadId,
        status: lastError === null ? waiting : "error",
        providerName: row.providerName,
        ...(row.providerInstanceId ? { providerInstanceId: row.providerInstanceId } : {}),
        runtimeMode: row.runtimeMode ?? "full-access",
        activeTurnId: null,
        lastError,
        updatedAt: createdAt,
      },
      createdAt,
    });
  });

  /** The report on an earlier message whose home still waits, because it left the session to this one. */
  const hiddenDetail = (row: WaitingRow) =>
    sql<{ messageId: MessageId; replyTo: string | null; detail: string; sequence: number }>`
      SELECT m.message_id AS "messageId", json_extract(m.source_json, '$.replyTo') AS "replyTo",
        json_extract(f.payload_json, '$.detail') AS detail, e.sequence FROM projection_thread_activities f
      JOIN projection_thread_messages m
        ON m.message_id = json_extract(f.payload_json, '$.requestId') AND m.thread_id = f.thread_id
      JOIN orchestration_events e
        ON e.sequence = CAST(substr(f.activity_id, length('cp-waiting-failed:') + 1) AS INTEGER)
      WHERE f.thread_id = ${row.threadId} AND f.kind = 'provider.turn.start.failed'
        AND f.activity_id GLOB 'cp-waiting-failed:*'
      ORDER BY e.sequence DESC`.pipe(
      Effect.map((reported) =>
        reported.find((earlier) => homeRole(row.threadId, earlier.messageId, earlier.replyTo)),
      ),
      Effect.flatMap((earlier) =>
        earlier
          ? Effect.map(
              isOvertaken(sql, {
                ...row,
                messageId: earlier.messageId,
                position: earlier.sequence,
              }),
              (overtaken) => (overtaken ? null : earlier.detail),
            )
          : Effect.succeed(null),
      ),
    );

  /**
   * Whether the thread is idle and stays so. A turn that runs, resumes or came later
   * tells the home as well, and so does a message that is about to be sent.
   */
  const staysIdle = (row: WaitingRow) =>
    sql`
      SELECT 1 FROM projection_threads t
      LEFT JOIN projection_thread_sessions s ON s.thread_id = t.thread_id
      WHERE t.thread_id = ${row.threadId} AND t.archived_at IS NULL AND t.settled_at IS NULL
        AND COALESCE(s.status, 'idle') IN ('idle', 'ready') AND s.active_turn_id IS NULL
        AND NOT EXISTS (${preparedTurn(sql, sql`t.thread_id`)})
        AND NOT EXISTS (
          SELECT 1 FROM waiting_turn_starts w
          WHERE w.thread_id = t.thread_id AND w.message_id <> ${row.messageId}
            AND w.handed_over_at IS NULL
            AND w.last_sequence >= (SELECT MAX(sequence) FROM orchestration_events))`.pipe(
      Effect.flatMap((idle) =>
        idle.length === 0
          ? Effect.succeed(false)
          : Effect.map(isOvertaken(sql, row), (overtaken) => !overtaken),
      ),
    );

  /**
   * Records the one outcome. That removes the row in its own commit, so it comes
   * last. Every id is fixed, so a restart in between repeats nothing.
   */
  const report = (
    row: WaitingRow,
    source: OrchestrationMessageSource | null,
    text: string,
    /** Why it was not sent. Null when it may have been. */
    reason: string | null,
  ) =>
    Effect.gen(function* () {
      const fromUser = source?.kind !== "agent";
      const unconfirmed = reason === null;
      const summary = !unconfirmed
        ? "Message was not sent after a restart"
        : row.foreign || only
          ? "Message may not have been sent"
          : "Message interrupted by restart";
      const detail = !unconfirmed
        ? `Control Plane restarted before this message was sent. ${reason} It was not sent. Send it again if it still applies.`
        : `${
            row.foreign
              ? "Another version of Control Plane ran while this message waited, so it may or may not have been sent."
              : only
                ? "The provider accepted this message but started no turn for it, so it may or may not have arrived."
                : fromUser
                  ? "Control Plane restarted before this message was confirmed as started."
                  : "Control Plane restarted while this message was being handed to the agent, so it may have arrived."
          } It was not sent again. ${
            fromUser
              ? "Check the conversation, then send it again if needed."
              : "Check what the agent did before sending it again."
          }`;
      const closed = row.archivedAt !== null || row.deletedAt !== null;
      const sender = source?.kind === "agent" && !source.scheduleId ? source : null;
      const owesResult = sender?.replyTo !== undefined;
      const home = sender && homeRole(row.threadId, row.messageId, sender.replyTo ?? null);
      // The home that sent an unanswered message reports it itself.
      const toldByHome = home === "tells" || row.unanswered;
      const managerTold =
        !toldByHome &&
        sender &&
        (owesResult ? closed : !row.messageId.startsWith(AGENT_PUSH_MESSAGE_PREFIX))
          ? yield* tellLinkedManager({ ...row, source: sender, text, detail })
          : false;
      const listener = managerTold || toldByHome ? null : yield* noticeThread(row, source);
      if (listener !== null)
        yield* append({
          id: `cp-waiting-notice:${row.sequence}`,
          threadId: listener.threadId,
          kind: "agent-send.dropped",
          summary: `${unconfirmed ? "Message may not have arrived" : "Message was not sent"}: ${row.title}`,
          payload: { messageId: row.messageId, detail: `${detail}\n\n${listener.route}: ${text}` },
        });
      if (row.deletedAt !== null)
        return yield* removeWaitingStart(sql, row.threadId, row.messageId);
      if (owesResult && (managerTold || listener !== null))
        // A failure would become a second result once the agent is unarchived.
        return yield* append({
          id: `cp-stopped-start:waiting:${row.sequence}`,
          threadId: row.threadId,
          kind: "agent-send.dropped",
          summary,
          payload: { messageId: row.messageId, requestId: row.messageId, detail },
        });
      // A home reads a failed start from the session. This comes first, because the
      // failure removes the row that a restart would go by.
      const toHome = home ? detail : yield* hiddenDetail(row);
      if (toHome !== null && (yield* staysIdle(row))) yield* setSession(row, toHome);
      yield* append({
        id: `cp-waiting-failed:${row.sequence}`,
        threadId: row.threadId,
        kind: "provider.turn.start.failed",
        summary,
        payload: {
          requestId: row.messageId,
          detail,
          ...(row.unanswered ? { unanswered: true } : {}),
          // An older home believes a failed start of an agent with a required model only
          // with this. It passes on the detail, which says if the message may have arrived.
          ...(home && !row.unanswered && sender?.requiredModel ? { refusedBeforeSend: true } : {}),
          // Bars the automatic second attempt that a failed result otherwise gets.
          ...(unconfirmed && row.messageId.startsWith(AGENT_PUSH_MESSAGE_PREFIX)
            ? { resultDelivery: "uncertain" }
            : {}),
        },
      });
    });

  const getMessage = (row: WaitingRow) =>
    messages
      .getByMessageId({ messageId: row.messageId })
      .pipe(
        Effect.map((message) =>
          Option.getOrNull(Option.filter(message, (found) => found.role === "user")),
        ),
      );

  /** A message that may have been sent already: by this release, or by another one. */
  const mayHaveBeenSent = (row: WaitingRow) => row.handedOverAt !== null || row.foreign === 1;

  /** Reports such a message, unless its outcome shows elsewhere. */
  const reportUnconfirmed = Effect.fnUntraced(function* (row: WaitingRow) {
    const message = yield* getMessage(row);
    const settledElsewhere =
      message === null ||
      ((row.foreign === 1 || row.acceptedTurn !== null) && (yield* isConcluded(sql, row))) ||
      (row.acceptedTurn !== null && (yield* isOvertaken(sql, row))) ||
      // The user stopped their own message. That is not news to them.
      (message.source?.kind !== "agent" && (yield* stoppedBy(sql, row)) === "user");
    if (settledElsewhere) return yield* removeWaitingStart(sql, row.threadId, row.messageId);
    yield* report(row, message.source ?? null, message.text, null);
  });

  /** One message that cannot be recovered keeps its row and never holds up the rest. */
  const isolated =
    (row: WaitingRow) =>
    <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("waiting message not recovered", {
                threadId: row.threadId,
                messageId: row.messageId,
                cause: Cause.pretty(cause),
              }),
        ),
      );

  return {
    nowIso,
    append,
    setSession,
    report,
    getMessage,
    mayHaveBeenSent,
    reportUnconfirmed,
    isolated,
  };
};

/**
 * Cold startup only, before interrupted turns are continued: a message that may
 * have reached the provider holds the thread's one pending slot, and a turn is
 * not continued while an unexplained start holds it. With `only`, also in a running server.
 */
export const reportUnconfirmedStarts = Effect.fn("reportUnconfirmedStarts")(function* (
  deps: Deps & { readonly live: ReadonlySet<string> },
) {
  const recovery = makeRecovery(deps);
  for (const row of yield* listWaitingStarts(deps.sql))
    if (
      deps.only
        ? row.threadId === deps.only.threadId && row.messageId === deps.only.messageId
        : !deps.live.has(row.threadId) && recovery.mayHaveBeenSent(row)
    )
      yield* recovery.reportUnconfirmed(row).pipe(recovery.isolated(row));
});

/**
 * At cold startup this runs after orphaned sessions are settled, and before the
 * server accepts commands or its reactors run, so nothing can pass a waiting
 * message. Messages to a thread that is about to continue its interrupted turn
 * are returned instead: sent now, they would cancel that turn or be taken for its
 * prompt. So is an instruction whose sender is about to continue the turn that sent
 * it: whether it still counts shows only then. The caller passes them in as `deferred`
 * once the turn runs or has failed, and keeps what comes back for the other thread.
 *
 * The engine refuses both a send and a report while a Project is being moved, so
 * such a row stays for the next start.
 */
export const recoverWaitingStarts = Effect.fn("recoverWaitingStarts")(function* <E>(
  deps: Deps & {
    /** Threads with a provider session in this process keep their messages. */
    readonly live: ReadonlySet<string>;
    readonly deferred?: {
      readonly threadId: ThreadId;
      readonly starts: ReadonlySet<number>;
      /** The last resume attempt of earlier server runs. */
      readonly earlierAttempts: number;
    };
    /** Whether the sender may no longer give this agent work. */
    readonly obsolete: (message: WaitingMessage) => Effect.Effect<boolean, E>;
  },
) {
  const { sql, engine, deferred } = deps;
  const {
    nowIso,
    append,
    setSession,
    report,
    getMessage,
    mayHaveBeenSent,
    reportUnconfirmed,
    isolated,
  } = makeRecovery(deps);
  const settled = new Set<ThreadId>();

  /** Why a message that was never sent must not be sent now, or null. */
  const heldBack = Effect.fnUntraced(function* (
    row: WaitingRow,
    source: OrchestrationMessageSource | null,
    stopped: "agent" | "user" | null,
    text: string,
  ) {
    if (row.messageId.startsWith(MANAGER_PHASE_PREFIX))
      return "An approved phase is only ever sent once. Its manager has to assign it again.";
    if (row.deletedAt !== null) return "The agent was deleted while this message waited.";
    if (row.unanswered) return "The machine that sent it was not told yet that it had arrived.";
    if (stopped !== null)
      return source?.kind !== "agent" && stopped === "agent"
        ? "The agent was stopped, but not by you, while this message waited."
        : "The agent was stopped while this message waited.";
    if (row.projectClosed || row.archivedAt !== null)
      return "The agent was archived while this message waited.";
    if (row.settledAt !== null) return "The agent was settled while this message waited.";
    if (row.needsUser) return "The agent is waiting for an approval or an answer from the user.";
    if (DateTime.toEpochMillis(yield* DateTime.now) - Date.parse(row.acceptedAt) > MAX_WAIT_MS)
      return "It waited for more than a day.";
    if (row.attempts >= MAX_RESENDS)
      return `The server stopped ${row.attempts + 1} times before it could send this message.`;
    if (yield* isOvertaken(sql, row)) return "The agent already worked on a later message.";
    if (source?.kind === "agent") {
      const sender = source.threadId ?? "";
      const claim = sendingClaim(row, "instruction");
      const block = claim && (yield* instructionBlock(sql, claim, sender, row.threadId, true));
      if (block) return block;
      const own = sendingClaim(row, "answer");
      const undone = own && (yield* managerTurnUndone(sql, own, sender));
      if (undone) return undone.detail;
    }
    const { threadId, messageId } = row;
    return (yield* deps.obsolete({ threadId, messageId, source, text }))
      ? "Its sender no longer manages this agent."
      : null;
  });

  const recover = Effect.fnUntraced(function* (row: WaitingRow) {
    const { threadId, messageId } = row;
    const message = yield* getMessage(row);
    if (row.start === null || message === null)
      return yield* removeWaitingStart(sql, threadId, messageId);
    const source = message.source ?? null;
    const stopped = yield* stoppedBy(sql, row);
    // A result has its own retry, which takes the whole batch and checks every
    // hold again. It gets one, so only a second interruption is handled here.
    if (messageId.startsWith(AGENT_PUSH_MESSAGE_PREFIX) && !row.retried && row.deletedAt === null)
      return yield* append({
        id: `cp-waiting-failed:${row.sequence}`,
        threadId,
        kind: "provider.turn.start.failed",
        summary: "Agent result delivery interrupted by restart",
        payload: {
          requestId: messageId,
          detail: "The server exited before it sent this result. It is sent again.",
        },
      });
    const reason = yield* heldBack(row, source, stopped, message.text);
    if (reason !== null) {
      // A home reads from the session that a start failed. A Stop stays a Stop.
      if (row.unanswered && !deferred && stopped === null && row.settledAt === null)
        yield* setSession(row, reason);
      return yield* report(row, source, message.text, reason);
    }

    const start = yield* decodeStart(row.start);
    const createdAt = yield* nowIso;
    // At startup no process runs this turn, and it would take the message as a steer.
    if (
      !deferred &&
      !settled.has(threadId) &&
      (row.activeTurnId !== null ||
        row.sessionStatus === "running" ||
        row.sessionStatus === "starting")
    ) {
      yield* setSession(row, ENDED_BY_RESTART.replaced);
      settled.add(threadId);
    }
    const { messageId: _, threadId: __, createdAt: ___, ...request } = start;
    yield* engine
      .dispatch(
        {
          type: "thread.turn.start",
          commandId: CommandId.make(`cp-resend:${row.sequence}`),
          threadId,
          ...request,
          message: {
            messageId,
            role: "user",
            text: message.text,
            attachments: message.attachments ?? [],
            ...(source ? { source } : {}),
          },
          createdAt,
        },
        { resendsWaitingStart: true },
      )
      .pipe(
        // A linked home that still read the restart's error here would report a failure.
        // A compaction is refused while its session starts.
        Effect.tap(() =>
          !deferred && row.sessionStatus !== null && messageId.startsWith("cp-remote-send:")
            ? setSession(
                row,
                null,
                message.text.trim().toLowerCase() === "/compact" ? "ready" : "starting",
              )
            : Effect.void,
        ),
        Effect.catch((error) =>
          report(
            row,
            source,
            message.text,
            ("detail" in error ? error.detail : undefined) ?? error.message,
          ),
        ),
      );
  });

  const isResuming = (threadId: ThreadId) =>
    sql`SELECT 1 WHERE EXISTS (${preparedTurn(sql, sql`${threadId}`)})
      ${deferred ? sql`OR EXISTS (${resumingTurn(sql, sql`${threadId}`, sql`${deferred.earlierAttempts}`)})` : sql``}`.pipe(
      Effect.map((found) => found.length > 0),
    );

  /** The thread whose own turn has to continue or fail before this message can be judged. */
  const waitsFor = Effect.fnUntraced(function* (row: WaitingRow) {
    // The thread that just got there is never waited for again.
    if (row.threadId !== deferred?.threadId && (yield* isResuming(row.threadId)))
      return row.threadId;
    const source = (yield* getMessage(row))?.source;
    if (source?.kind !== "agent") return null;
    // What agents sent to one thread stays in order.
    const before = heldFor.get(row.threadId);
    if (before) return before;
    const sender = sendingClaim(row, "instruction") === null ? undefined : source.threadId;
    return sender && sender !== deferred?.threadId && (yield* isResuming(sender)) ? sender : null;
  });

  const later: DeferredStarts = new Map();
  /** By the thread an agent's message is for: the sender it waits for. */
  const heldFor = new Map<ThreadId, ThreadId>();
  for (const row of yield* listWaitingStarts(sql)) {
    if (deps.live.has(row.threadId)) continue;
    // Anything else was accepted since and is on its way.
    if (deferred && !deferred.starts.has(row.sequence)) continue;
    if (mayHaveBeenSent(row)) {
      if (!deferred) yield* reportUnconfirmed(row).pipe(isolated(row));
      continue;
    }
    const awaited = yield* waitsFor(row).pipe(Effect.orElseSucceed(() => null));
    if (awaited !== null) {
      later.set(awaited, new Set([...(later.get(awaited) ?? []), row.sequence]));
      if (awaited !== row.threadId) heldFor.set(row.threadId, awaited);
      continue;
    }
    yield* recover(row).pipe(isolated(row));
  }
  return later;
});
