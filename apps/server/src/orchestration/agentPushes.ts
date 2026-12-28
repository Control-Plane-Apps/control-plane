/**
 * Reads and text for delivering agent results. Fork-owned.
 *
 * A request is a user message whose `source.replyTo` names the thread its
 * result goes to. Everything here is derived from projections and command
 * receipts, so a restarted server recomputes what is owed and what is held.
 * `AgentCompletionReactor` acts on it; the SQL mirrors the ids built in
 * `agentProtocol.ts`.
 *
 * @module agentPushes
 */
import {
  assistantAskIdOf,
  MessageId,
  OrchestrationMessageSource,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  SCHEDULE_MESSAGE_PREFIX,
  STATUS_MESSAGE_PREFIX,
  ThreadId,
} from "@cp/contracts";
import { isStaleUserInputFailure } from "./userInputFailure.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type * as Statement from "effect/unstable/sql/Statement";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";
import type { Fragment } from "effect/unstable/sql/Statement";

import {
  toPersistenceDecodeError,
  toPersistenceSqlError,
  type ProjectionRepositoryError,
} from "../persistence/Errors.ts";
import {
  CUT_OFF_BY_RESTART,
  AGENT_CONTINUATION_PREFIX,
  AGENT_DELIVERY_RETRY_PREFIX,
  REGISTRY_RETRY_PREFIX,
  AGENT_DELIVERY_START_PREFIX,
  AGENT_PUSH_MESSAGE_PREFIX,
  MANAGER_PHASE_PREFIX,
  AGENT_QUEUED_START_GRACE_MS,
  AGENT_RESULT_CAP_BYTES,
  AGENT_SEND_MESSAGE_PREFIX,
  AGENT_STOP_PREFIX,
  capUtf8,
  LATE_ANSWER_REPORT,
  REQUEST_ANSWERED_LATE_KIND,
  REQUEST_JOINED_KIND,
} from "./agentProtocol.ts";
import { resultMayWake } from "./agentResultReconciliation.ts";

/** A finished request whose result has not been handled. */
export interface OwedResult {
  readonly agentThreadId: ThreadId;
  readonly requestId: MessageId;
  readonly replyTo: ThreadId;
  readonly replyPath: ReadonlyArray<ThreadId> | null;
}

/** A request answered in a later turn, and the asker (`target`) to tell. */
export interface LateAnswer {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly requestId: MessageId;
  readonly text: string;
  readonly target: ThreadId;
  readonly targetProjectId: ProjectId;
}

export type AgentResultOutcome =
  | { readonly kind: "finished" }
  | { readonly kind: "failed"; readonly lastError: string | null }
  | { readonly kind: "stopped" }
  | { readonly kind: "failed-to-start"; readonly detail: string | null }
  /**
   * The request's result could not be confirmed: its reply never showed up in
   * the peer's detail, or the peer thread is gone. Not a task failure. `reported`
   * is what the peer's own shell said about the turn, when it said anything.
   */
  | {
      readonly kind: "unverified";
      readonly reported: "finished" | "failed" | "stopped" | null;
      readonly detail: string;
    };

export interface AgentResult {
  readonly outcome: AgentResultOutcome;
  /** The agent's last complete reply after the request, or null. */
  readonly text: string | null;
}

/**
 * An appended `cp-push:*`, `cp-send:*` or `cp-schedule:*` message waiting to
 * start in its thread. `started` marks a push whose start failed and may be
 * retried once.
 */
export interface AgentDelivery {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly source: OrchestrationMessageSource | null;
  readonly started: boolean;
  readonly deferredSequence: number | null;
  /** The exact delivery already has a completed recipient turn. */
  readonly handled: boolean;
  /** The receiving thread's modes, which its turn start carries. */
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

const OwedResultRow = Schema.Struct({
  agentThreadId: ThreadId,
  requestId: MessageId,
  replyTo: ThreadId,
  replyPath: Schema.NullOr(Schema.fromJsonString(Schema.Array(ThreadId))),
});

const decodeReplies = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

const AgentResultRow = Schema.Struct({
  latestTurnState: Schema.NullOr(Schema.String),
  /** A restart ended that turn, and none went on with it. It then reads as completed. */
  cutOff: Schema.BooleanFromBit,
  requestStarted: Schema.BooleanFromBit,
  displaced: Schema.BooleanFromBit,
  sessionStatus: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
  startFailed: Schema.BooleanFromBit,
  startFailureDetail: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
});

const SettledRequestRow = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  messageId: MessageId,
  text: Schema.String,
  senderId: Schema.NullOr(ThreadId),
  queuedAt: Schema.String,
  /** The event of the Stop that ended the message, or null when a settle did. */
  stop: Schema.NullOr(Schema.Number),
});

const AgentDeliveryRow = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  text: Schema.String,
  source: Schema.NullOr(Schema.fromJsonString(OrchestrationMessageSource)),
  started: Schema.BooleanFromBit,
  deferredSequence: Schema.NullOr(Schema.Number),
  handled: Schema.BooleanFromBit,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});

const pushPattern = `${AGENT_PUSH_MESSAGE_PREFIX}*`;
const sendPattern = `${AGENT_SEND_MESSAGE_PREFIX}*`;
/** A Project schedule's prompt, appended by `ScheduleRunner`. */
const schedulePattern = `${SCHEDULE_MESSAGE_PREFIX}*`;
/** A Status deadline reminder, appended by `StatusDeadlineReactor`; delivered like a schedule run. */
const statusPattern = `${STATUS_MESSAGE_PREFIX}*`;

const deliveryKey = (row: { readonly threadId: string; readonly messageId: string }) =>
  `${row.threadId}\n${row.messageId}`;

function toRepositoryError(operation: string) {
  return (cause: unknown): ProjectionRepositoryError =>
    Schema.isSchemaError(cause)
      ? toPersistenceDecodeError(`agentPushes.${operation}:decode`)(cause)
      : toPersistenceSqlError(`agentPushes.${operation}:query`)(cause);
}

/**
 * How far back the sender of a request that a settle ended is told so. Older
 * ones come from before this server reported them, and are no longer news.
 */
export const DROPPED_REQUEST_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** How far back a folded request (answered inside another turn) is still owed its result. */
export const FOLDED_RESULT_WINDOW_MS = 6 * 60 * 60 * 1000;

/** The turn that request `m` joined, as `t`. */
const joinedTurn = (sql: SqlClient.SqlClient, threadId: Fragment, requestId: Fragment) => sql`
  projection_thread_activities j
  JOIN projection_turns t ON t.thread_id = j.thread_id AND t.turn_id = j.turn_id
  WHERE j.thread_id = ${threadId} AND j.kind = ${REQUEST_JOINED_KIND}
    AND json_extract(j.payload_json, '$.requestId') = ${requestId}`;

/** Whether `turnId` is a later turn that answered a request of an earlier one. */
const answersLate = (sql: SqlClient.SqlClient, threadId: Fragment, turnId: Fragment) => sql`EXISTS (
  SELECT 1 FROM projection_thread_activities late
  WHERE late.thread_id = ${threadId} AND late.turn_id = ${turnId}
    AND late.kind = ${REQUEST_ANSWERED_LATE_KIND})`;

/**
 * For a queued request, a newer message can already have finished before
 * the request actually starts. Require a later start event for candidate
 * message lm. Direct requests are appended by their own start command.
 */
export function followsDeliveryStart(sql: SqlClient.SqlClient, requestId?: string) {
  return sql`NOT EXISTS (
    SELECT 1 FROM orchestration_command_receipts started
    WHERE started.command_id = ${AGENT_DELIVERY_START_PREFIX} || ${requestId ?? sql`m.message_id`}
      AND started.status = 'accepted'
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_events replacement
        WHERE replacement.aggregate_kind = 'thread' AND replacement.stream_id = lm.thread_id
          AND replacement.sequence > started.result_sequence
          AND replacement.event_type = 'thread.turn-start-requested'
          AND json_extract(replacement.payload_json, '$.messageId') = lm.message_id
      )
  )`;
}

export function makeAgentPushQueries(sql: SqlClient.SqlClient) {
  // Receipts are keyed by `agentPushId` and `agentStopId`; the concatenations
  // below build the same ids.
  const findOwedResults = SqlSchema.findAll({
    Request: Schema.Struct({
      projectId: Schema.String,
      foldedSince: Schema.String,
      putAside: Schema.Array(Schema.Number),
    }),
    Result: OwedResultRow,
    execute: ({ projectId, foldedSince, putAside }) => sql`
      SELECT m.thread_id AS "agentThreadId", m.message_id AS "requestId",
             json_extract(m.source_json, '$.replyTo') AS "replyTo",
             json_extract(m.source_json, '$.replyPath') AS "replyPath"
      FROM projection_thread_messages m
      JOIN projection_threads a ON a.thread_id = m.thread_id
      LEFT JOIN projection_thread_sessions s ON s.thread_id = a.thread_id
      WHERE a.project_id = ${projectId} AND a.deleted_at IS NULL AND a.archived_at IS NULL
        -- Both terms are answered by idx_projection_thread_messages_user_requests,
        -- so only requests from agents reach the message rows. A NULL source
        -- has no replyTo, which is why it needs no test of its own.
        AND m.role = 'user'
        AND json_extract(m.source_json, '$.replyTo') IS NOT NULL
        -- Results are terminal even if replayed history carries a stale replyTo.
        AND m.message_id NOT GLOB ${pushPattern}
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
            SELECT 1 FROM ${joinedTurn(sql, sql`m.thread_id`, sql`m.message_id`)}
              AND t.state IN ('completed', 'error', 'interrupted')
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
            m.created_at >= ${foldedSince}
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
            -- Unless it is still to be sent: a restart put it aside, or sent it again
            -- and it waits for its session. Giving it up is recorded as a failure.
            AND NOT EXISTS (
              SELECT 1 FROM waiting_turn_starts w
              WHERE w.thread_id = m.thread_id AND w.message_id = m.message_id
                AND (w.attempts > 0 OR ${putAside.length > 0 ? sql`w.sequence IN ${sql.in(putAside)}` : sql`0`})
                AND w.handed_over_at IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_events halt
                  WHERE halt.aggregate_kind = 'thread' AND halt.stream_id = w.thread_id
                    AND halt.event_type IN
                      ('thread.session-stop-requested', 'thread.turn-interrupt-requested')
                    AND halt.sequence > w.sequence
                )
            )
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
                m.message_id NOT GLOB ${sendPattern}
                AND m.message_id NOT GLOB ${schedulePattern}
                AND m.message_id NOT GLOB ${statusPattern}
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
    `,
  });

  // A request whose own turn ended with no reply, when the agent then answered
  // in a turn no message started: an SDK resumes after a restart or a wake-up
  // without a user message, so the reply has no request row of its own. The
  // request's result was appended empty and is handled; this is the one
  // follow-up that carries the real reply. Its slot in the ids is
  // `cp-turn:<turnId>`, and a result appended before the reply existed is what
  // separates it from a request whose result already included the reply.
  const findOwedContinuations = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.String }),
    Result: OwedResultRow,
    execute: ({ projectId }) => sql`
      -- Drive this sweep from live threads in this Project. Check for a
      -- reply only after finding a pushed request, without reading every
      -- continuation body on every Project pass.
      SELECT c.thread_id AS "agentThreadId",
             ${AGENT_CONTINUATION_PREFIX} || c.turn_id AS "requestId",
             json_extract(rm.source_json, '$.replyTo') AS "replyTo",
             json_extract(rm.source_json, '$.replyPath') AS "replyPath"
      FROM projection_threads a
      LEFT JOIN projection_thread_sessions s ON s.thread_id = a.thread_id
      CROSS JOIN projection_turns c INDEXED BY idx_projection_turns_thread_row ON c.thread_id = a.thread_id
      JOIN projection_turns r ON r.row_id = (
        SELECT p.row_id FROM projection_turns p
        WHERE p.thread_id = c.thread_id AND p.row_id < c.row_id
          AND p.turn_id IS NOT NULL AND p.pending_message_id IS NOT NULL
        ORDER BY p.row_id DESC
        LIMIT 1
      )
      JOIN projection_thread_messages rm
        ON rm.message_id = r.pending_message_id AND rm.thread_id = c.thread_id
      WHERE a.project_id = ${projectId} AND a.deleted_at IS NULL AND a.archived_at IS NULL
        AND c.turn_id IS NOT NULL AND c.pending_message_id IS NULL AND c.state = 'completed'
        AND NOT ${answersLate(sql, sql`c.thread_id`, sql`c.turn_id`)}
        AND (s.status IS NULL OR s.status NOT IN ('starting', 'running'))
        AND rm.role = 'user' AND json_extract(rm.source_json, '$.replyTo') IS NOT NULL
        AND rm.message_id NOT GLOB ${pushPattern}
        AND NOT EXISTS (
          SELECT 1 FROM projection_thread_messages e
          WHERE e.thread_id = c.thread_id AND e.role = 'assistant' AND e.turn_id = r.turn_id
            AND e.is_streaming = 0 AND length(trim(e.text)) > 0
        )
        AND EXISTS (
          SELECT 1 FROM projection_thread_messages pm
          WHERE pm.message_id = ${AGENT_PUSH_MESSAGE_PREFIX} || c.thread_id || ':' || rm.message_id
            AND EXISTS (
              SELECT 1 FROM projection_thread_messages e INDEXED BY idx_projection_thread_messages_thread_turn
              WHERE e.thread_id = c.thread_id AND e.turn_id = c.turn_id AND e.rowid > pm.rowid
                AND e.role = 'assistant' AND e.is_streaming = 0 AND length(trim(e.text)) > 0
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_command_receipts x
          WHERE x.command_id = ${AGENT_PUSH_MESSAGE_PREFIX} || c.thread_id || ':'
                               || ${AGENT_CONTINUATION_PREFIX} || c.turn_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM projection_turns c0
          JOIN orchestration_command_receipts x
            ON x.command_id = ${AGENT_PUSH_MESSAGE_PREFIX} || c0.thread_id || ':'
                              || ${AGENT_CONTINUATION_PREFIX} || c0.turn_id
          WHERE c0.thread_id = c.thread_id AND c0.row_id > r.row_id AND c0.row_id < c.row_id
        )
      ORDER BY c.row_id
    `,
  });

  // One reply, or with `containing` every reply with that text in it, as JSON. Newest first.
  const replyLimit = (containing: string | undefined) => (containing === undefined ? 1 : -1);
  const replyColumn = (containing: string | undefined) =>
    containing === undefined ? sql`text` : sql`json_group_array(text)`;
  const replyContaining = (text: string | undefined) =>
    text === undefined ? sql`` : sql`AND instr(am.text, ${text}) > 0`;

  // Reads by key. A turn that goes on under a new id leaves this one behind.
  const cutOff = (threadId: Statement.Fragment, turnId: Statement.Fragment) => sql`EXISTS (
    SELECT 1 FROM projection_threads t JOIN provider_restart_attempts a
      ON a.thread_id = t.thread_id AND a.thread_created_at = t.created_at
    WHERE t.thread_id = ${threadId} AND a.previous_turn = ${turnId})`;

  // Only a completed continuation is owed. Read its own state even if a
  // later, unrelated turn failed before the next reconciliation.
  const findContinuationResult = SqlSchema.findOne({
    Request: Schema.Struct({
      agentThreadId: Schema.String,
      turnId: Schema.String,
      containing: Schema.optional(Schema.String),
    }),
    Result: AgentResultRow,
    execute: ({ agentThreadId, turnId, containing }) => sql`
      WITH reply AS (
        SELECT am.text AS text
        FROM projection_thread_messages am
        WHERE am.thread_id = ${agentThreadId} AND am.role = 'assistant'
          AND am.turn_id = ${turnId}
          AND am.is_streaming = 0 AND length(trim(am.text)) > 0
          ${replyContaining(containing)}
        ORDER BY am.rowid DESC
        LIMIT ${replyLimit(containing)}
      )
      SELECT
        (
          SELECT state FROM projection_turns
          WHERE thread_id = ${agentThreadId} AND turn_id = ${turnId}
        ) AS "latestTurnState",
        ${cutOff(sql`${agentThreadId}`, sql`${turnId}`)} AS "cutOff",
        1 AS "requestStarted",
        0 AS "displaced",
        NULL AS "sessionStatus",
        NULL AS "lastError",
        0 AS "startFailed",
        NULL AS "startFailureDetail",
        (SELECT ${replyColumn(containing)} FROM reply) AS "text"
    `,
  });

  // The request's own turn row bounds the reply: a reply from a turn that
  // started before it (a held request appended mid-turn) is not its result,
  // and a request no turn took has no reply at all.
  const findAgentResult = SqlSchema.findOneOption({
    Request: Schema.Struct({
      agentThreadId: Schema.String,
      requestId: Schema.String,
      containing: Schema.optional(Schema.String),
    }),
    Result: AgentResultRow,
    execute: ({ agentThreadId, requestId, containing }) => sql`
      WITH own AS (
        SELECT rowid AS message_row,
               COALESCE((
                 SELECT t.row_id FROM projection_turns t
                 WHERE t.thread_id = ${agentThreadId} AND t.pending_message_id = ${requestId}
                   AND t.turn_id IS NOT NULL
                 ORDER BY t.row_id DESC
                 LIMIT 1
               ), (
                 SELECT t.row_id FROM ${joinedTurn(sql, sql`${agentThreadId}`, sql`${requestId}`)}
               )) AS own_row
        FROM projection_thread_messages
        WHERE message_id = ${requestId} AND thread_id = ${agentThreadId}
      ),
      folded AS (
        -- Inspect the first replacement only. Never skip a worker result
        -- and then attribute some later user's answer to this request.
        SELECT own.message_row, own.own_row,
               (
                 SELECT CASE WHEN json_extract(lm.source_json, '$.kind') = 'agent'
                                  OR lm.message_id GLOB ${pushPattern}
                             THEN NULL ELSE t.turn_id END
                 FROM projection_turns t
                 JOIN projection_thread_messages lm ON lm.message_id = t.pending_message_id
                 WHERE own.own_row IS NULL AND t.thread_id = ${agentThreadId}
                   AND t.turn_id IS NOT NULL AND lm.rowid > own.message_row
                   AND ${followsDeliveryStart(sql, requestId)}
                   AND NOT EXISTS (
                     SELECT 1 FROM projection_thread_activities failure
                     WHERE failure.thread_id = t.thread_id AND failure.kind = 'provider.turn.start.failed'
                       AND json_extract(failure.payload_json, '$.requestId') = ${requestId}
                   )
                 -- A queued worker message can be appended first but
                 -- adopted after the user turn that replaced this ask.
                 ORDER BY t.row_id ASC
                 LIMIT 1
               ) AS folded_turn
        FROM own
      ),
      request AS (
        SELECT folded.message_row, folded.folded_turn,
               COALESCE(
                 folded.own_row,
                 (
                   SELECT t.row_id FROM projection_turns t
                   WHERE t.thread_id = ${agentThreadId} AND t.turn_id = folded.folded_turn
                 )
               ) AS turn_row
        FROM folded
      ),
      -- Bound both the text and outcome to the same request. An unprompted
      -- restart continuation can finish it, a separately prompted turn cannot.
      answers AS (
        SELECT t.turn_id, t.row_id, t.state FROM projection_turns t
        JOIN request ON t.row_id >= request.turn_row
        WHERE t.thread_id = ${agentThreadId} AND t.turn_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM projection_turns boundary
            WHERE boundary.thread_id = t.thread_id AND (boundary.pending_message_id IS NOT NULL
                OR ${answersLate(sql, sql`boundary.thread_id`, sql`boundary.turn_id`)})
              AND boundary.row_id > request.turn_row AND boundary.row_id <= t.row_id
          )
      )
      SELECT
        (SELECT state FROM answers ORDER BY row_id DESC LIMIT 1) AS "latestTurnState",
        ${cutOff(sql`${agentThreadId}`, sql`(SELECT turn_id FROM answers ORDER BY row_id DESC LIMIT 1)`)} AS "cutOff",
        request.turn_row IS NOT NULL AS "requestStarted",
        request.turn_row IS NULL AND EXISTS (
          SELECT 1 FROM projection_turns t
          JOIN projection_thread_messages lm ON lm.message_id = t.pending_message_id
          WHERE t.thread_id = ${agentThreadId} AND t.turn_id IS NOT NULL
            AND lm.rowid > request.message_row AND ${followsDeliveryStart(sql, requestId)}
        ) AS "displaced",
        (
          SELECT s.status FROM projection_thread_sessions s
          WHERE s.thread_id = ${agentThreadId}
        ) AS "sessionStatus",
        (
          SELECT s.last_error FROM projection_thread_sessions s
          JOIN projection_threads a ON a.thread_id = s.thread_id
          WHERE s.thread_id = ${agentThreadId}
            AND ((request.turn_row IS NULL AND a.latest_turn_id IS NULL)
                 OR a.latest_turn_id IN (SELECT turn_id FROM answers))
        ) AS "lastError",
        EXISTS (
          SELECT 1 FROM projection_thread_activities f
          WHERE f.thread_id = ${agentThreadId} AND f.kind = 'provider.turn.start.failed'
            AND json_extract(f.payload_json, '$.requestId') = ${requestId}
        ) AS "startFailed",
        (
          SELECT json_extract(f.payload_json, '$.detail') FROM projection_thread_activities f
          WHERE f.thread_id = ${agentThreadId} AND f.kind = 'provider.turn.start.failed'
            AND json_extract(f.payload_json, '$.requestId') = ${requestId}
          ORDER BY f.rowid DESC
          LIMIT 1
        ) AS "startFailureDetail",
        (
          SELECT ${replyColumn(containing)} FROM (SELECT am.text AS text
          FROM projection_thread_messages am
          WHERE request.turn_row IS NOT NULL
            AND am.thread_id = ${agentThreadId} AND am.role = 'assistant'
            AND am.is_streaming = 0 AND length(trim(am.text)) > 0
            AND am.rowid > request.message_row
            AND (request.folded_turn IS NULL OR am.turn_id = request.folded_turn)
            AND am.turn_id IN (SELECT turn_id FROM answers)
            ${replyContaining(containing)}
          ORDER BY am.rowid DESC
          LIMIT ${replyLimit(containing)})
        ) AS "text"
      FROM request
    `,
  });

  // A `cp-push:*`, `cp-send:*` or `cp-schedule:*` message this server
  // appended. New managed appends carry their stable parent receipt in a
  // versioned ID. Verify the original event too, never adopt old held sends.
  const isDelivery = sql`(
    m.role = 'user'
    AND (
      m.message_id GLOB ${pushPattern}
      OR m.message_id GLOB ${sendPattern}
      OR m.message_id GLOB ${schedulePattern}
      OR (m.message_id GLOB ${statusPattern} AND NOT EXISTS (
        SELECT 1 FROM projection_thread_activities held
        WHERE held.thread_id=m.thread_id AND held.kind='status.answer-held'
          AND json_extract(held.payload_json,'$.requestId')=m.message_id
      ))
    )
    AND (EXISTS (
      SELECT 1 FROM orchestration_command_receipts own
      WHERE own.command_id = m.message_id AND own.status = 'accepted'
    ) OR (
      m.message_id GLOB 'cp-send:*:managed-v2:cp-managed-send:*'
      AND EXISTS (
        SELECT 1 FROM orchestration_command_receipts own
        JOIN orchestration_events e ON e.sequence = own.result_sequence
        WHERE own.command_id = substr(m.message_id, length('cp-send:' || m.thread_id || ':managed-v2:') + 1)
          AND m.message_id = 'cp-send:' || m.thread_id || ':managed-v2:' || own.command_id
          AND own.command_id GLOB 'cp-managed-send:*' AND own.status = 'accepted'
          AND own.aggregate_kind = 'thread' AND own.aggregate_id = m.thread_id AND e.aggregate_kind = 'thread'
          AND e.command_id = own.command_id AND e.stream_id = m.thread_id
          AND e.event_type = 'thread.message-sent'
          AND json_extract(e.payload_json, '$.messageId') = m.message_id
          AND json_extract(e.payload_json, '$.threadId') = m.thread_id
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_events boundary
            WHERE boundary.aggregate_kind = 'thread' AND boundary.stream_id = m.thread_id
              AND boundary.sequence > own.result_sequence
              AND boundary.event_type IN ('thread.settled','thread.session-stop-requested','thread.turn-interrupt-requested')
          )
      )
    ))
  )`;
  const notStarted = sql`NOT EXISTS (
    SELECT 1 FROM orchestration_command_receipts c
    WHERE c.command_id = ${AGENT_DELIVERY_START_PREFIX} || m.message_id
  )`;

  // Only a registry failure after the ordinary retry can authorize another
  // start. Its own sequence names a single-use receipt across restarts.
  // Keep the unary plus on m.message_id here and in pendingDelivery. A bare TEXT
  // column compares with TEXT affinity, which the index expression does not have,
  // so SQLite skips idx_orch_events_turn_start_failed and parses every activity
  // event in the thread for each failed delivery.
  const deferredSequence = sql`(
    SELECT f.sequence FROM orchestration_events f
    JOIN orchestration_command_receipts retry
      ON retry.command_id = ${AGENT_DELIVERY_RETRY_PREFIX} || m.message_id
      AND retry.status = 'accepted' AND retry.result_sequence < f.sequence
    WHERE f.aggregate_kind = 'thread' AND f.stream_id = m.thread_id AND f.event_type = 'thread.activity-appended'
      AND json_valid(f.payload_json)
      AND json_extract(f.payload_json, '$.activity.kind') = 'provider.turn.start.failed'
      AND json_extract(f.payload_json, '$.activity.payload.requestId') = +m.message_id
      AND json_extract(f.payload_json, '$.activity.payload.resultDelivery') = 'registry-deferred'
      AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts used
        WHERE used.command_id = ${REGISTRY_RETRY_PREFIX} || f.sequence)
    ORDER BY f.sequence DESC LIMIT 1
  )`;

  // Materialize failed ids once per scope before looking up turns. Most
  // historical pushes started successfully and need no further checks.
  const pendingDelivery = (scope: { threadId: string } | { projectId?: string }) => sql`(
    ${notStarted}
    OR (
      m.message_id GLOB ${pushPattern}
      AND (m.thread_id, m.message_id) IN (
        SELECT f.thread_id, json_extract(f.payload_json, '$.requestId')
        FROM projection_thread_activities f
        WHERE f.kind = 'provider.turn.start.failed'
          AND ${
            "threadId" in scope
              ? sql`f.thread_id = ${scope.threadId}`
              : scope.projectId === undefined
                ? sql`f.thread_id IN (
            SELECT thread_id FROM projection_threads WHERE deleted_at IS NULL AND archived_at IS NULL
          )`
                : sql`f.thread_id IN (
            SELECT thread_id FROM projection_threads WHERE project_id = ${scope.projectId}
          )`
          }
      )
      AND EXISTS (
        SELECT 1 FROM orchestration_command_receipts c
        WHERE c.command_id = ${AGENT_DELIVERY_START_PREFIX} || m.message_id
          AND c.status = 'accepted'
      )
      AND (NOT EXISTS (
        SELECT 1 FROM orchestration_command_receipts c
        WHERE c.command_id = ${AGENT_DELIVERY_RETRY_PREFIX} || m.message_id
      ) OR ${deferredSequence} IS NOT NULL)
      AND NOT EXISTS (
        SELECT 1 FROM projection_thread_activities f
        WHERE f.thread_id = m.thread_id AND f.kind = 'provider.turn.start.failed'
          AND json_extract(f.payload_json, '$.requestId') = m.message_id
          AND json_extract(f.payload_json, '$.resultDelivery') = 'uncertain'
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_events stop
        WHERE stop.aggregate_kind = 'thread' AND stop.stream_id = m.thread_id
          AND stop.event_type IN ('thread.session-stop-requested', 'thread.turn-interrupt-requested')
          AND (stop.event_type = 'thread.session-stop-requested' OR
            (stop.event_type = 'thread.turn-interrupt-requested' AND json_extract(stop.payload_json, '$.turnId') IS NULL))
          AND stop.sequence > (SELECT MIN(f.sequence) FROM orchestration_events f
            WHERE f.aggregate_kind = 'thread' AND f.stream_id = m.thread_id AND f.event_type = 'thread.activity-appended'
              AND json_valid(f.payload_json)
              AND json_extract(f.payload_json, '$.activity.kind') = 'provider.turn.start.failed'
              AND json_extract(f.payload_json, '$.activity.payload.requestId') = +m.message_id
              AND json_extract(f.payload_json, '$.activity.payload.resultDelivery') = 'registry-deferred')
      )
      -- A Stop during spawn also produces a start failure. A retry
      -- would acquire a new sequence and miss the original cancellation.
      -- Use the first boundary after this delivery, never wall time or
      -- failure text. An unrelated Stop after failure does not count.
      AND (
        SELECT e.event_type FROM orchestration_events e
        WHERE e.aggregate_kind = 'thread' AND e.stream_id = m.thread_id
          AND e.sequence > (
            SELECT c.result_sequence FROM orchestration_command_receipts c
            WHERE c.command_id = ${AGENT_DELIVERY_START_PREFIX} || m.message_id
          )
          AND (
            e.event_type = 'thread.session-stop-requested'
            OR (e.event_type = 'thread.turn-interrupt-requested'
                AND json_extract(e.payload_json, '$.turnId') IS NULL)
            OR (e.event_type = 'thread.activity-appended'
                AND json_extract(e.payload_json, '$.activity.kind') = 'provider.turn.start.failed'
                AND json_extract(e.payload_json, '$.activity.payload.requestId') = m.message_id)
          )
        ORDER BY e.sequence LIMIT 1
      ) = 'thread.activity-appended'
      -- Last: no index covers pending_message_id, so this reads the thread's turns.
      AND NOT EXISTS (
        SELECT 1 FROM projection_turns t
        WHERE t.thread_id = m.thread_id AND t.pending_message_id = m.message_id
      )
    )
  ) AND ${resultMayWake(sql)}`;

  const liveThreads = (projectId: string) => sql`
    SELECT thread_id FROM projection_threads
    WHERE project_id = ${projectId} AND deleted_at IS NULL AND archived_at IS NULL
  `;

  // Deliveries with no start yet, found from ids alone. A long thread holds
  // thousands of finished ones, and reading each one's text froze the server. The
  // unary plus keeps SQLite on one pass over each thread's ids.
  const unstarted = (threadIds: Fragment) => sql`
    SELECT d.rowid AS id, d.thread_id FROM projection_thread_messages d
    WHERE d.thread_id IN (${threadIds}) AND d.role = 'user'
      AND (
        +d.message_id GLOB ${pushPattern} OR +d.message_id GLOB ${sendPattern}
        OR +d.message_id GLOB ${schedulePattern} OR +d.message_id GLOB ${statusPattern}
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_command_receipts c
        WHERE c.command_id = ${AGENT_DELIVERY_START_PREFIX} || d.message_id
      )
  `;

  // Every row pendingDelivery can accept: no start yet, or a push whose start
  // failed. This only narrows the search, so each query still applies
  // isDelivery and pendingDelivery. Join these ids, the messages, then the
  // threads, in that order with CROSS JOIN, or SQLite may repeat the search for
  // every thread. NOT INDEXED still finds a message by rowid, and stops SQLite
  // from reading every message when its statistics are old.
  const heldCandidates = (threadIds: Fragment) => sql`(
    ${unstarted(threadIds)}
    UNION
    SELECT d.rowid, d.thread_id FROM projection_thread_activities f
    CROSS JOIN projection_thread_messages d
      ON d.message_id = json_extract(f.payload_json, '$.requestId') AND d.thread_id = f.thread_id
    WHERE f.thread_id IN (${threadIds}) AND f.kind = 'provider.turn.start.failed'
      AND d.message_id GLOB ${pushPattern}
  )`;

  const findDeliveries = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.String }),
    Result: AgentDeliveryRow,
    execute: ({ projectId }) => sql`
      SELECT m.thread_id AS "threadId", m.message_id AS "messageId", m.text,
             m.source_json AS "source",
             NOT ${notStarted} AS "started",
             ${deferredSequence} AS "deferredSequence",
             0 AS "handled",
             r.runtime_mode AS "runtimeMode", r.interaction_mode AS "interactionMode"
      FROM ${heldCandidates(liveThreads(projectId))} held
      CROSS JOIN projection_thread_messages m NOT INDEXED ON m.rowid = held.id
      CROSS JOIN projection_threads r ON r.thread_id = m.thread_id
      WHERE r.project_id = ${projectId} AND r.deleted_at IS NULL AND r.archived_at IS NULL
        AND ${isDelivery}
        AND ${pendingDelivery({ projectId })}
      ORDER BY m.rowid
    `,
  });

  // A completed recipient turn for this exact message is proof, even when an
  // old start used a different command id. A newer human reply, elapsed time or
  // settlement proves nothing. No index covers pending_message_id, so this
  // reads every turn of the threads once, apart from the lookup above.
  const findHandled = SqlSchema.findAll({
    Request: Schema.Struct({
      threadIds: Schema.fromJsonString(Schema.Array(Schema.String)),
      messageIds: Schema.fromJsonString(Schema.Array(Schema.String)),
    }),
    Result: Schema.Struct({ threadId: ThreadId, messageId: MessageId }),
    execute: ({ threadIds, messageIds }) => sql`
      SELECT t.thread_id AS "threadId", t.pending_message_id AS "messageId"
      FROM projection_turns t
      WHERE t.thread_id IN (SELECT value FROM json_each(${threadIds})) AND t.turn_id IS NOT NULL
        AND t.state = 'completed'
        AND t.pending_message_id IN (SELECT value FROM json_each(${messageIds}))
    `,
  });

  // Results one thread never started when it was closed at `closedAt`. Closing
  // ends the queue, so these are found by their append order. Anything from
  // before the previous close was left there on purpose, or by an older server.
  const findWaitingResults = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: Schema.String, closedAt: Schema.Number }),
    Result: AgentDeliveryRow,
    execute: ({ threadId, closedAt }) => sql`
      SELECT m.thread_id AS "threadId", m.message_id AS "messageId", m.text,
             m.source_json AS "source",
             NOT ${notStarted} AS "started",
             ${deferredSequence} AS "deferredSequence",
             0 AS "handled",
             r.runtime_mode AS "runtimeMode", r.interaction_mode AS "interactionMode"
      FROM ${heldCandidates(sql`SELECT ${threadId}`)} held
      CROSS JOIN projection_thread_messages m NOT INDEXED ON m.rowid = held.id
      CROSS JOIN projection_threads r ON r.thread_id = m.thread_id
      WHERE m.thread_id = ${threadId} AND m.message_id GLOB ${pushPattern} AND ${isDelivery}
        AND (${pendingDelivery({ threadId })} OR (${notStarted} AND (
          SELECT result_sequence FROM orchestration_command_receipts
          WHERE command_id = m.message_id) > COALESCE((
            SELECT MAX(sequence) FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND stream_id = ${threadId} AND sequence < ${closedAt}
              AND event_type IN ('thread.settled','thread.session-stop-requested','thread.turn-interrupt-requested')
          ), 0)))
        -- Last, because no index covers pending_message_id: each check reads all
        -- of the thread's turns, and most pushes are ruled out above.
        AND NOT EXISTS (SELECT 1 FROM projection_turns t
          WHERE t.thread_id = m.thread_id AND t.pending_message_id = m.message_id)
      ORDER BY m.rowid
    `,
  });

  // Messages from agents that never started before their thread was settled, or
  // managed requests before it was stopped (see isDelivery). That ended them, so
  // they do not run later. A move to another machine is no one's Stop. The unary
  // plus keeps SQLite on idx_orch_events_stream_type: ordering by the bare column
  // makes it walk every event after the message instead.
  const findSettledRequests = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.String, since: Schema.String }),
    Result: SettledRequestRow,
    execute: ({ projectId, since }) => sql`
      SELECT "threadId", title, "messageId", text, "senderId", "queuedAt",
             CASE WHEN boundary.event_type = 'thread.settled' THEN NULL ELSE boundary.sequence END AS stop
      FROM (
      SELECT m.thread_id AS "threadId", r.title, m.message_id AS "messageId", m.text,
             json_extract(m.source_json, '$.threadId') AS "senderId",
             m.created_at AS "queuedAt", m.rowid AS position,
             (SELECT ended.sequence FROM orchestration_events ended
              WHERE ended.aggregate_kind = 'thread' AND ended.stream_id = m.thread_id
                AND ended.event_type IN ('thread.settled', 'thread.session-stop-requested', 'thread.turn-interrupt-requested')
                AND (ended.event_type = 'thread.settled'
                  OR (m.message_id GLOB 'cp-send:*:managed-v2:cp-managed-send:*'
                    AND (ended.command_id GLOB 'cp-handoff-stop:*') IS NOT 1))
                AND ended.sequence > (SELECT own.result_sequence FROM orchestration_command_receipts own
                  WHERE own.status = 'accepted' AND own.command_id IN (m.message_id,
                    substr(m.message_id, length('cp-send:' || m.thread_id || ':managed-v2:') + 1)))
              ORDER BY +ended.sequence LIMIT 1) AS "endedBy"
      FROM (${unstarted(liveThreads(projectId))}) u
      CROSS JOIN projection_thread_messages m NOT INDEXED ON m.rowid = u.id
      CROSS JOIN projection_threads r ON r.thread_id = m.thread_id
      WHERE r.project_id = ${projectId} AND r.deleted_at IS NULL AND r.archived_at IS NULL
        AND m.created_at > ${since} AND m.role = 'user' AND m.message_id GLOB ${sendPattern}
        AND json_extract(m.source_json, '$.kind') = 'agent'
        AND json_extract(m.source_json, '$.scheduleId') IS NULL
        AND ${notStarted}
        AND NOT EXISTS (SELECT 1 FROM projection_turns t
          WHERE t.thread_id = m.thread_id AND t.pending_message_id = m.message_id)
      ) JOIN orchestration_events boundary ON boundary.sequence = "endedBy"
      ORDER BY position
    `,
  });

  // Held deliveries outlive a Project's marker (Move to Tasks), so these find
  // them without one: per thread on a turn end, and across Projects at startup.
  const findThreadHasHeldDelivery = SqlSchema.findOne({
    Request: Schema.Struct({ threadId: Schema.String }),
    Result: Schema.Struct({ held: Schema.BooleanFromBit }),
    execute: ({ threadId }) => sql`
      SELECT EXISTS (
        SELECT 1 FROM ${heldCandidates(sql`SELECT ${threadId}`)} held
        CROSS JOIN projection_thread_messages m NOT INDEXED ON m.rowid = held.id
        WHERE ${isDelivery} AND ${pendingDelivery({ threadId })}
      ) AS "held"
    `,
  });
  const findProjectsWithHeldDeliveries = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ projectId: ProjectId }),
    execute: () => sql`
      SELECT DISTINCT r.project_id AS "projectId"
      FROM ${heldCandidates(sql`
        SELECT thread_id FROM projection_threads WHERE deleted_at IS NULL AND archived_at IS NULL
      `)} held
      CROSS JOIN projection_thread_messages m NOT INDEXED ON m.rowid = held.id
      CROSS JOIN projection_threads r ON r.thread_id = m.thread_id
      WHERE r.deleted_at IS NULL AND r.archived_at IS NULL AND ${isDelivery} AND ${pendingDelivery({})}
    `,
  });

  /**
   * Requests owed a result. `foldedSince` bounds recovery of folded requests
   * (see findOwedResults) to recent ones. `putAside` are the starts, by sequence, that
   * this server still sends or gives up itself.
   */
  const listOwedResults = (
    projectId: ProjectId,
    putAside: ReadonlySet<number> = new Set(),
  ): Effect.Effect<ReadonlyArray<OwedResult>, ProjectionRepositoryError> =>
    Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
      findOwedResults({
        putAside: [...putAside],
        projectId,
        foldedSince: DateTime.formatIso(DateTime.makeUnsafe(nowMs - FOLDED_RESULT_WINDOW_MS)),
      }),
    ).pipe(Effect.mapError(toRepositoryError("listOwedResults")));

  /** Owed for a reply that came in a turn no message started; see `findOwedContinuations`. */
  const listOwedContinuations = (
    projectId: ProjectId,
  ): Effect.Effect<ReadonlyArray<OwedResult>, ProjectionRepositoryError> =>
    findOwedContinuations({ projectId }).pipe(
      Effect.mapError(toRepositoryError("listOwedContinuations")),
    );

  const readResultRow = (input: {
    readonly agentThreadId: ThreadId;
    readonly requestId: MessageId;
    readonly containing?: string;
  }) =>
    (input.requestId.startsWith(AGENT_CONTINUATION_PREFIX)
      ? findContinuationResult({
          agentThreadId: input.agentThreadId,
          containing: input.containing,
          turnId: input.requestId.slice(AGENT_CONTINUATION_PREFIX.length),
        }).pipe(Effect.map(Option.some))
      : findAgentResult(input)
    ).pipe(Effect.mapError(toRepositoryError("readAgentResult")));

  /** The replies to a request that contain `containing`, newest first. */
  const readAgentReplies = (input: {
    readonly agentThreadId: ThreadId;
    readonly requestId: MessageId;
    readonly containing: string;
  }): Effect.Effect<ReadonlyArray<string>, ProjectionRepositoryError> =>
    readResultRow(input).pipe(
      Effect.flatMap((row) => decodeReplies(Option.getOrUndefined(row)?.text ?? "[]")),
      Effect.mapError(toRepositoryError("readAgentReplies")),
    );

  const readAgentResult = (input: {
    readonly agentThreadId: ThreadId;
    readonly requestId: MessageId;
  }): Effect.Effect<AgentResult | null, ProjectionRepositoryError> =>
    readResultRow(input).pipe(
      Effect.map(
        Option.match({
          onNone: () => null,
          onSome: (row): AgentResult => ({
            outcome: resultOutcome(row),
            text: row.text,
          }),
        }),
      ),
    );

  /**
   * Requests that were answered in a turn after the one they joined, for askers on this
   * server that got the result of the first and were not told yet.
   */
  const listLateAnswers = (projectId: ProjectId) =>
    sql<LateAnswer>`
      SELECT a.thread_id AS "threadId", a.title, m.message_id AS "requestId", m.text,
             sender.thread_id AS target, sender.project_id AS "targetProjectId"
      FROM projection_threads a
      LEFT JOIN projection_thread_sessions s ON s.thread_id = a.thread_id
      CROSS JOIN projection_thread_activities late
        ON late.thread_id = a.thread_id AND late.kind = ${REQUEST_ANSWERED_LATE_KIND}
      JOIN projection_turns t ON t.thread_id = a.thread_id AND t.turn_id = late.turn_id
      JOIN projection_thread_messages m ON m.message_id = json_extract(late.payload_json, '$.requestId')
      JOIN projection_threads sender ON sender.thread_id = json_extract(m.source_json, '$.replyTo')
      WHERE a.project_id = ${projectId} AND a.deleted_at IS NULL AND a.archived_at IS NULL
        AND sender.deleted_at IS NULL AND sender.archived_at IS NULL AND t.state = 'completed'
        AND (s.status IS NULL OR s.status NOT IN ('starting', 'running'))
        AND EXISTS (SELECT 1 FROM orchestration_command_receipts told WHERE told.command_id =
          ${AGENT_PUSH_MESSAGE_PREFIX} || a.thread_id || ':' || m.message_id)
        AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts told WHERE told.command_id =
          ${AGENT_PUSH_MESSAGE_PREFIX} || a.thread_id || ':' || m.message_id || ${LATE_ANSWER_REPORT})
    `.pipe(Effect.mapError(toRepositoryError("listLateAnswers")));

  /** Results `threadId` had not started when the event `closedAt` closed it. */
  const listWaitingResults = (
    threadId: ThreadId,
    closedAt: number,
  ): Effect.Effect<ReadonlyArray<AgentDelivery>, ProjectionRepositoryError> =>
    findWaitingResults({ threadId, closedAt }).pipe(
      Effect.mapError(toRepositoryError("listWaitingResults")),
    );

  const listSettledRequests = (projectId: ProjectId) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      findSettledRequests({
        projectId,
        since: DateTime.formatIso(DateTime.makeUnsafe(now - DROPPED_REQUEST_WINDOW_MS)),
      }),
    ).pipe(Effect.mapError(toRepositoryError("listSettledRequests")));

  const listDeliveries = (
    projectId: ProjectId,
  ): Effect.Effect<ReadonlyArray<AgentDelivery>, ProjectionRepositoryError> =>
    Effect.gen(function* () {
      const deliveries = yield* findDeliveries({ projectId });
      // A started push is only listed while no turn has taken it.
      const pushes = deliveries.filter(
        (row) => !row.started && row.messageId.startsWith(AGENT_PUSH_MESSAGE_PREFIX),
      );
      if (pushes.length === 0) return deliveries;
      yield* Effect.yieldNow;
      const handled = new Set(
        (yield* findHandled({
          threadIds: [...new Set(pushes.map((row) => row.threadId))],
          messageIds: pushes.map((row) => row.messageId),
        })).map(deliveryKey),
      );
      return deliveries.map((row) =>
        !row.started && handled.has(deliveryKey(row)) ? { ...row, handled: true } : row,
      );
    }).pipe(Effect.mapError(toRepositoryError("listDeliveries")));

  // Call inside the start transaction before appending events. A stale
  // follower invalidates the batch so the caller can reselect the FIFO.
  const canStartResultBatch = (
    threadId: ThreadId,
    messageIds: readonly MessageId[],
    retry: boolean,
    recoveryId?: string,
  ): Effect.Effect<boolean, ProjectionRepositoryError> =>
    sql<{ count: number }>`
      SELECT count(*) AS count FROM projection_thread_messages m
      JOIN projection_threads r ON r.thread_id = m.thread_id
      WHERE m.thread_id = ${threadId} AND ${sql.in("m.message_id", messageIds)}
        AND r.deleted_at IS NULL AND r.archived_at IS NULL
        AND m.message_id GLOB ${pushPattern} AND ${isDelivery}
        AND (${notStarted}) = ${retry ? 0 : 1}
        AND ${recoveryId ? sql`${REGISTRY_RETRY_PREFIX} || ${deferredSequence} = ${recoveryId}` : sql`1`}
        AND ${pendingDelivery({ threadId })}
        AND NOT EXISTS (
          SELECT 1 FROM projection_turns t
          WHERE t.thread_id = m.thread_id AND t.pending_message_id = m.message_id
            AND t.turn_id IS NOT NULL AND t.state = 'completed'
        )
    `.pipe(
      Effect.map(([row]) => messageIds.length > 0 && row?.count === messageIds.length),
      Effect.mapError(toRepositoryError("canStartResultBatch")),
    );

  const hasHeldDelivery = (threadId: ThreadId): Effect.Effect<boolean, ProjectionRepositoryError> =>
    findThreadHasHeldDelivery({ threadId }).pipe(
      Effect.map((row) => row.held),
      Effect.mapError(toRepositoryError("hasHeldDelivery")),
    );

  const listProjectsWithHeldDeliveries = (): Effect.Effect<
    ReadonlyArray<ProjectId>,
    ProjectionRepositoryError
  > =>
    findProjectsWithHeldDeliveries(undefined).pipe(
      Effect.map((rows) => rows.map((row) => row.projectId)),
      Effect.mapError(toRepositoryError("listProjectsWithHeldDeliveries")),
    );

  return {
    listOwedResults,
    listOwedContinuations,
    listLateAnswers,
    readAgentReplies,
    readAgentResult,
    listDeliveries,
    listSettledRequests,
    listWaitingResults,
    canStartResultBatch,
    canStartManagedSend: (threadId: ThreadId, messageId: MessageId) =>
      sql`SELECT 1 FROM projection_thread_messages m
        WHERE m.thread_id = ${threadId} AND m.message_id = ${messageId}
          AND ${isDelivery} AND ${notStarted}`.pipe(Effect.map((rows) => rows.length === 1)),
    hasHeldDelivery,
    listProjectsWithHeldDeliveries,
  };
}

export type AgentPushQueries = ReturnType<typeof makeAgentPushQueries>;

/**
 * Include the request's restart continuations when choosing its outcome.
 */
function resultOutcome(row: typeof AgentResultRow.Type): AgentResultOutcome {
  if (row.requestStarted) {
    switch (row.latestTurnState) {
      case "error":
        return { kind: "failed", lastError: row.lastError };
      case "interrupted":
        return { kind: "stopped" };
      default:
        return row.cutOff
          ? {
              kind: "failed",
              lastError: CUT_OFF_BY_RESTART,
            }
          : { kind: "finished" };
    }
  }
  if (row.startFailed) return { kind: "failed-to-start", detail: row.startFailureDetail };
  if (row.displaced) {
    return {
      kind: "failed-to-start",
      detail: "Another delivery replaced this request before it started. Ask again.",
    };
  }
  // No turn took the request: a restart failed its session, or it was stopped.
  if (row.sessionStatus === "error") return { kind: "failed-to-start", detail: row.lastError };
  return { kind: "stopped" };
}

const ERROR_CAP_BYTES = 500;
const TRUNCATED_MARKER = "\n[truncated: use cp_agent_read for the rest]";

export function outcomeLabel(outcome: AgentResultOutcome): string {
  const cutError = (text: string | null) =>
    text === null || text.trim().length === 0
      ? ""
      : `: ${capUtf8(text.trim(), ERROR_CAP_BYTES, "...")}`;
  switch (outcome.kind) {
    case "finished":
      return "finished";
    case "failed":
      return `failed${cutError(outcome.lastError)}`;
    case "stopped":
      return "stopped before finishing";
    case "failed-to-start":
      return `failed to start${cutError(outcome.detail)}`;
    case "unverified":
      return `result unverified${outcome.reported ? ` (its turn reported ${outcome.reported})` : ""}${cutError(outcome.detail)}`;
  }
}

/** The message appended into the recipient for one request. */
export function formatAgentResult(input: {
  readonly agentTitle: string;
  readonly agentThreadId: string;
  readonly outcome: AgentResultOutcome;
  readonly text: string | null;
  readonly questions: ReadonlyArray<string>;
  /** A prompt to update the Status rows that list this agent, for its coordinator. */
  readonly statusNote?: string | undefined;
  readonly blockedManagerId?: string | undefined;
}): string {
  const header = `Result from agent "${input.agentTitle}" (threadId ${input.agentThreadId}): ${outcomeLabel(input.outcome)}`;
  const reply = input.text?.trim() ?? "";
  const parts = [
    header,
    reply.length > 0
      ? capUtf8(reply, AGENT_RESULT_CAP_BYTES, TRUNCATED_MARKER)
      : "(no final message)",
  ];
  if (input.questions.length > 0) {
    parts.push(
      ["Questions for the user:", ...input.questions.map((question) => `- ${question}`)].join("\n"),
    );
  }
  if (input.blockedManagerId !== undefined) {
    parts.push(
      `Handoff blocked. Recover manager ${input.blockedManagerId} or escalate. Do not direct the worker yourself.`,
    );
  }
  if (input.statusNote !== undefined) parts.push(`Status: ${input.statusNote}`);
  return parts.join("\n\n");
}

/**
 * Questions an agent asked in message mode (Codex async questions) that no
 * answer or dismissal has resolved. They outlive the turn, so they travel
 * with the result.
 */
export function openMessageQuestions(
  activities: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>,
): ReadonlyArray<string> {
  return openMessageRequests(activities).flatMap((request) => request.questions);
}

export function openMessageRequests<A extends { readonly kind: string; readonly payload: unknown }>(
  activities: ReadonlyArray<A>,
) {
  const open = new Map<string, { activity: A; questions: string[] }>();
  for (const activity of activities) {
    const { kind, payload } = activity;
    if (!Predicate.isObject(payload) || typeof payload.requestId !== "string") continue;
    if (kind === "user-input.requested" && payload.responseMode === "message") {
      const questions: ReadonlyArray<unknown> = Array.isArray(payload.questions)
        ? payload.questions
        : [];
      open.set(payload.requestId, {
        activity,
        questions: questions.flatMap((entry) =>
          Predicate.isObject(entry) && typeof entry.question === "string" ? [entry.question] : [],
        ),
      });
    } else if (
      kind === "user-input.resolved" ||
      (kind === "provider.user-input.respond.failed" &&
        typeof payload.detail === "string" &&
        isStaleUserInputFailure(payload.detail)) ||
      kind === "user-input.expired" ||
      kind === "user-input.superseded" ||
      kind === "user-input.requested"
    ) {
      open.delete(payload.requestId);
    }
  }
  return [...open.values()];
}

/**
 * Whether a delivery may start in a thread: its session is not working, and
 * no managed request or result is waiting for adoption. Ordinary prompts
 * keep the grace window used by `threadHasQueuedTurnStart`.
 */
export function isDeliveryIdle(
  session: { readonly status: string; readonly activeTurnId?: string | null } | null,
  pendingStart: {
    readonly requestedAt: string;
    readonly messageId?: string;
    readonly owesResult?: boolean;
  } | null,
  now: string,
): boolean {
  if (session?.activeTurnId || session?.status === "starting" || session?.status === "running")
    return false;
  if (pendingStart === null) return true;
  // An accepted managed request owns the pending slot until adoption, Stop or
  // start failure. Replacing it on age alone misattributes the next reply.
  if (
    pendingStart.owesResult ||
    pendingStart.messageId?.startsWith(MANAGER_PHASE_PREFIX) ||
    pendingStart.messageId?.startsWith(AGENT_PUSH_MESSAGE_PREFIX) ||
    (pendingStart.messageId?.startsWith(AGENT_SEND_MESSAGE_PREFIX) &&
      assistantAskIdOf(pendingStart.messageId) !== null)
  )
    return false;
  const age = Date.parse(now) - Date.parse(pendingStart.requestedAt);
  return Number.isNaN(age) || Math.abs(age) > AGENT_QUEUED_START_GRACE_MS;
}
