/**
 * The record of accepted turn starts that no provider has taken yet, and what
 * a server does with the ones an exited server left behind. Fork-owned.
 *
 * Between its commit and the provider, a message waits only in memory: behind
 * a session start, a compaction, a rotation or the thread's own queue. Events do
 * not replay, so a killed process forgets it. Each start therefore keeps one row
 * from the commit until its outcome:
 * - the engine writes it in the transaction that accepts the start, and removes
 *   it in the one that records a failure;
 * - the command reactor stamps `handed_over_at` right before the provider call,
 *   and removes the row once the provider took the message.
 *
 * So a row without a stamp proves the provider never saw the message, and it can
 * be sent under its own id. A stamped one may have arrived. It is reported, never
 * repeated. This holds for a killed or crashed process. A power failure can take
 * the last commits with it: a message together with its row, or a stamp alone,
 * and then a message may be sent twice. Syncing each write would close that, but
 * it blocks the main thread for milliseconds per message.
 */
import {
  AGENT_PUSH_MESSAGE_PREFIX,
  CommandId,
  EventId,
  MessageId,
  ThreadId,
  ThreadTurnStartRequestedPayload,
  type OrchestrationEvent,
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

import type { ProjectionThreadMessageRepositoryShape } from "../persistence/Services/ProjectionThreadMessages.ts";
import {
  AGENT_DELIVERY_RETRY_PREFIX,
  AGENT_SEND_MESSAGE_PREFIX,
  MANAGER_PHASE_PREFIX,
} from "./agentProtocol.ts";
import { instructionBlock } from "./coordinatorInstruction.ts";
import type { OrchestrationEngineShape } from "./Services/OrchestrationEngine.ts";

/** A message that takes the server down on every start is given up after this many resends. */
const MAX_RESENDS = 3;

/** Keeps the rows in step with an event, inside the transaction that commits it. */
export const recordWaitingStart = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  event: OrchestrationEvent,
  resent: boolean,
) {
  if (event.type === "thread.turn-start-requested") {
    // A start that is requested again keeps its place in the thread's order.
    yield* sql`INSERT INTO waiting_turn_starts (thread_id, message_id, sequence, position)
      VALUES (${event.payload.threadId}, ${event.payload.messageId}, ${event.sequence}, ${event.sequence})
      ON CONFLICT (thread_id, message_id) DO UPDATE SET sequence = excluded.sequence,
        handed_over_at = NULL, attempts = attempts + ${resent ? 1 : 0}`;
    return;
  }
  if (event.type !== "thread.activity-appended") return;
  const { kind, payload } = event.payload.activity;
  if (kind !== "provider.turn.start.failed" && kind !== "agent-send.dropped") return;
  const about = payload as { readonly requestId?: unknown; readonly messageId?: unknown } | null;
  const messageId = about?.requestId ?? about?.messageId;
  if (typeof messageId === "string")
    yield* removeWaitingStart(sql, event.payload.threadId, messageId);
});

/** The provider took this message, or nothing will send it any more. */
export const removeWaitingStart = (sql: SqlClient.SqlClient, threadId: string, messageId: string) =>
  sql`DELETE FROM waiting_turn_starts WHERE thread_id = ${threadId} AND message_id = ${messageId}`.pipe(
    Effect.asVoid,
  );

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

interface WaitingRow {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly sequence: number;
  readonly handedOverAt: string | null;
  readonly attempts: number;
  /** The start as it was requested. Null when the thread or its event is gone. */
  readonly start: string | null;
  /** The command that first asked for the start. */
  readonly requestedBy: string | null;
  readonly title: string;
  readonly archivedAt: string | null;
  readonly settledAt: string | null;
  readonly needsUser: number;
  readonly projectClosed: number;
  readonly coordinatorId: ThreadId | null;
  readonly sessionStatus: string | null;
  readonly activeTurnId: string | null;
  readonly providerName: string | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly runtimeMode: RuntimeMode | null;
  readonly stopped: number;
  readonly concluded: number;
  readonly overtaken: number;
  readonly retried: number;
}

/**
 * Only messages without an outcome have a row, so this reads a handful of
 * threads and never their history. A release that does not know the table may
 * have run in between: `concluded` and `overtaken` notice what it did.
 */
const listWaitingStarts = (sql: SqlClient.SqlClient) =>
  sql<WaitingRow>`
    SELECT w.thread_id AS "threadId", w.message_id AS "messageId", w.sequence,
      w.handed_over_at AS "handedOverAt", w.attempts,
      CASE WHEN t.deleted_at IS NULL AND m.role = 'user' THEN e.payload_json END AS start,
      first.command_id AS "requestedBy",
      COALESCE(t.title, '') AS title, t.archived_at AS "archivedAt", t.settled_at AS "settledAt",
      COALESCE(t.pending_approval_count > 0 OR t.pending_user_input_count > 0, 0) AS "needsUser",
      p.deleted_at IS NOT NULL OR json_extract(p.assistant_json, '$.archivedAt') IS NOT NULL
        AS "projectClosed",
      json_extract(p.assistant_json, '$.coordinatorThreadId') AS "coordinatorId",
      s.status AS "sessionStatus", s.active_turn_id AS "activeTurnId",
      s.provider_name AS "providerName", s.provider_instance_id AS "providerInstanceId",
      COALESCE(s.runtime_mode, t.runtime_mode) AS "runtimeMode",
      EXISTS (
        SELECT 1 FROM orchestration_events halt
        WHERE halt.aggregate_kind = 'thread' AND halt.stream_id = w.thread_id
          AND halt.sequence > w.sequence
          AND (halt.event_type = 'thread.session-stop-requested'
            -- An interrupt that names a turn is about that turn alone.
            OR (halt.event_type = 'thread.turn-interrupt-requested'
              AND json_extract(halt.payload_json, '$.turnId') IS NULL))
          -- Settling and moving a thread also stop its session. Neither is a Stop.
          AND (halt.command_id GLOB 'session-stop-for-settle:*'
            OR halt.command_id GLOB 'cp-handoff-stop:*') IS NOT 1
      ) AS stopped,
      EXISTS (
        SELECT 1 FROM projection_turns ran
        WHERE ran.thread_id = w.thread_id AND ran.pending_message_id = w.message_id
          AND ran.turn_id IS NOT NULL
      ) OR EXISTS (
        SELECT 1 FROM projection_thread_activities taken
        WHERE taken.thread_id = w.thread_id AND taken.kind = 'provider.user-steer.accepted'
          AND json_extract(taken.payload_json, '$.requestId') = w.message_id
      ) OR EXISTS (
        SELECT 1 FROM orchestration_events failed
        WHERE failed.aggregate_kind = 'thread' AND failed.stream_id = w.thread_id
          AND failed.event_type = 'thread.activity-appended' AND json_valid(failed.payload_json)
          AND json_extract(failed.payload_json, '$.activity.kind') = 'provider.turn.start.failed'
          -- The plus keeps the index on this expression usable; see agentPushes.ts.
          AND json_extract(failed.payload_json, '$.activity.payload.requestId') = +w.message_id
          AND failed.sequence > w.sequence
      ) AS concluded,
      EXISTS (
        SELECT 1 FROM orchestration_events later
        JOIN projection_turns ran ON ran.thread_id = later.stream_id AND ran.turn_id IS NOT NULL
          AND ran.pending_message_id = json_extract(later.payload_json, '$.messageId')
        WHERE later.aggregate_kind = 'thread' AND later.stream_id = w.thread_id
          AND later.event_type = 'thread.turn-start-requested' AND later.sequence > w.sequence
      ) AS overtaken,
      EXISTS (
        SELECT 1 FROM orchestration_command_receipts retry
        WHERE retry.command_id = ${AGENT_DELIVERY_RETRY_PREFIX} || w.message_id
      ) AS retried
    FROM waiting_turn_starts w
    LEFT JOIN projection_threads t ON t.thread_id = w.thread_id
    LEFT JOIN projection_projects p ON p.project_id = t.project_id
    LEFT JOIN projection_thread_sessions s ON s.thread_id = w.thread_id
    LEFT JOIN projection_thread_messages m
      ON m.message_id = w.message_id AND m.thread_id = w.thread_id
    LEFT JOIN orchestration_events e ON e.sequence = w.sequence
    LEFT JOIN orchestration_events first ON first.sequence = w.position
    ORDER BY w.position
  `;

const decodeStart = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ThreadTurnStartRequestedPayload),
);

/** Why a message that was never sent must not be sent now, or null. */
const heldBack = (row: WaitingRow): string | null => {
  if (row.messageId.startsWith(MANAGER_PHASE_PREFIX))
    return "An approved phase is only ever sent once. Its manager has to assign it again.";
  if (row.stopped) return "The agent was stopped while this message waited.";
  if (row.projectClosed || row.archivedAt !== null)
    return "The agent was archived while this message waited.";
  if (row.settledAt !== null) return "The agent was settled while this message waited.";
  if (row.needsUser) return "The agent is waiting for an approval or an answer from the user.";
  // Startup continues the turn it interrupted, and that must not run alongside this.
  if (row.sessionStatus === "starting") return "The agent is resuming its interrupted turn.";
  if (row.overtaken) return "The agent already worked on a later message.";
  if (row.attempts >= MAX_RESENDS)
    return `The server stopped ${row.attempts + 1} times before it could send this message.`;
  return null;
};

const INSTRUCTION_PREFIX = "cp-managed-send:instruction-";

/** The coordinator turn's claim behind an instruction, whether it was sent at once or queued. */
const instructionClaim = (row: WaitingRow) => {
  const queued = `${AGENT_SEND_MESSAGE_PREFIX}${row.threadId}:managed-v2:`;
  const command = row.messageId.startsWith(queued)
    ? row.messageId.slice(queued.length)
    : row.requestedBy;
  return command?.startsWith(INSTRUCTION_PREFIX) ? command.slice(INSTRUCTION_PREFIX.length) : null;
};

export interface WaitingMessage {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly source: OrchestrationMessageSource | null;
}

/**
 * Cold startup only: after orphaned sessions are settled, and before the server
 * accepts commands or its reactors run, so nothing can pass a waiting message.
 * The engine refuses both a send and a report while a Project is being moved, so
 * such a row stays for the next start.
 */
export const recoverWaitingStarts = Effect.fn("recoverWaitingStarts")(function* <E>(deps: {
  readonly sql: SqlClient.SqlClient;
  readonly engine: OrchestrationEngineShape;
  readonly messages: Pick<ProjectionThreadMessageRepositoryShape, "getByMessageId">;
  /** Threads with a provider session in this process keep their messages. */
  readonly live: ReadonlySet<string>;
  /** Whether the sender may no longer give this agent work. */
  readonly obsolete: (message: WaitingMessage) => Effect.Effect<boolean, E>;
}) {
  const { sql, engine } = deps;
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

  /** The thread that hears about a message whose sender gets no result back. */
  const noticeThread = (row: WaitingRow, source: OrchestrationMessageSource | null) =>
    Effect.gen(function* () {
      if (source?.kind !== "agent" || source.replyTo || source.scheduleId) return null;
      if (row.messageId.startsWith(AGENT_PUSH_MESSAGE_PREFIX)) return null;
      const [local] = yield* sql<{ id: ThreadId }>`
        SELECT thread_id AS id FROM projection_threads
        WHERE thread_id IN (${source.threadId ?? null}, ${row.coordinatorId})
          AND thread_id <> ${row.threadId} AND deleted_at IS NULL AND archived_at IS NULL
        ORDER BY thread_id = ${source.threadId ?? null} DESC LIMIT 1`;
      return local?.id ?? null;
    });

  /**
   * Records the one outcome. The failure removes the row in its own commit, so
   * it comes last. Every id is fixed, so a restart in between repeats nothing.
   */
  const report = (
    row: WaitingRow,
    source: OrchestrationMessageSource | null,
    text: string,
    reason: string | null,
  ) =>
    Effect.gen(function* () {
      const fromUser = source?.kind !== "agent";
      const unconfirmed = reason === null;
      const summary = unconfirmed
        ? "Message interrupted by restart"
        : "Message was not sent after a restart";
      const detail = !unconfirmed
        ? `Control Plane restarted before this message was sent. ${reason} It was not sent. Send it again if it still applies.`
        : fromUser
          ? "Control Plane restarted before this message was confirmed as started. It was not sent again. Check the conversation, then send it again if needed."
          : "Control Plane restarted while this message was being handed to the agent, so it may have arrived. It was not sent again. Check what the agent did before sending it again.";
      const listener = yield* noticeThread(row, source);
      if (listener !== null)
        yield* append({
          id: `cp-waiting-notice:${row.sequence}`,
          threadId: listener,
          kind: "agent-send.dropped",
          summary: `${unconfirmed ? "Message may not have arrived" : "Message was not sent"}: ${row.title}`,
          payload: { messageId: row.messageId, detail: `${detail}\n\nTo "${row.title}": ${text}` },
        });
      yield* append({
        id: `cp-waiting-failed:${row.sequence}`,
        threadId: row.threadId,
        kind: "provider.turn.start.failed",
        summary,
        payload: {
          requestId: row.messageId,
          detail,
          // Bars the automatic second attempt that a failed result otherwise gets.
          ...(unconfirmed && row.messageId.startsWith(AGENT_PUSH_MESSAGE_PREFIX)
            ? { resultDelivery: "uncertain" }
            : {}),
        },
      });
    });

  const recover = Effect.fnUntraced(function* (row: WaitingRow) {
    const { threadId, messageId } = row;
    const message = Option.getOrNull(yield* deps.messages.getByMessageId({ messageId }));
    // Nobody is left to tell, or the message already has its outcome.
    if (row.start === null || message === null || row.concluded)
      return yield* removeWaitingStart(sql, threadId, messageId);
    const source = message.source ?? null;
    // The user stopped their own message. That is not news to them.
    if (row.stopped && source?.kind !== "agent")
      return yield* removeWaitingStart(sql, threadId, messageId);
    if (row.handedOverAt !== null) return yield* report(row, source, message.text, null);
    // A result has its own retry, which takes the whole batch and checks every
    // hold again. It gets one, so only a second interruption is handled here.
    if (messageId.startsWith(AGENT_PUSH_MESSAGE_PREFIX) && !row.retried)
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
    const claim = instructionClaim(row);
    const reason =
      heldBack(row) ??
      (claim !== null && source?.kind === "agent"
        ? yield* instructionBlock(sql, claim, source.threadId ?? "", threadId, true)
        : null) ??
      ((yield* deps.obsolete({ threadId, messageId, source }))
        ? "Its sender no longer manages this agent."
        : null);
    if (reason !== null) return yield* report(row, source, message.text, reason);

    const start = yield* decodeStart(row.start);
    const createdAt = yield* nowIso;
    // A turn that no process runs would take this message as a steer.
    if (row.activeTurnId !== null || row.sessionStatus === "running")
      yield* engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make(`cp-waiting-session:${row.sequence}`),
        threadId,
        session: {
          threadId,
          status: "error",
          providerName: row.providerName,
          ...(row.providerInstanceId ? { providerInstanceId: row.providerInstanceId } : {}),
          runtimeMode: row.runtimeMode ?? start.runtimeMode,
          activeTurnId: null,
          lastError: "Provider session did not survive a server restart.",
          updatedAt: createdAt,
        },
        createdAt,
      });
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

  for (const row of yield* listWaitingStarts(sql)) {
    if (deps.live.has(row.threadId)) continue;
    // One message that cannot be recovered keeps its row and never holds up the rest.
    yield* recover(row).pipe(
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
  }
});
