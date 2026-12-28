import {
  currentHandoffs,
  pendingInterruption,
  recoveryPrefix,
  recoveryWake,
} from "./handoffRecovery.ts";
import * as ServerSettings from "../serverSettings.ts";
import { managerPhases, decodeRoute } from "./managerPhases.ts";
import { boundManagerPlacement } from "../agentMachines/verifiedManagerCreator.ts";
import { isCapacityShortage } from "../agentMachines/launchCheck.ts";
import { AgentAdmission } from "../agentMachines/admission.ts";
/**
 * AgentCompletionReactor - delivers each agent request's result to the thread
 * that asked for it. Fork-owned.
 *
 * A pass over a Project has two phases:
 * 1. Every finished request whose result is still owed is appended into its
 *    recipient at once (frozen when the agent finished). A request that ended
 *    with no reply, and was answered by a later turn no message started, owes
 *    that reply once more.
 * 2. Each idle thread starts its oldest pending delivery: a batch of results, a
 *    `cp_thread_send` that was held for it, or a Project schedule's prompt.
 *
 * Receipts are the ledger (see `agentProtocol.ts`), so a pass is idempotent
 * and a restart recomputes what is owed. Worker results are event-driven. Parked
 * deliveries and phases also retry every few seconds, since freed memory has no event.
 *
 * @module AgentCompletionReactor
 */
import {
  CommandId,
  EventId,
  MessageId,
  canManageAgent,
  assistantAskIdOf,
  isReachRequestId,
  isScheduleMessageId,
  REACH_RESULT_ACTIVITY_KIND,
  type ReachResultActivityPayload,
  isStatusMessageId,
  statusStallMinutesOf,
  type OrchestrationEvent,
  type OrchestrationSession,
  type OrchestrationThreadActivityTone,
  type ProviderInstanceId,
  type RuntimeMode,
  type ProjectAssistant,
  type ProjectId,
  ThreadId,
  TurnId,
} from "@cp/contracts";
import { makeDrainableWorker } from "@cp/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import type { Fragment } from "effect/unstable/sql/Statement";

import {
  RemoteAgentStore,
  type RemoteAgentStoreError,
  type RemoteAgentStoreShape,
  type RemoteAgentRecord,
} from "../agentMachines/RemoteAgentStore.ts";
import { withRemoteAgentLock } from "../agentMachines/remoteAgentLock.ts";
import type { ProjectionRepositoryError } from "../persistence/Errors.ts";
import { ProjectionProjectRepositoryLive } from "../persistence/Layers/ProjectionProjects.ts";
import { ProjectionThreadActivityRepositoryLive } from "../persistence/Layers/ProjectionThreadActivities.ts";
import { ProjectionThreadRepositoryLive } from "../persistence/Layers/ProjectionThreads.ts";
import { ProjectionThreadSessionRepositoryLive } from "../persistence/Layers/ProjectionThreadSessions.ts";
import { ProjectionTurnRepositoryLive } from "../persistence/Layers/ProjectionTurns.ts";
import { ProjectionProjectRepository } from "../persistence/Services/ProjectionProjects.ts";
import { ProjectionThreadActivityRepository } from "../persistence/Services/ProjectionThreadActivities.ts";
import {
  ProjectionThreadRepository,
  type ProjectionThread,
} from "../persistence/Services/ProjectionThreads.ts";
import { ProjectionThreadSessionRepository } from "../persistence/Services/ProjectionThreadSessions.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import {
  ProjectionThreadMessageRepositoryLive,
  resultBatch,
} from "../persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionThreadMessageRepository } from "../persistence/Services/ProjectionThreadMessages.ts";
import { forkParked } from "../serverActivation.ts";
import { AgentLineage } from "./agentLineage.ts";
import {
  AGENT_CONTINUATION_PREFIX,
  AGENT_DELIVERY_START_PREFIX,
  AGENT_DELIVERY_RETRY_PREFIX,
  REGISTRY_RETRY_PREFIX,
  AGENT_SEND_MESSAGE_PREFIX,
  AGENT_STOP_PREFIX,
  AGENT_PUSH_MESSAGE_PREFIX,
  capacityWaitId,
  agentDeliveryRetryId,
  agentDeliveryStartId,
  agentPushFailedId,
  agentPushId,
  isDeliveryReport,
  isUndeliveredReport,
  AGENT_QUEUED_START_GRACE_MS,
  REQUEST_JOINED_KIND,
} from "./agentProtocol.ts";
import {
  followsDeliveryStart,
  formatAgentResult,
  isDeliveryIdle,
  makeAgentPushQueries,
  openMessageQuestions,
  type AgentDelivery,
  type AgentResult,
  type OwedResult,
} from "./agentPushes.ts";
import {
  answerMarks,
  markedAnswer,
  PROJECT_QUESTION_START,
  shownQuestion,
  shownReply,
} from "./answerMarks.ts";
import {
  closedQuestions,
  formatProjectAnswer,
  formatUnanswerable,
  questionClosed,
  lastResumeAttempt,
  resumesAfterRestart,
} from "./projectQuestions.ts";
import { isOrchestrationCommandRejection } from "./Errors.ts";
import { cutSendProjects, pruneCutSends, reportCutSends } from "./cutSends.ts";
import { droppedNotice, handOverResults, isHandedOverId, supersededId } from "./resultHandover.ts";
import { agentStartBlock } from "./sessionStop.ts";
import { readServerStart } from "./instructionAge.ts";
import { makeUndeliveredSends, stopsReportedAfter } from "./undeliveredSends.ts";
import {
  isAbandonedStart,
  recoverWaitingStarts,
  reportUnconfirmedStarts,
  type DeferredStarts,
  type LostRequest,
  type WaitingMessage,
} from "./waitingStarts.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "./Services/OrchestrationEngine.ts";

/** Starts with a row of their own are left to `waitingStarts.ts`, which knows how far they got. */
const notRecorded = (sql: SqlClient.SqlClient, threadId: Fragment, messageId: Fragment) =>
  sql`NOT EXISTS (SELECT 1 FROM waiting_turn_starts recorded
    WHERE recorded.thread_id = ${threadId} AND recorded.message_id = ${messageId})`;

/**
 * User messages an exited server accepted but never recorded as started, oldest
 * first. A thread keeps one pending slot and each new message replaces it, so
 * the slot only finds the threads. Their messages come from the start requests
 * after the last turn or Stop: an earlier one may have run inside that turn
 * without a record of its own. Messages with any recorded outcome are left out.
 * A wrong notice invites the user to send a delivered message twice, so any
 * message that may have been delivered is left out as well. Event order decides
 * that: message and turn times mix client and server clocks.
 */
const lostUserMessages = (sql: SqlClient.SqlClient) =>
  sql<{ threadId: string; requestId: string }>`
    SELECT m.thread_id AS threadId, m.message_id AS requestId
    FROM projection_turns p
    -- CROSS JOIN keeps SQLite on the few waiting rows instead of every event.
    CROSS JOIN projection_threads t ON t.thread_id = p.thread_id
    LEFT JOIN projection_thread_sessions s ON s.thread_id = p.thread_id
    CROSS JOIN orchestration_events e ON e.aggregate_kind = 'thread' AND e.stream_id = p.thread_id
      AND e.event_type = 'thread.turn-start-requested'
      AND e.sequence > COALESCE((
        SELECT ran.sequence FROM orchestration_events ran
        WHERE ran.aggregate_kind = 'thread' AND ran.stream_id = p.thread_id
          AND ran.event_type = 'thread.session-set'
          AND json_extract(ran.payload_json, '$.session.status') IN ('running', 'stopped', 'interrupted')
        ORDER BY ran.sequence DESC LIMIT 1
      ), 0)
      -- Settling and moving a thread also stop its session. Neither is a Stop.
      AND e.sequence > COALESCE((
        SELECT MAX(halt.sequence) FROM orchestration_events halt
        WHERE halt.aggregate_kind = 'thread' AND halt.stream_id = p.thread_id
          AND halt.event_type IN ('thread.session-stop-requested', 'thread.turn-interrupt-requested')
          AND (halt.command_id GLOB 'session-stop-for-settle:*'
            OR halt.command_id GLOB 'cp-handoff-stop:*') IS NOT 1
      ), 0)
      -- Retention keeps start requests but drops the receipts and session events
      -- that prove delivery. Nothing that far back can be called lost.
      AND e.sequence > COALESCE((
        SELECT pruned_through_sequence FROM orchestration_retention_state WHERE id = 1
      ), 0)
    CROSS JOIN projection_thread_messages m ON m.thread_id = p.thread_id
      AND m.message_id = json_extract(e.payload_json, '$.messageId')
    WHERE p.turn_id IS NULL AND p.state = 'pending' AND p.checkpoint_turn_count IS NULL
      AND m.role = 'user' AND json_extract(m.source_json, '$.kind') IS NOT 'agent'
      AND t.deleted_at IS NULL AND t.archived_at IS NULL
      AND s.status IS NOT 'starting'
      AND ${notRecorded(sql, sql`m.thread_id`, sql`m.message_id`)}
      -- Sent during a turn that has since ended: the turn may have taken it in
      -- and left no receipt, as versions before those receipts did.
      AND NOT (
        COALESCE((
          SELECT json_extract(prior.payload_json, '$.session.status') FROM orchestration_events prior
          WHERE prior.aggregate_kind = 'thread' AND prior.stream_id = p.thread_id
            AND prior.event_type = 'thread.session-set' AND prior.sequence < e.sequence
          ORDER BY prior.sequence DESC LIMIT 1
        ), '') = 'running'
        AND EXISTS (
          SELECT 1 FROM orchestration_events ended
          WHERE ended.aggregate_kind = 'thread' AND ended.stream_id = p.thread_id
            AND ended.event_type = 'thread.session-set' AND ended.sequence > e.sequence
        )
      )
      -- A turn keeps its prompt, so it still counts without its session events.
      AND NOT EXISTS (
        SELECT 1 FROM projection_turns ran
        JOIN projection_thread_messages lm ON lm.message_id = ran.pending_message_id
        WHERE ran.thread_id = m.thread_id AND ran.turn_id IS NOT NULL AND lm.rowid >= m.rowid
      )
      AND NOT EXISTS (
        SELECT 1 FROM projection_thread_activities done
        WHERE done.thread_id = m.thread_id
          AND done.kind IN ('provider.turn.start.failed', 'agent-send.dropped',
            'provider.user-steer.accepted', 'context-compaction')
          -- A message that still holds the slot was requested again after a failure.
          AND (done.kind <> 'provider.turn.start.failed' OR m.message_id <> p.pending_message_id)
          AND COALESCE(json_extract(done.payload_json, '$.requestId'),
            json_extract(done.payload_json, '$.messageId')) = m.message_id
      )
    GROUP BY m.thread_id, m.message_id
    ORDER BY MIN(e.sequence)
  `;

/**
 * Threads whose waiting user message was followed by a Stop that an exited
 * server never finished. Nothing else clears that slot, and a held slot blocks
 * settling, archiving, moving the Project and draining the service.
 */
const unfinishedUserStops = (sql: SqlClient.SqlClient) =>
  sql<{
    threadId: string;
    requestId: string;
    providerName: string | null;
    providerInstanceId: ProviderInstanceId | null;
    runtimeMode: RuntimeMode;
    lastError: string | null;
  }>`
    SELECT p.thread_id AS threadId, p.pending_message_id AS requestId,
      s.provider_name AS providerName, s.provider_instance_id AS providerInstanceId,
      COALESCE(s.runtime_mode, t.runtime_mode) AS runtimeMode, s.last_error AS lastError
    FROM projection_turns p
    CROSS JOIN projection_threads t ON t.thread_id = p.thread_id
    LEFT JOIN projection_thread_sessions s ON s.thread_id = p.thread_id
    CROSS JOIN projection_thread_messages m ON m.thread_id = p.thread_id
      AND m.message_id = p.pending_message_id
    WHERE p.turn_id IS NULL AND p.state = 'pending' AND p.checkpoint_turn_count IS NULL
      AND m.role = 'user' AND json_extract(m.source_json, '$.kind') IS NOT 'agent'
      AND t.deleted_at IS NULL AND t.archived_at IS NULL
      AND COALESCE(s.status, 'ready') NOT IN ('starting', 'running') AND s.active_turn_id IS NULL
      AND (
        SELECT MAX(halt.sequence) FROM orchestration_events halt
        WHERE halt.aggregate_kind = 'thread' AND halt.stream_id = p.thread_id
          AND halt.event_type IN ('thread.session-stop-requested', 'thread.turn-interrupt-requested')
          AND (halt.command_id GLOB 'session-stop-for-settle:*'
            OR halt.command_id GLOB 'cp-handoff-stop:*') IS NOT 1
      ) > (
        SELECT MAX(sent.sequence) FROM orchestration_events sent
        WHERE sent.aggregate_kind = 'thread' AND sent.stream_id = p.thread_id
          AND sent.event_type = 'thread.turn-start-requested'
      )
  `;

/**
 * Cold process startup only, before any new starts can be dispatched. A
 * provider command accepted by the old process is not replayed. Fail that
 * request once instead of resending it or stealing a delayed live start.
 */
export const recoverUnadoptedAsks = Effect.fn("recoverUnadoptedAsks")(function* (
  protectedThreads: ReadonlySet<ThreadId>,
  /** Threads with a provider session here. The others may only be marked to continue a turn. */
  live: ReadonlySet<ThreadId> = protectedThreads,
  /** Looks at this one start of an exited process alone, in a server that already runs. */
  only?: { readonly threadId: ThreadId; readonly messageId: MessageId },
) {
  const skips = (threadId: ThreadId, messageId: string) =>
    only
      ? threadId !== only.threadId || messageId !== only.messageId
      : protectedThreads.has(threadId);
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* OrchestrationEngineService;
  // Read before the recovery below releases any pending slot.
  const lost = yield* lostUserMessages(sql);
  yield* reportUnconfirmedStarts({
    sql,
    engine,
    messages: yield* ProjectionThreadMessageRepository.pipe(
      Effect.provide(ProjectionThreadMessageRepositoryLive),
    ),
    tellLinkedManager: tellLinkedManager(
      engine,
      Option.getOrUndefined(yield* Effect.serviceOption(RemoteAgentStore)),
    ),
    live,
    only,
  }).pipe(
    Effect.ignoreCause({ log: true, message: "Could not report messages that may have been sent" }),
  );
  // A crash after the interrupt but before session shutdown can leave a
  // canceled slot behind. Record its cancellation without reporting a result.
  const canceled = yield* sql<{ threadId: string; requestId: string }>`
    SELECT p.thread_id AS threadId, p.pending_message_id AS requestId
    FROM projection_turns p
    JOIN projection_thread_messages m ON m.thread_id = p.thread_id AND m.message_id = p.pending_message_id
    JOIN orchestration_command_receipts stop
      ON stop.command_id = ${AGENT_STOP_PREFIX} || json_extract(m.source_json, '$.replyTo')
                            || ':' || p.thread_id || ':' || p.pending_message_id
    JOIN projection_threads t ON t.thread_id = p.thread_id
    LEFT JOIN projection_thread_sessions s ON s.thread_id = p.thread_id
    WHERE p.turn_id IS NULL AND p.state = 'pending' AND stop.status = 'accepted'
      AND m.role = 'user' AND json_extract(m.source_json, '$.kind') = 'agent'
      AND t.deleted_at IS NULL AND (s.status IS NULL OR s.status = 'ready')
      AND s.active_turn_id IS NULL
  `;
  for (const { threadId, requestId } of canceled) {
    const target = ThreadId.make(threadId);
    if (skips(target, requestId)) continue;
    const id = `cp-stopped-start:${requestId}`;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* engine.dispatch({
      type: "thread.activity.append",
      threadId: target,
      commandId: CommandId.make(id),
      createdAt,
      activity: {
        id: EventId.make(id),
        turnId: null,
        createdAt,
        tone: "info",
        kind: "agent-send.dropped",
        summary: "Agent request stopped before it started",
        payload: { messageId: requestId, requestId },
      },
    });
  }
  // Only a cold process may release an unadopted push. Keep the original
  // receipts so the normal bounded retry delivers exactly the same members.
  // Its event-order Stop check applies here too.
  const interrupted = yield* sql<{ threadId: string; requestId: string; attempt: string }>`
    SELECT p.thread_id AS threadId, p.pending_message_id AS requestId, c.command_id AS attempt
    FROM projection_turns p
    JOIN projection_threads t ON t.thread_id = p.thread_id
    LEFT JOIN projection_thread_sessions s ON s.thread_id = p.thread_id
    JOIN orchestration_command_receipts c ON c.aggregate_id = p.thread_id AND c.status = 'accepted'
      AND c.command_id = COALESCE(
        (SELECT retry.command_id FROM orchestration_command_receipts retry
          WHERE retry.command_id = ${AGENT_DELIVERY_RETRY_PREFIX} || p.pending_message_id),
        ${AGENT_DELIVERY_START_PREFIX} || p.pending_message_id)
    WHERE p.turn_id IS NULL AND p.state = 'pending' AND p.checkpoint_turn_count IS NULL AND p.pending_message_id GLOB ${AGENT_PUSH_MESSAGE_PREFIX + "*"}
      AND t.deleted_at IS NULL AND t.archived_at IS NULL
      AND (s.status IS NULL OR s.status IN ('ready', 'starting')) AND s.active_turn_id IS NULL
      AND ${notRecorded(sql, sql`p.thread_id`, sql`p.pending_message_id`)}
  `;
  for (const row of interrupted) {
    const threadId = ThreadId.make(row.threadId);
    if (skips(threadId, row.requestId)) continue;
    // A linked provider may have accepted the first send just before exit.
    // Missing adoption alone cannot authorize a replay of the batch.
    const members = yield* resultBatch(sql)({ messageId: MessageId.make(row.requestId) });
    const linked = members.some(
      (item) => item.source?.kind === "agent" && item.source.linkedResult,
    );
    const id = `cp-result-orphan:${row.attempt}`;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* engine.dispatch({
      type: "thread.activity.append",
      threadId,
      commandId: CommandId.make(id),
      createdAt,
      activity: {
        id: EventId.make(id),
        turnId: null,
        createdAt,
        tone: "error",
        kind: "provider.turn.start.failed",
        summary: "Agent result delivery interrupted by restart",
        payload: {
          requestId: row.requestId,
          ...(linked ? { resultDelivery: "uncertain" } : {}),
          detail: "The server exited before the provider adopted this result.",
        },
      },
    });
  }
  const asks = yield* sql<{ threadId: string; requestId: string }>`
    SELECT m.thread_id AS threadId, m.message_id AS requestId
    FROM projection_thread_messages m
    JOIN projection_threads t ON t.thread_id = m.thread_id
    LEFT JOIN projection_thread_sessions s ON s.thread_id = m.thread_id
    WHERE m.role = 'user' AND json_extract(m.source_json, '$.replyTo') IS NOT NULL
      AND json_extract(m.source_json, '$.kind') = 'agent'
      AND m.message_id NOT GLOB ${AGENT_PUSH_MESSAGE_PREFIX + "*"}
      AND t.deleted_at IS NULL AND t.archived_at IS NULL
      AND (s.status IS NULL OR s.status = 'ready') AND s.active_turn_id IS NULL
      AND ${notRecorded(sql, sql`m.thread_id`, sql`m.message_id`)}
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_command_receipts done
        WHERE done.command_id = ${AGENT_PUSH_MESSAGE_PREFIX} || m.thread_id || ':' || m.message_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_command_receipts stop
        WHERE stop.status = 'accepted'
          AND stop.command_id = ${AGENT_STOP_PREFIX} || json_extract(m.source_json, '$.replyTo')
                                || ':' || m.thread_id || ':' || m.message_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM projection_turns adopted
        JOIN projection_thread_messages lm ON lm.message_id = adopted.pending_message_id
        WHERE adopted.thread_id = m.thread_id AND adopted.turn_id IS NOT NULL
          AND (lm.message_id = m.message_id OR (lm.rowid > m.rowid AND ${followsDeliveryStart(sql)}))
      )
      AND NOT EXISTS (
        SELECT 1 FROM projection_thread_activities a WHERE a.thread_id = m.thread_id AND (
          (a.kind = 'provider.turn.start.failed' AND json_extract(a.payload_json, '$.requestId') = m.message_id)
          OR (a.kind = 'agent-send.dropped' AND json_extract(a.payload_json, '$.messageId') = m.message_id)
          OR (a.kind = ${REQUEST_JOINED_KIND} AND json_extract(a.payload_json, '$.requestId') = m.message_id)
        )
      )
      -- Direct sends, creates and held messages use different command ids.
      -- Only a committed start for this exact message proves acceptance.
      AND EXISTS (
        SELECT 1 FROM orchestration_events e
        JOIN orchestration_command_receipts c ON c.command_id = e.command_id
        WHERE e.aggregate_kind = 'thread' AND e.stream_id = m.thread_id
          AND e.event_type = 'thread.turn-start-requested' AND c.status = 'accepted'
          AND json_extract(e.payload_json, '$.messageId') = m.message_id
      )
  `;
  for (const ask of asks) {
    const threadId = ThreadId.make(ask.threadId);
    if (
      skips(threadId, ask.requestId) ||
      isScheduleMessageId(ask.requestId) ||
      isStatusMessageId(ask.requestId)
    )
      continue;
    const assistant = assistantAskIdOf(ask.requestId) !== null;
    const id = `cp-ask-orphan:${ask.requestId}`;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* engine.dispatch({
      type: "thread.activity.append",
      threadId,
      commandId: CommandId.make(id),
      createdAt,
      activity: {
        id: EventId.make(id),
        turnId: null,
        createdAt,
        tone: "error",
        kind: "provider.turn.start.failed",
        summary: assistant
          ? "Assistant request interrupted by restart"
          : "Agent request interrupted by restart",
        payload: {
          requestId: ask.requestId,
          detail: "The server restarted before the request started. Ask again.",
        },
      },
    });
  }
  // The user's own messages are never replayed either: the start may have
  // reached the provider just before the exit. Say so on the message instead
  // of leaving it pending. A starting session is settled with its own error.
  for (const { threadId: thread, requestId } of lost) {
    const threadId = ThreadId.make(thread);
    if (
      skips(threadId, requestId) ||
      isScheduleMessageId(requestId) ||
      isStatusMessageId(requestId)
    )
      continue;
    const id = `cp-user-orphan:${requestId}`;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* engine.dispatch({
      type: "thread.activity.append",
      threadId,
      commandId: CommandId.make(id),
      createdAt,
      activity: {
        id: EventId.make(id),
        turnId: null,
        createdAt,
        tone: "error",
        kind: "provider.turn.start.failed",
        summary: "Message interrupted by restart",
        payload: {
          requestId,
          detail:
            "Control Plane restarted before this message was confirmed as started. It was not sent again. Check the conversation, then send it again if needed.",
        },
      },
    });
  }
  // Record the outcome the Stop would have had. The user asked for it, so there
  // is nothing to report, and the stopped session releases the slot.
  for (const stop of yield* unfinishedUserStops(sql)) {
    const threadId = ThreadId.make(stop.threadId);
    if (
      skips(threadId, stop.requestId) ||
      isScheduleMessageId(stop.requestId) ||
      isStatusMessageId(stop.requestId)
    )
      continue;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* engine.dispatch({
      type: "thread.session.set",
      threadId,
      commandId: CommandId.make(`cp-user-stopped:${stop.requestId}`),
      createdAt,
      session: {
        threadId,
        status: "stopped",
        providerName: stop.providerName,
        ...(stop.providerInstanceId ? { providerInstanceId: stop.providerInstanceId } : {}),
        runtimeMode: stop.runtimeMode,
        activeTurnId: null,
        lastError: stop.lastError,
        updatedAt: createdAt,
      },
    });
  }
});

export class AgentCompletionReactor extends Context.Service<
  AgentCompletionReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /**
     * Cold startup only: sends or reports every message an exited server had
     * accepted and not finished delivering. `live` threads are left alone.
     */
    readonly recoverWaitingStarts: (live: ReadonlySet<string>) => Effect.Effect<void>;
    /** Resolves once every event committed so far has been handled. */
    readonly drain: Effect.Effect<void>;
    /**
     * Queues a pass for a Project. The remote agent bridge calls this after it
     * appends a result of its own, since that append is not an event the
     * reactor watches.
     */
    readonly enqueueProject: (projectId: ProjectId) => Effect.Effect<void>;
  }
>()("t3/orchestration/AgentCompletionReactor") {}

interface ActiveProject {
  readonly id: ProjectId;
  readonly assistant: ProjectAssistant;
}

/** Only the home registry can confirm a nonlocal creator's management role. */
export const linkedManager = Effect.fn("AgentCompletionReactor.linkedManager")(function* (
  store: RemoteAgentStoreShape,
  project: ActiveProject,
  owner: string,
) {
  const manager = Option.getOrNull(yield* store.get(owner));
  return manager?.manager === true &&
    manager.homeProjectId === project.id &&
    manager.creatorThreadId === project.assistant.coordinatorThreadId &&
    project.assistant.scope !== "global"
    ? manager
    : null;
});

/**
 * A lost Stop response leaves stoppingAt set until reconciliation. During
 * that window only a receipt already committed can close the request.
 */
export const managerResultBlocked = (manager: RemoteAgentRecord, pushId: string) =>
  !manager.resultReceipts?.includes(pushId) &&
  !manager.stoppingAt &&
  !manager.handoff &&
  !manager.waitId &&
  (manager.state === "lost" || manager.state === "settled");

export const sameManager = (manager: RemoteAgentRecord, current: RemoteAgentRecord) =>
  current.manager === true &&
  current.threadId === manager.threadId &&
  current.homeProjectId === manager.homeProjectId &&
  current.creatorThreadId === manager.creatorThreadId &&
  current.createdAt === manager.createdAt &&
  current.machineId === manager.machineId &&
  current.peerProjectId === manager.peerProjectId &&
  (current.peerCreatedAt ?? current.createdAt) === (manager.peerCreatedAt ?? manager.createdAt);

/**
 * Persist the receipt and the FIFO entry in the same registry write. The child
 * can still owe this result after a crash, even after the manager consumed it
 * or Stop discarded the queue. Do not start a turn here. The bridge checks
 * the peer's approval, input and workspace holds before starting the head.
 */
export const queueManagerResult = Effect.fn("AgentCompletionReactor.queueManagerResult")(function* (
  store: RemoteAgentStoreShape,
  engine: OrchestrationEngineShape,
  manager: RemoteAgentRecord,
  input: {
    readonly pushId: string;
    readonly linkedChild?: RemoteAgentRecord;
    /** For news without a request: it is queued only if `holds` under this agent's lock. */
    readonly condition?: {
      readonly threadId: string;
      readonly holds: Effect.Effect<boolean, RemoteAgentStoreError>;
    };
    readonly completed?: boolean;
    readonly replyPath: ReadonlyArray<ThreadId>;
    readonly sender: { readonly id: string; readonly title: string };
    readonly text: string;
    readonly createdAt: string;
  },
) {
  if (manager.threadId === input.sender.id) return false;
  const child = input.linkedChild;
  const admit = (worker?: RemoteAgentRecord) =>
    store.update(manager.threadId, (current) => {
      if (
        !sameManager(manager, current) ||
        current.state !== "open" ||
        current.stoppingAt ||
        current.handoff ||
        current.resultReceipts?.includes(input.pushId)
      )
        return current;
      return {
        ...current,
        resultReceipts: [...(current.resultReceipts ?? []), input.pushId],
        ...(input.completed &&
          (!worker || boundManagerPlacement(worker, current)) &&
          current.firstMessageAccepted &&
          current.firstMessageId &&
          current.firstMessageId === manager.firstMessageId &&
          input.replyPath.at(-2) === manager.threadId &&
          input.replyPath.at(-1) === input.sender.id && {
            resultAssignments: {
              ...current.resultAssignments,
              [input.pushId]: {
                assignment: current.firstMessageId,
                child: ThreadId.make(input.sender.id),
              },
            },
          }),
        ...(child && {
          resultPlacements: {
            ...current.resultPlacements,
            [input.pushId]: {
              threadId: child.threadId,
              machineId: child.machineId,
              peerProjectId: child.peerProjectId,
              createdAt: child.createdAt,
              peerCreatedAt: child.peerCreatedAt ?? child.createdAt,
            },
          },
        }),
        queuedSends: [
          ...current.queuedSends,
          {
            messageId: `cp-remote-send:${manager.threadId}:result:${encodeURIComponent(input.pushId)}`,
            sender: input.sender,
            replyPath: input.replyPath,
            text: input.text,
            replyTo: current.creatorThreadId,
            queuedAt: input.createdAt,
          },
        ],
      };
    });
  // Lifecycle dispatch may already have passed its idle check. Wait for its
  // commit, then take the child lock only in manager-to-worker order.
  const saved = yield* withRemoteAgentLock(
    manager.threadId,
    Effect.gen(function* () {
      const latest = Option.getOrNull(yield* store.get(manager.threadId));
      if (!latest || !sameManager(manager, latest)) return Option.none<RemoteAgentRecord>();
      const received = latest.resultReceipts?.includes(input.pushId);
      if (!received && (latest.state !== "open" || latest.stoppingAt || latest.handoff))
        return Option.none<RemoteAgentRecord>();
      if (!child && input.condition && !received) {
        const { threadId, holds } = input.condition;
        return yield* withRemoteAgentLock(
          threadId,
          Effect.gen(function* () {
            return (yield* holds) ? yield* admit() : Option.none<RemoteAgentRecord>();
          }),
        );
      }
      if (!child) return received ? Option.some(latest) : yield* admit();
      const request = child.inFlight;
      if (child.threadId !== input.sender.id || child.manager || !request)
        return Option.none<RemoteAgentRecord>();
      return yield* withRemoteAgentLock(
        child.threadId,
        Effect.gen(function* () {
          const current = Option.getOrNull(yield* store.get(child.threadId));
          if (
            !current ||
            current.threadId !== child.threadId ||
            current.manager ||
            current.state !== "open" ||
            current.creatorThreadId !== manager.threadId ||
            current.homeProjectId !== manager.homeProjectId ||
            current.machineId !== child.machineId ||
            current.peerProjectId !== child.peerProjectId ||
            current.createdAt !== child.createdAt ||
            (current.peerCreatedAt ?? current.createdAt) !==
              (child.peerCreatedAt ?? child.createdAt) ||
            current.stoppingAt ||
            current.handoff ||
            current.inFlight?.messageId !== request.messageId ||
            current.inFlight.suppressed ||
            current.inFlight.noResult ||
            current.inFlight.replyTo !== request.replyTo ||
            current.inFlight.answeredPeerMessageId !== request.answeredPeerMessageId
          )
            return Option.none<RemoteAgentRecord>();
          return received ? Option.some(latest) : yield* admit(current);
        }),
      );
    }),
  );
  if (
    Option.isNone(saved) ||
    !sameManager(manager, saved.value) ||
    !saved.value.resultReceipts?.includes(input.pushId)
  )
    return false;
  // A push id can be reused by a replacement child. Legacy linked receipts
  // without a source placement cannot prove delivery to this assignment.
  const source = saved.value.resultPlacements?.[input.pushId];
  if (
    child
      ? !source ||
        source.threadId !== child.threadId ||
        source.machineId !== child.machineId ||
        source.peerProjectId !== child.peerProjectId ||
        source.createdAt !== child.createdAt ||
        source.peerCreatedAt !== (child.peerCreatedAt ?? child.createdAt)
      : source !== undefined
  )
    return false;
  // A non-waking activity lets the coordinator see the handoff and consumes
  // the local reactor's push receipt only after the durable queue write.
  yield* engine.dispatch({
    type: "thread.activity.append",
    threadId: ThreadId.make(manager.creatorThreadId),
    commandId: CommandId.make(input.pushId),
    createdAt: input.createdAt,
    activity: {
      id: EventId.make(input.pushId),
      tone: "info",
      kind: "agent-results.queued",
      summary: "Result queued for linked manager",
      payload: {
        detail: `${input.sender.title} reported to ${manager.title}.`,
        agentThreadId: input.sender.id,
        managerThreadId: manager.threadId,
      },
      turnId: null,
      createdAt: input.createdAt,
    },
  });
  return true;
});

/** Puts the end of a lost message in the queue of the manager that sent it, once, as its result. */
const tellLinkedManager =
  (engine: OrchestrationEngineShape, store: RemoteAgentStoreShape | undefined) =>
  (request: LostRequest) =>
    Effect.gen(function* () {
      const { threadId, title, source } = request;
      const sender = source.replyTo ?? source.threadId;
      if (!store || !sender) return false;
      const manager = Option.getOrNull(yield* store.get(sender));
      if (
        manager?.manager !== true ||
        manager.homeProjectId !== request.projectId ||
        manager.creatorThreadId !== request.coordinatorId
      )
        return false;
      return yield* queueManagerResult(store, engine, manager, {
        pushId: agentPushId(threadId, request.messageId),
        replyPath: [...(source.replyPath ?? [sender]), threadId],
        sender: { id: threadId, title },
        text: formatAgentResult({
          agentTitle: title,
          agentThreadId: threadId,
          outcome: { kind: "failed", lastError: request.detail },
          text: `Your message was: ${request.text}`,
          questions: [],
        }),
        createdAt: DateTime.formatIso(yield* DateTime.now),
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("could not tell a manager on another machine", { cause }).pipe(
              Effect.as(false),
            ),
      ),
    );

/** Log and continue, so one bad request or recipient never blocks the rest. */
const warnOnFailure =
  (message: string, annotations: Record<string, unknown>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<void, never, R> =>
    effect.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(message, { ...annotations, cause: Cause.pretty(cause) }),
      ),
    );

type Terminal = Extract<OrchestrationEvent, { type: "thread.session-set" }>;
type PhaseOptions = NonNullable<Parameters<OrchestrationEngineShape["dispatch"]>[1]> & {
  readonly metadata: { readonly phaseDelivery: Terminal };
};

// A pass can coalesce several live notifications. Never reconstruct an event
// from the projection, or let a later sweep reuse an earlier notification.
export const resultPhaseOptions = (
  sql: SqlClient.SqlClient,
  terminals: readonly Terminal[],
  owed: OwedResult,
) =>
  Effect.gen(function* () {
    const candidates = terminals.filter(
      (event) =>
        !event.metadata.historyImport &&
        event.commandId?.startsWith("provider:") &&
        event.commandId.includes(":thread-session-set:") &&
        event.aggregateId === owed.agentThreadId &&
        event.payload.threadId === owed.agentThreadId &&
        event.payload.session.threadId === owed.agentThreadId &&
        event.payload.session.status === "ready" &&
        event.payload.session.activeTurnId === null,
    );
    if (!candidates.length) return;
    const rows = yield* sql<{ completed_at: string }>`
    SELECT t.completed_at FROM projection_turns t
    WHERE t.thread_id = ${owed.agentThreadId} AND t.pending_message_id = ${owed.requestId}
      AND t.state = 'completed' AND t.turn_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM projection_turns other WHERE other.thread_id=t.thread_id
        AND other.completed_at=t.completed_at AND other.turn_id<>t.turn_id)
    LIMIT 2`;
    if (rows.length !== 1) return;
    const matches = candidates.filter(
      (event) => event.payload.session.updatedAt === rows[0]?.completed_at,
    );
    const phaseDelivery = matches[0];
    if (matches.length !== 1 || !phaseDelivery) return;
    const options: PhaseOptions = { metadata: { phaseDelivery } };
    return options;
  });

const managedThread = (thread: ProjectionThread) => ({
  id: thread.threadId,
  projectId: thread.projectId,
  pinnedAt: thread.pinnedAt,
});

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const projects = yield* ProjectionProjectRepository;
  const threads = yield* ProjectionThreadRepository;
  const sessions = yield* ProjectionThreadSessionRepository;
  const turns = yield* ProjectionTurnRepository;
  const activities = yield* ProjectionThreadActivityRepository;
  const messages = yield* ProjectionThreadMessageRepository;
  const lineage = yield* AgentLineage;
  const remoteStore = yield* Effect.serviceOption(RemoteAgentStore);
  const sql = yield* SqlClient.SqlClient;
  const queries = makeAgentPushQueries(sql);
  const undelivered = makeUndeliveredSends(sql, engine, yield* readServerStart(sql));
  // Read before the server takes commands. After a failure, the first use tries again.
  let reportedAfter = yield* stopsReportedAfter(sql).pipe(Effect.orElseSucceed(() => undefined));

  const phases = managerPhases(sql);
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const admission = Option.getOrUndefined(yield* Effect.serviceOption(AgentAdmission));
  // Startup resumes cut-off turns after this, so later attempts are this server run's own.
  const earlierAttempts = yield* lastResumeAttempt(sql);
  /** Starts, by sequence, that a restart left waiting and this server has not decided on yet. */
  const putAside = new Set<number>();
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const getThread = (threadId: ThreadId) =>
    threads.getById({ threadId }).pipe(Effect.map(Option.getOrNull));

  const appendActivity = (input: {
    readonly id: string;
    readonly additionalAgentResults?: readonly MessageId[];
    readonly threadId: ThreadId;
    readonly tone: OrchestrationThreadActivityTone;
    readonly kind: string;
    readonly summary: string;
    readonly detail: string;
    readonly messageId?: string;
    readonly createdAt: string;
  }) =>
    engine.dispatch(
      {
        type: "thread.activity.append",
        commandId: CommandId.make(input.id),
        threadId: input.threadId,
        activity: {
          id: EventId.make(input.id),
          tone: input.tone,
          kind: input.kind,
          summary: input.summary,
          payload: {
            detail: input.detail,
            ...(input.messageId ? { messageId: input.messageId } : {}),
          },
          turnId: null,
          createdAt: input.createdAt,
        },
        createdAt: input.createdAt,
      },
      input.additionalAgentResults
        ? { additionalAgentResults: input.additionalAgentResults }
        : undefined,
    );

  // Set once `enqueue` exists below; a typed indirection keeps inference acyclic.
  let enqueueOther: (projectId: ProjectId) => Effect.Effect<void> = () => Effect.void;

  /**
   * Whether `recipient` is the cross-Project Assistant, which asks every
   * coordinator and so takes results from outside its own Project.
   */
  const isLiveGlobalAssistant = (recipient: ProjectionThread) =>
    projects.getById({ projectId: recipient.projectId }).pipe(
      Effect.map((row) => {
        const marker = Option.getOrNull(row)?.assistant;
        return (
          marker?.scope === "global" &&
          marker.archivedAt == null &&
          (marker.coordinatorThreadId === recipient.threadId || recipient.pinnedAt !== null)
        );
      }),
    );

  /**
   * Who takes the answer to a question from another Project's coordinator: the
   * thread that asked, or the coordinator that replaced it. An archived Project
   * keeps the answer until it is unarchived. Null for any other request.
   */
  const askingCoordinator = Effect.fn("AgentCompletionReactor.askingCoordinator")(function* (
    agent: ProjectionThread,
    replyTo: ThreadId,
  ) {
    const asker = yield* getThread(replyTo);
    if (asker === null || asker.projectId === agent.projectId) return null;
    const home = Option.getOrNull(yield* projects.getById({ projectId: asker.projectId }));
    if (!home?.assistant || home.assistant.scope === "global" || home.deletedAt !== null)
      return null;
    const target = home.assistant.coordinatorThreadId;
    const recipient = target === replyTo ? asker : yield* getThread(target);
    return recipient?.projectId === home.projectId &&
      recipient.deletedAt === null &&
      recipient.archivedAt === null
      ? { target, projectId: home.projectId }
      : null;
  });

  /**
   * The part of a result that may leave the Project: its last reply with one
   * complete marked answer to the question. A continuation is looked up by its question, and
   * with no answer it only repeats what the asker was already told.
   */
  const answerTo = Effect.fn("AgentCompletionReactor.answerTo")(function* (
    { agentThreadId, requestId }: OwedResult,
    result: AgentResult,
  ) {
    const turnId = requestId.startsWith(AGENT_CONTINUATION_PREFIX)
      ? TurnId.make(requestId.slice(AGENT_CONTINUATION_PREFIX.length))
      : null;
    const questionId = turnId
      ? (Option.getOrNull(yield* turns.getContinuationRequest({ threadId: agentThreadId, turnId }))
          ?.messageId ?? requestId)
      : requestId;
    const marks = (text: string) => markedAnswer(questionId, text) !== null;
    const marked =
      !result.text || marks(result.text)
        ? result.text
        : (yield* queries.readAgentReplies({
            agentThreadId,
            requestId,
            containing: answerMarks(questionId).open,
          })).find(marks);
    return {
      questionId,
      result: { ...result, text: marked ?? result.text },
      repeatsNoAnswer: turnId !== null && !marked,
    };
  });

  /** The recipient if it can still take the result, else the coordinator. */
  const resolveTarget = Effect.fn("AgentCompletionReactor.resolveTarget")(function* (
    project: ActiveProject,
    agent: ProjectionThread,
    replyTo: ThreadId,
  ) {
    const coordinatorId = project.assistant.coordinatorThreadId;
    // Requests persisted before manager routing can still name the coordinator.
    const worker = agent.pinnedAt === null && agent.threadId !== coordinatorId;
    const creator = worker ? yield* lineage.creatorOf(agent.threadId) : null;
    const owner =
      project.assistant.scope !== "global" && creator !== coordinatorId ? creator : null;
    const requested = replyTo === coordinatorId && owner !== null ? owner : replyTo;
    const recipient = yield* getThread(requested);
    if (
      requested === replyTo &&
      recipient !== null &&
      recipient.deletedAt === null &&
      recipient.archivedAt === null &&
      recipient.projectId !== project.id &&
      (yield* isLiveGlobalAssistant(recipient))
    ) {
      // Its pass starts the delivery; nothing in this Project's pass would.
      yield* enqueueOther(recipient.projectId);
      return { target: replyTo, blockedManagerId: undefined, manager: null };
    }
    const manager =
      recipient === null &&
      owner !== null &&
      requested === owner &&
      owner !== agent.threadId &&
      Option.isSome(remoteStore)
        ? yield* linkedManager(remoteStore.value, project, owner)
        : null;
    // A stopped or settled manager cannot act on a result, so the coordinator takes it.
    const halt =
      recipient !== null && requested !== coordinatorId
        ? (yield* agentStartBlock(sql, requested, true))?.reason
        : undefined;
    const usable =
      recipient !== null &&
      recipient.deletedAt === null &&
      recipient.archivedAt === null &&
      recipient.projectId === project.id &&
      (requested === coordinatorId ||
        (halt !== "stopped" &&
          recipient.settledAt === null &&
          canManageAgent(project, managedThread(recipient), {
            ...managedThread(agent),
            createdByThreadId: creator,
          })));
    return {
      manager,
      target: usable ? requested : coordinatorId,
      blockedManagerId: !usable && owner !== null ? owner : undefined,
    };
  });

  const deliverResult = Effect.fn("AgentCompletionReactor.deliverResult")(function* (
    project: ActiveProject & { readonly title: string },
    owed: OwedResult,
    terminals: readonly Terminal[],
  ) {
    const { agentThreadId, requestId } = owed;
    const [agent, result] = yield* Effect.all([
      getThread(agentThreadId),
      queries.readAgentResult({ agentThreadId, requestId }),
    ]);
    if (agent === null || result === null) return;
    // The resumed turn still answers. Its end, or the end of its session, starts a pass.
    if (yield* resumesAfterRestart(sql, agentThreadId, earlierAttempts)) return;
    // Whoever gets the whole reply gets it as the user sees it.
    const reply = result.text && (yield* shownReply(sql, agentThreadId, result.text));
    const pushId = agentPushId(agentThreadId, requestId);
    const createdAt = yield* nowIso;
    if (isReachRequestId(requestId)) {
      // Owed to a thread on another server, which collects it by this id.
      // The activity is the ledger: its push id marks the request handled.
      const text = formatAgentResult({
        agentTitle: agent.title,
        agentThreadId,
        outcome: result.outcome,
        text: reply,
        questions: openMessageQuestions(
          yield* activities.listUserInputLifecycleByThreadId({ threadId: agentThreadId }),
        ),
        statusNote: undefined,
      });
      const payload: ReachResultActivityPayload = {
        detail: "Kept for the server that asked; it collects the answer when it next checks.",
        replyTo: owed.replyTo,
        text,
      };
      yield* engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(pushId),
        threadId: agentThreadId,
        activity: {
          id: EventId.make(pushId),
          tone: "info",
          kind: REACH_RESULT_ACTIVITY_KIND,
          summary: "Answer sent to the Assistant on another machine",
          payload,
          turnId: null,
          createdAt,
        },
        createdAt,
      });
      return;
    }
    const asking =
      project.assistant.scope === "global" ? null : yield* askingCoordinator(agent, owed.replyTo);
    // Its Project's pass starts the delivery; nothing in this one would.
    if (asking) yield* enqueueOther(asking.projectId);
    const answered = asking ? yield* answerTo(owed, result) : null;
    // A replaced coordinator can have a private title, so another Project sees only this one.
    const senderTitle = asking ? project.title : agent.title;
    if (answered?.repeatsNoAnswer) {
      yield* appendActivity({
        id: pushId,
        threadId: agentThreadId,
        tone: "info",
        kind: "agent-results.undelivered",
        summary: "No answer sent",
        detail:
          "The coordinator that asked already knows there was no answer, and this turn did not mark one.",
        createdAt,
      });
      return;
    }
    const route = asking
      ? { target: asking.target, blockedManagerId: undefined, manager: null }
      : yield* resolveTarget(project, agent, owed.replyTo);
    const { manager, blockedManagerId } = route;
    let target = route.target;
    let assistant = project.assistant;
    if (target === agentThreadId) {
      // Set as coordinator promoted the agent, or the thread that asked from
      // outside the Project is gone, so the result has nowhere to go.
      // The activity takes the push id, which marks the request handled.
      yield* appendActivity({
        id: pushId,
        threadId: agentThreadId,
        tone: "info",
        kind: "agent-results.undelivered",
        summary: "Result not delivered",
        detail:
          (yield* getThread(owed.replyTo))?.projectId === project.id
            ? "This thread became the coordinator, so its result for an earlier request was not sent."
            : "The thread that asked, or its Project, is no longer available, so the answer was not sent.",
        createdAt,
      });
      return;
    }
    const questions = openMessageQuestions(
      yield* activities.listUserInputLifecycleByThreadId({ threadId: agentThreadId }),
    );
    if (manager && Option.isSome(remoteStore) && !managerResultBlocked(manager, pushId)) {
      const queued = yield* queueManagerResult(remoteStore.value, engine, manager, {
        pushId,
        completed: result.outcome.kind === "finished" && owed.replyTo === manager.threadId,
        replyPath: [
          ...(owed.replyPath ?? (manager.threadId === owed.replyTo ? [owed.replyTo] : [])),
          agentThreadId,
        ],
        sender: { id: agentThreadId, title: agent.title },
        text: formatAgentResult({
          agentTitle: agent.title,
          agentThreadId,
          outcome: result.outcome,
          text: reply,
          questions,
          statusNote: undefined,
        }),
        createdAt,
      });
      if (queued) return;
      // Settlement can win while admission waits on the lifecycle lock. It
      // emits no local event, so resolve the coordinator again in this pass.
      const latest = Option.getOrNull(yield* remoteStore.value.get(manager.threadId));
      if (
        !latest ||
        !sameManager(manager, latest) ||
        latest.state !== "settled" ||
        !managerResultBlocked(latest, pushId)
      )
        return;
      const row = Option.getOrNull(yield* projects.getById({ projectId: project.id }));
      if (
        !row ||
        row.deletedAt !== null ||
        !row.assistant ||
        row.assistant.archivedAt != null ||
        row.assistant.scope === "global" ||
        (yield* lineage.creatorOf(agentThreadId)) !== manager.threadId
      )
        return;
      assistant = row.assistant;
      target = assistant.coordinatorThreadId;
      const coordinator = yield* getThread(target);
      if (
        !coordinator ||
        coordinator.projectId !== project.id ||
        coordinator.deletedAt !== null ||
        coordinator.archivedAt !== null ||
        coordinator.settledAt !== null ||
        target === agentThreadId
      )
        return;
    }
    yield* engine
      .dispatch(
        {
          type: "thread.message.user.append",
          commandId: CommandId.make(pushId),
          threadId: target,
          message: {
            messageId: MessageId.make(pushId),
            text: answered
              ? formatProjectAnswer({
                  questionId: answered.questionId,
                  project: project.title,
                  threadId: agentThreadId,
                  result: answered.result,
                  awaitsUser: questions.length > 0,
                })
              : formatAgentResult({
                  agentTitle: agent.title,
                  agentThreadId,
                  outcome: result.outcome,
                  text: reply,
                  questions,
                  blockedManagerId,
                  // The board may already describe a different request.
                  statusNote: undefined,
                }),
            attachments: [],
            // No replyTo: a pushed turn never owes a result of its own.
            source: {
              kind: "agent",
              threadId: agentThreadId,
              // Even a first assignment has a return edge. Preserve it across
              // restarts and never invent an owner on a rerouted result.
              replyPath: [
                ...(owed.replyPath ?? (target === owed.replyTo ? [target] : [])),
                agentThreadId,
              ],
              ...(senderTitle.trim().length > 0 ? { threadTitle: senderTitle } : {}),
            },
          },
          createdAt,
        },
        result.outcome.kind === "stopped" &&
          result.text === null &&
          !questions.length &&
          !blockedManagerId &&
          !manager &&
          !asking &&
          target === owed.replyTo
          ? { emptyStoppedNotice: { worker: agentThreadId, request: requestId } }
          : yield* resultPhaseOptions(sql, terminals, owed),
      )
      .pipe(
        Effect.catchIf(isOrchestrationCommandRejection, (error) =>
          Effect.logWarning("agent result append rejected", {
            agentThreadId,
            requestId,
            targetThreadId: target,
            detail: error.message,
          }).pipe(
            Effect.andThen(
              appendActivity({
                id: agentPushFailedId(agentThreadId, requestId),
                threadId: agentThreadId,
                tone: "error",
                kind: "agent-results.undelivered",
                summary: "Result not delivered",
                detail: error.message,
                createdAt,
              }),
            ),
          ),
        ),
      );
  });

  /**
   * Tells the asker once that its question will not be answered, because the
   * asked thread or Project is gone. It takes the answer's id, so no answer
   * can follow and a held question is dropped instead of started.
   */
  const closeQuestion = Effect.fn("AgentCompletionReactor.closeQuestion")(function* (
    projectTitle: string,
    {
      agentThreadId,
      requestId,
      replyTo,
    }: Pick<OwedResult, "agentThreadId" | "requestId" | "replyTo">,
  ) {
    const agent = yield* getThread(agentThreadId);
    const asking = agent && (yield* askingCoordinator(agent, replyTo));
    if (!asking) return;
    const pushId = agentPushId(agentThreadId, requestId);
    yield* engine
      .dispatch({
        type: "thread.message.user.append",
        commandId: CommandId.make(pushId),
        threadId: asking.target,
        message: {
          messageId: MessageId.make(pushId),
          text: formatUnanswerable({ project: projectTitle, threadId: agentThreadId }),
          attachments: [],
          source: {
            kind: "agent",
            threadId: agentThreadId,
            replyPath: [asking.target, agentThreadId],
            ...(projectTitle.trim().length > 0 ? { threadTitle: projectTitle } : {}),
          },
        },
        createdAt: yield* nowIso,
      })
      .pipe(
        Effect.catchIf(isOrchestrationCommandRejection, (error) =>
          Effect.logWarning("closed question notice rejected", {
            agentThreadId,
            requestId,
            detail: error.message,
          }),
        ),
      );
    yield* enqueueOther(asking.projectId);
  });

  const startDelivery = (
    delivery: AgentDelivery,
    commandId: string,
    createdAt: string,
    additionalAgentResults: readonly MessageId[],
    onlyIf: Effect.Effect<boolean, ProjectionRepositoryError | SqlError>,
  ) =>
    engine.dispatch(
      {
        type: "thread.turn.start",
        commandId: CommandId.make(commandId),
        threadId: delivery.threadId,
        // The decider reuses the appended message; this copy is not stored again.
        message: {
          messageId: delivery.messageId,
          role: "user",
          text: delivery.text,
          attachments: [],
          ...(delivery.source !== null ? { source: delivery.source } : {}),
        },
        runtimeMode: delivery.runtimeMode,
        interactionMode: delivery.interactionMode,
        createdAt,
      },
      { additionalAgentResults, onlyIf },
    );

  // A held request may outlive a manager assignment or a coordinator change.
  // Consume an obsolete start like Stop so restart cannot replay it as work.
  const obsoleteRequest = Effect.fn("AgentCompletionReactor.obsoleteRequest")(function* (
    project: ActiveProject | null,
    delivery: WaitingMessage,
    /** The message was sent at once instead of queued, so its id says nothing about its kind. */
    direct = false,
  ) {
    if (delivery.messageId.startsWith(recoveryPrefix)) {
      if (!project || project.assistant.coordinatorThreadId !== delivery.threadId) return true;

      const minutes = statusStallMinutesOf(
        Option.isSome(settings)
          ? (yield* settings.value.getSettings).statusStallMinutes
          : undefined,
      );
      const now = Date.parse(yield* nowIso);
      const owners = Option.isSome(remoteStore) ? yield* remoteStore.value.listForStatus : [];
      for (const row of yield* currentHandoffs(sql, owners, project.id, {
        activeOnly: true,
      })) {
        if (recoveryWake(row, now, minutes)?.id === delivery.messageId)
          return yield* pendingInterruption(sql, row);
      }
      return true;
    }
    const source = delivery.source;
    // A question between Projects needs a Project to answer it, and an asker that still waits.
    if (
      source?.kind === "agent" &&
      source.replyTo &&
      delivery.text.startsWith(PROJECT_QUESTION_START)
    )
      return !project || (yield* questionClosed(sql, delivery.threadId, delivery.messageId));
    if (
      (!direct && !delivery.messageId.startsWith(AGENT_SEND_MESSAGE_PREFIX)) ||
      source?.kind !== "agent" ||
      !source.replyTo ||
      source.replyTo !== source.threadId
    )
      return false;
    const workerId = source.handoffWorkerId;
    if (!project || project.assistant.scope === "global") return workerId !== undefined;
    const coordinator = project.assistant.coordinatorThreadId;
    const target = yield* getThread(delivery.threadId);
    if (!target) return true;
    if (workerId !== undefined) {
      if (
        source.threadId !== coordinator ||
        target.threadId === coordinator ||
        target.settledAt !== null ||
        target.pinnedAt === null
      )
        return true;
      const worker = yield* getThread(workerId);
      if (worker) {
        return (
          worker.projectId !== project.id ||
          worker.deletedAt !== null ||
          worker.archivedAt !== null ||
          worker.pinnedAt !== null ||
          workerId === coordinator ||
          (yield* lineage.creatorOf(workerId)) !== target.threadId
        );
      }
      if (Option.isNone(remoteStore)) return true;
      const record = Option.getOrNull(yield* remoteStore.value.get(workerId));
      return (
        !record ||
        record.homeProjectId !== project.id ||
        record.creatorThreadId !== target.threadId ||
        record.state !== "open"
      );
    }
    if (target.threadId === coordinator) return false;
    const creator = target.pinnedAt === null ? yield* lineage.creatorOf(target.threadId) : null;
    if (source.threadId === coordinator) return creator !== null && creator !== coordinator;
    const sender = yield* getThread(source.threadId);
    // Any agent may message one it created.
    if (direct && sender && creator === source.threadId)
      return (sender.deletedAt ?? sender.archivedAt ?? sender.settledAt) !== null;
    // Of the senders on other machines, only a manager placed there is known here: by the
    // agent it created, or by the id of its sends.
    if (
      direct &&
      !sender &&
      creator !== source.threadId &&
      !delivery.messageId.startsWith(`agent-message:${target.threadId}:`)
    )
      return false;
    if (!sender && Option.isSome(remoteStore)) {
      const remote = Option.getOrNull(yield* remoteStore.value.get(source.threadId));
      if (remote || creator === source.threadId) {
        return (
          remote?.manager !== true ||
          remote.homeProjectId !== project.id ||
          remote.creatorThreadId !== coordinator ||
          remote.threadId !== creator ||
          remote.state !== "open" ||
          !!remote.stoppingAt
        );
      }
    }
    // Cross-Project Assistant requests are independent of this reporting line.
    if (!sender || sender.projectId !== project.id) return false;
    return (
      sender.deletedAt !== null ||
      sender.archivedAt !== null ||
      sender.settledAt !== null ||
      !canManageAgent(project, managedThread(sender), {
        ...managedThread(target),
        createdByThreadId: creator,
      })
    );
  });

  /**
   * What may share a turn with others of its kind: a direct result, or a report
   * about messages that were not delivered. Its reply path is the agent alone.
   */
  const batchKind = ({ started, source, messageId, threadId }: AgentDelivery) => {
    if (
      started ||
      source?.kind !== "agent" ||
      !source.threadId ||
      source.replyTo ||
      source.answerTurnId ||
      !messageId.startsWith(agentPushId(source.threadId, "")) ||
      source.replyPath?.at(-1) !== source.threadId
    )
      return null;
    if (source.replyPath.length === 2 && source.replyPath[0] === threadId) return "result";
    return source.replyPath.length === 1 && isUndeliveredReport(messageId) ? "report" : null;
  };

  const fromAgent = ({ source }: AgentDelivery) => source?.kind === "agent" && !source.scheduleId;

  const scope = yield* Effect.scope;
  const cooling = new Set<MessageId>();
  // A controller recovery does not necessarily produce a domain event.
  // Remember only Projects, never stale delivery payloads or a prior permission.
  const parkedDeliveries = new Set<ProjectId>();
  // Threads that ran a turn in this process, so none is about to continue there.
  const ran = new Set<ThreadId>();
  // Projects with a thread that closed while it had a question to answer.
  const closing = new Set<ProjectId>();
  // When this server first saw a delivery wait behind another start, by Project.
  const heldBehindStart = new Map<ProjectId, Map<MessageId, number>>();
  /** Starts at most one delivery, and only into an idle thread. */
  const startNextDelivery = Effect.fn("AgentCompletionReactor.startNextDelivery")(function* (
    projectId: ProjectId,
    project: ActiveProject | null,
    recipientId: ThreadId,
    deliveries: ReadonlyArray<AgentDelivery>,
  ) {
    const createdAt = yield* nowIso;
    const heldSince = heldBehindStart.get(projectId) ?? new Map<MessageId, number>();
    let leftover: MessageId | undefined;
    /** Null once a delivery may start, else whether only a start that waits is in its way. */
    const inTheWay = Effect.gen(function* () {
      const session = Option.getOrNull(yield* sessions.getByThreadId({ threadId: recipientId }));
      const start = Option.getOrNull(
        yield* turns.getPendingTurnStartByThreadId({ threadId: recipientId }),
      );
      if (isDeliveryIdle(session, start, createdAt)) return null;
      if (start === null || !isDeliveryIdle(session, null, createdAt)) return "turn" as const;
      // Counted from here on: after a restart its own turn may still resume.
      const now = Date.parse(createdAt);
      const waitedLong =
        now - Date.parse(start.requestedAt) > AGENT_QUEUED_START_GRACE_MS &&
        deliveries.some(
          ({ messageId }) => now - (heldSince.get(messageId) ?? now) > AGENT_QUEUED_START_GRACE_MS,
        );
      if (!waitedLong || !(yield* isAbandonedStart(sql, recipientId, start.messageId)))
        return "start" as const;
      leftover = start.messageId;
      return null;
    });
    const blocked = yield* inTheWay;
    if (blocked) {
      // The end of a turn starts a pass. Nothing may follow a start that no turn takes.
      if (blocked === "start") {
        parkedDeliveries.add(projectId);
        heldBehindStart.set(projectId, heldSince);
        for (const { messageId, handled } of deliveries) {
          if (handled || heldSince.has(messageId)) continue;
          heldSince.set(messageId, Date.parse(createdAt));
          yield* Effect.logInfo("agent delivery waits behind another start", {
            threadId: recipientId,
            messageId,
          });
        }
      }
      return;
    }
    // A resumed turn reports ready before it runs. Its end starts a pass, and the
    // refresh looks again in case it never runs.
    if (!ran.has(recipientId) && (yield* resumesAfterRestart(sql, recipientId, earlierAttempts))) {
      parkedDeliveries.add(projectId);
      return;
    }
    if (leftover) {
      parkedDeliveries.add(projectId);
      // Its provider ran nothing for it, or an older release kept no record of it. What takes
      // its place would hide it from the next start, so it gets now what that start would do.
      yield* recoverUnadoptedAsks(new Set(), new Set(), {
        threadId: recipientId,
        messageId: leftover,
      }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provideService(OrchestrationEngineService, engine),
        Option.isSome(remoteStore)
          ? Effect.provideService(RemoteAgentStore, remoteStore.value)
          : (recovery) => recovery,
      );
      const start = yield* turns.getPendingTurnStartByThreadId({ threadId: recipientId });
      if (Option.isNone(start)) return yield* enqueueOther(projectId);
    }
    // Reconcile the whole recipient before selecting the FIFO prefix. A
    // handled result between two new ones must not force a second wake.
    const handled = deliveries.filter((delivery) => delivery.handled);
    const first = handled[0];
    if (first) {
      yield* appendActivity({
        id: agentDeliveryStartId(first.messageId),
        threadId: recipientId,
        additionalAgentResults: handled.slice(1).map((item) => item.messageId),
        tone: "info",
        kind: "agent-results.reconciled",
        summary: "Previously handled agent results",
        detail: `${handled.length} results already have completed turns in this thread.`,
        messageId: first.messageId,
        createdAt,
      });
    }
    // Nothing an agent sent restarts an agent that was stopped, or runs past an
    // approval. It stays in the thread and starts once the agent runs again or
    // the user has answered.
    const agentSent = deliveries.some((delivery) => !delivery.handled && fromAgent(delivery));
    const held = agentSent ? yield* agentStartBlock(sql, recipientId, false) : null;
    const isReport = (delivery: AgentDelivery) => isDeliveryReport(delivery.messageId, recipientId);
    const reportsHeld =
      deliveries.some((delivery) => !delivery.handled && isReport(delivery)) &&
      (yield* agentStartBlock(sql, recipientId, true, true)) !== null;
    // A stopped manager's results go to the coordinator and never come back to it.
    if (held?.reason === "stopped" && project) {
      const coordinator = yield* getThread(project.assistant.coordinatorThreadId);
      if (coordinator && coordinator.deletedAt === null && coordinator.archivedAt === null)
        yield* handOverResults(
          engine,
          project.assistant,
          deliveries.filter(
            (delivery) =>
              !delivery.handled && delivery.messageId.startsWith(AGENT_PUSH_MESSAGE_PREFIX),
          ),
        );
    }
    // Resuming an agent runs a turn, which starts a pass. Answering may not.
    if (held?.reason === "waiting") parkedDeliveries.add(projectId);
    // The query orders both first attempts and retries by append order.
    const pending = deliveries.filter(
      (delivery) =>
        !delivery.handled && !(held && fromAgent(delivery)) && !(reportsHeld && isReport(delivery)),
    );
    let waiting: Effect.Error<ReturnType<typeof startDelivery>> | undefined;
    const dropped = new Set<MessageId>();
    for (const [index, head] of pending.entries()) {
      if (dropped.has(head.messageId)) continue;
      const result = head.messageId.startsWith(AGENT_PUSH_MESSAGE_PREFIX);
      // Only a result may pass a request that is held for its own reasons.
      if (waiting && !result) continue;
      for (const id of yield* undelivered.resume(head)) dropped.add(id);
      if (dropped.has(head.messageId)) continue;
      const commandId = head.started ? agentDeliveryRetryId : agentDeliveryStartId;
      if (!(yield* obsoleteRequest(project, head))) {
        const followers: MessageId[] = [];
        let bytes = Buffer.byteLength(head.text);
        // Keep retries, requests, schedules and nonstandard routes as FIFO
        // boundaries. Direct returns, or reports, can share a turn with all edges intact.
        const kind = batchKind(head);
        if (kind !== null) {
          for (const next of pending.slice(index + 1, index + 16)) {
            bytes += Buffer.byteLength(next.text);
            if (batchKind(next) !== kind || bytes > 32 * 1024) break;
            followers.push(next.messageId);
          }
        }
        // Let startup rediscover deferred results immediately. Within a live
        // reactor, space repeated registry checks without blocking other Projects.
        const deferred = head.deferredSequence;
        if (deferred !== null && cooling.has(head.messageId)) return;
        const id = deferred !== null ? REGISTRY_RETRY_PREFIX + deferred : commandId(head.messageId);
        // The user can write while this pass still reads. Their message goes first.
        let overtaken = false;
        const stillFree = inTheWay.pipe(
          Effect.map((reason) => {
            overtaken = reason !== null;
            return !overtaken;
          }),
        );
        const refused = yield* startDelivery(head, id, createdAt, followers, stillFree).pipe(
          Effect.as(undefined),
          Effect.tapError((error) =>
            error._tag === "AgentCapacityDeferred" &&
            isCapacityShortage(error.detail) &&
            (head.messageId.startsWith(AGENT_PUSH_MESSAGE_PREFIX) ||
              (head.messageId.startsWith(AGENT_SEND_MESSAGE_PREFIX) &&
                head.source?.kind === "agent" &&
                head.source.replyTo)) &&
            !head.started
              ? appendActivity({
                  id: capacityWaitId(head.messageId),
                  threadId: recipientId,
                  kind: "agent-results.capacity-deferred",
                  tone: "info",
                  summary: "Agent delivery waiting for capacity",
                  detail: error.detail,
                  messageId: head.messageId,
                  createdAt,
                })
              : Effect.void,
          ),
          Effect.catch((error) =>
            result || (error._tag === "AgentCapacityDeferred" && isCapacityShortage(error.detail))
              ? Effect.fail(error)
              : Effect.succeed(error),
          ),
        );
        if (refused) {
          const behind = pending.slice(index + 1);
          const ended = yield* undelivered.dropRefused(
            head,
            behind,
            project?.assistant.coordinatorThreadId,
          );
          for (const id of ended) dropped.add(id);
          if (!ended.length) waiting = refused;
          continue;
        }
        if (overtaken) {
          parkedDeliveries.add(projectId);
          return;
        }
        for (const messageId of [head.messageId, ...followers]) heldSince.delete(messageId);
        if (head.started) {
          cooling.add(head.messageId);
          yield* Effect.sleep("5 seconds").pipe(
            Effect.andThen(() => {
              cooling.delete(head.messageId);
              return enqueueOther(projectId);
            }),
            Effect.forkIn(scope),
          );
        }
        return;
      }
      yield* appendActivity({
        id: commandId(head.messageId),
        threadId: recipientId,
        tone: "error",
        kind: "agent-send.dropped",
        summary: "Queued request blocked because management changed",
        detail: "Check the current owner before assigning this work again.",
        messageId: head.messageId,
        createdAt,
      });
    }
    if (waiting) return yield* Effect.fail(waiting);
  });

  /**
   * Tells each sender whose message a settle or Stop ended, then takes the message's
   * start id so it never runs. Both ids are fixed, so a restart in between
   * repeats neither. A sender on another machine is reported to the coordinator.
   */
  const reportSettledRequests = Effect.fn("AgentCompletionReactor.reportSettledRequests")(
    function* (
      project: { readonly id: ProjectId; readonly title: string },
      coordinatorId: ThreadId | undefined,
    ) {
      const ended = yield* queries.listSettledRequests(project.id);
      if (ended.length === 0) return;
      const after = (reportedAfter ??= yield* stopsReportedAfter(sql));
      const senderOf = (request: (typeof ended)[number]) =>
        request.senderId === null ? Effect.succeed(null) : getThread(request.senderId);
      const targetOf = (sender: Effect.Success<ReturnType<typeof senderOf>>) =>
        sender && sender.deletedAt === null && sender.archivedAt === null
          ? sender.threadId
          : coordinatorId;
      for (const request of ended)
        if (request.stop !== null && request.stop <= after)
          yield* undelivered.endQuietly(request, request.messageId);
      for (const requests of Map.groupBy(
        ended.filter((request) => request.stop !== null && request.stop > after),
        (request) => `${request.stop}:${request.senderId}`,
      ).values()) {
        const first = requests[0]!;
        const target = targetOf(yield* senderOf(first));
        yield* undelivered.dropStopped(
          first,
          first.stop!,
          target === first.threadId ? undefined : target,
          requests,
        );
      }
      for (const request of ended) {
        if (request.stop !== null) continue;
        const { threadId, messageId } = request;
        const sender = yield* senderOf(request);
        const target = targetOf(sender);
        const createdAt = yield* nowIso;
        if (target !== undefined)
          yield* appendActivity({
            id: supersededId(messageId),
            threadId: target,
            tone: "error",
            kind: "agent-send.dropped",
            ...(sender && sender.projectId !== project.id
              ? droppedNotice(project.title, shownQuestion(messageId, request.text))
              : droppedNotice(request.title, request.text)),
            messageId,
            createdAt,
          });
        yield* appendActivity({
          id: agentDeliveryStartId(messageId),
          threadId,
          tone: "info",
          kind: "agent-send.dropped",
          summary: "Queued message dropped: the agent was settled",
          detail: "Its sender was told to send it again if it still applies.",
          messageId,
          createdAt,
        });
      }
    },
  );

  const processProject = Effect.fn("AgentCompletionReactor.processProject")(function* (
    projectId: ProjectId,
    terminals: readonly Terminal[],
  ) {
    const row = Option.getOrNull(yield* projects.getById({ projectId }));
    if (row === null) {
      heldBehindStart.delete(projectId);
      parkedDeliveries.delete(projectId);
      return;
    }
    const assistant = row.assistant;
    const closed = row.deletedAt !== null || assistant == null;
    // Before any delivery starts: a held question must not run once nobody can answer it.
    if (closing.has(projectId) || closed) {
      // First, so a thread that closes during this pass is read by the next one.
      closing.delete(projectId);
      yield* closedQuestions(sql, { projectId, closed }).pipe(
        Effect.flatMap(Effect.forEach((question) => closeQuestion(row.title, question))),
        Effect.tapError(() =>
          Effect.sync(() => {
            closing.add(projectId);
            parkedDeliveries.add(projectId);
          }),
        ),
      );
    }
    if (row.deletedAt !== null) {
      heldBehindStart.delete(projectId);
      parkedDeliveries.delete(projectId);
      return;
    }
    // Archive holds everything; Unarchive delivers.
    if (assistant?.archivedAt != null) return;
    if (assistant != null) {
      const project = { id: projectId, title: row.title, assistant };
      for (const owed of yield* queries.listOwedResults(projectId, putAside)) {
        yield* deliverResult(project, owed, terminals).pipe(
          warnOnFailure("agent result not delivered", {
            agentThreadId: owed.agentThreadId,
            requestId: owed.requestId,
          }),
        );
      }
      // After the requests: a continuation is owed only once its request's own
      // (empty) result is appended.
      // Each lookup can be slow when the disk cache is cold. Let other work run between them.
      yield* Effect.yieldNow;
      for (const owed of yield* queries.listOwedContinuations(projectId)) {
        yield* deliverResult(project, owed, []).pipe(
          warnOnFailure("agent continuation result not delivered", {
            agentThreadId: owed.agentThreadId,
            requestId: owed.requestId,
          }),
        );
      }
      yield* Effect.yieldNow;
    }
    yield* reportSettledRequests(
      { id: projectId, title: row.title },
      assistant?.coordinatorThreadId,
    ).pipe(warnOnFailure("dropped messages not reported", { projectId }));
    yield* reportCutSends(sql, engine, projectId).pipe(
      warnOnFailure("cut off sends not reported", { projectId }),
    );
    // Without a marker (Move to Tasks) nothing new is owed, but what was
    // already held still starts, so a queued send is never stranded.
    const deliveries = yield* queries.listDeliveries(projectId);
    parkedDeliveries.delete(projectId);
    const heldSince = heldBehindStart.get(projectId);
    if (heldSince) {
      const open = new Set(deliveries.filter((d) => !d.handled).map((d) => d.messageId));
      for (const messageId of heldSince.keys())
        if (!open.has(messageId)) heldSince.delete(messageId);
      if (!heldSince.size) heldBehindStart.delete(projectId);
    }
    for (const [recipientId, pending] of Map.groupBy(deliveries, (delivery) => delivery.threadId)) {
      yield* startNextDelivery(
        projectId,
        assistant ? { id: projectId, assistant } : null,
        recipientId,
        pending,
      ).pipe(
        Effect.catchTag("AgentCapacityDeferred", () =>
          Effect.sync(() => {
            parkedDeliveries.add(projectId);
          }),
        ),
        warnOnFailure("agent delivery not started", { threadId: recipientId }),
      );
    }
    for (const phase of yield* phases.waiting(projectId)) {
      const id = phase.request_id;
      yield* Effect.gen(function* () {
        const reason = yield* phases.reason(id);
        if (reason !== null) return yield* phases.block(id, reason);
        const targetId = phase.next_worker_id ?? phase.manager_id;
        const target = yield* getThread(targetId);
        if (!target || target.projectId !== projectId || !phase.source_json)
          return yield* phases.block(id, "Manager or route unavailable");
        if (admission?.environmentId !== phase.destination_id)
          return yield* phases.block(id, "Approved destination unavailable");
        const source = yield* decodeRoute(phase.source_json);
        // The engine runs the launch check; a refusal parks the phase until the next pass.
        yield* engine.dispatch(
          {
            type: "thread.turn.start",
            commandId: CommandId.make(id),
            threadId: targetId,
            message: { messageId: id, role: "user", text: phase.action, attachments: [], source },
            runtimeMode: target.runtimeMode,
            interactionMode: target.interactionMode,
            createdAt: yield* nowIso,
          },
          { managerPhaseStart: true },
        );
      }).pipe(
        Effect.catch((error) =>
          phases.block(id, error._tag === "AgentCapacityDeferred" ? error.detail : error._tag),
        ),
        warnOnFailure("manager phase blocked", { projectId }),
      );
    }
  });

  // Waiting messages to and from threads whose interrupted turn continues first.
  const deferredStarts: DeferredStarts = new Map();
  const keepDeferred = (later: DeferredStarts) => {
    for (const [threadId, starts] of later) {
      deferredStarts.set(threadId, new Set([...(deferredStarts.get(threadId) ?? []), ...starts]));
      for (const start of starts) putAside.add(start);
    }
  };
  const recoverStarts = (
    scope: Pick<Parameters<typeof recoverWaitingStarts>[0], "live" | "deferred">,
  ) =>
    recoverWaitingStarts({
      sql,
      engine,
      messages,
      tellLinkedManager: tellLinkedManager(engine, Option.getOrUndefined(remoteStore)),
      ...scope,
      obsolete: (message) =>
        Effect.gen(function* () {
          const thread = yield* getThread(message.threadId);
          if (thread === null) return true;
          const project = Option.getOrNull(yield* projects.getById(thread));
          const assistant = project?.assistant;
          return yield* obsoleteRequest(
            project && assistant ? { id: project.projectId, assistant } : null,
            message,
            !message.messageId.startsWith(AGENT_SEND_MESSAGE_PREFIX),
          );
        }),
    });
  const recoverWaiting = (live: ReadonlySet<string>) =>
    recoverStarts({ live }).pipe(
      Effect.map(keepDeferred),
      warnOnFailure("waiting messages not recovered", {}),
    );
  /** The interrupted turn runs again, or will not: its waiting messages follow now. */
  const sendDeferred = (threadId: ThreadId, session?: OrchestrationSession) => {
    const starts = deferredStarts.get(threadId);
    // A provider reports ready before the turn is submitted.
    if (
      !starts ||
      session?.status === "starting" ||
      session?.status === "ready" ||
      (session?.status === "running" && session.activeTurnId === null)
    )
      return Effect.void;
    deferredStarts.delete(threadId);
    return recoverStarts({
      live: new Set(),
      deferred: { threadId, starts, earlierAttempts },
    }).pipe(
      // Only now: each was sent or given up, so its agent's result counts again.
      Effect.tap(() => Effect.sync(() => starts.forEach((start) => putAside.delete(start)))),
      // Some wait for the other end's interrupted turn as well.
      Effect.map(keepDeferred),
      warnOnFailure("waiting messages not recovered", { threadId }),
    );
  };

  // Project ids with a pass queued but not begun. That pass reads everything
  // after it begins, so it covers later events for the same Project too.
  const queued = new Map<ProjectId, Terminal[]>();
  // Run refreshes on the same drainable queue as deliveries. A release during
  // discovery or dispatch queues another pass behind the current one.
  let refreshQueued = false;
  const worker = yield* makeDrainableWorker((projectId: ProjectId | null) =>
    Effect.suspend(() => {
      if (projectId === null) {
        refreshQueued = false;
        return phases.projects.pipe(
          Effect.flatMap((rows) =>
            Effect.forEach(
              new Set([...rows.map((row) => row.project_id), ...parkedDeliveries]),
              (id) => enqueueOther(id),
              { discard: true },
            ),
          ),
          warnOnFailure("manager capacity refresh skipped", {}),
          Effect.andThen(pruneCutSends(sql, Option.getOrUndefined(remoteStore))),
          // Such as one that waited for a repeat to end. Normally there is none.
          Effect.andThen(cutSendProjects(sql)),
          Effect.flatMap(Effect.forEach((row) => enqueueOther(row.projectId), { discard: true })),
          warnOnFailure("cut off sends not looked at", {}),
        );
      }
      const terminals = queued.get(projectId) ?? [];
      queued.delete(projectId);
      return processProject(projectId, terminals);
    }).pipe(warnOnFailure("agent result pass failed", { projectId })),
  );
  const enqueue = (projectId: ProjectId, terminal?: Terminal) =>
    Effect.suspend(() => {
      const pass = queued.get(projectId);
      if (pass) {
        if (terminal) pass.push(terminal);
        return Effect.void;
      }
      queued.set(projectId, terminal ? [terminal] : []);
      return worker.enqueue(projectId);
    });
  enqueueOther = enqueue;
  const refresh = Effect.suspend(() => {
    if (refreshQueued) return Effect.void;
    refreshQueued = true;
    return worker.enqueue(null);
  }).pipe(Effect.uninterruptible);

  /**
   * Queues a pass for the Project of `threadId`, resolving archived and
   * deleted threads too: their Project still decides. A plain workspace only
   * runs when `always`, or when this thread still holds a delivery.
   */
  const enqueueThreadProject = (threadId: ThreadId, always: boolean, terminal?: Terminal) =>
    Effect.gen(function* () {
      const thread = Option.getOrNull(yield* threads.getById({ threadId }));
      if (thread === null) return;
      const project = Option.getOrNull(yield* projects.getById({ projectId: thread.projectId }));
      if (project === null || project.deletedAt !== null) return;
      if (
        project.assistant != null ||
        always ||
        (yield* queries.hasHeldDelivery(threadId)) ||
        (yield* cutSendProjects(sql, threadId)).length > 0
      ) {
        yield* enqueue(thread.projectId, terminal);
      }
    });

  /** Queues the notice for each question another Project asked a thread that just closed. */
  const closeThreadQuestions = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const [question] = yield* closedQuestions(sql, { threadId });
      if (!question) return;
      closing.add(question.projectId);
      yield* enqueue(question.projectId);
    });

  /** Results a manager had not read when it was closed go to the coordinator. */
  const handOverClosed = Effect.fn("AgentCompletionReactor.handOverClosed")(function* (
    threadId: ThreadId,
    closedAt: number,
    reason: "stopped" | "settled",
  ) {
    const thread = yield* getThread(threadId);
    if (!thread) return;
    const project = Option.getOrNull(yield* projects.getById({ projectId: thread.projectId }));
    const assistant = project?.assistant;
    if (!assistant || assistant.archivedAt != null || assistant.coordinatorThreadId === threadId)
      return;
    const coordinator = yield* getThread(assistant.coordinatorThreadId);
    if (!coordinator || coordinator.deletedAt !== null || coordinator.archivedAt !== null) return;
    const results = yield* queries.listWaitingResults(threadId, closedAt);
    yield* handOverResults(engine, assistant, results, reason);
    if (results.length) yield* enqueue(thread.projectId);
  });

  /** The events that can make a result owed or a thread idle for delivery. */
  const processEvent = (event: OrchestrationEvent) => {
    if (event.metadata.historyImport === true) return Effect.void;
    switch (event.type) {
      // Turn ends are frequent, so a plain workspace checks for a held delivery
      // first; the rest are rare.
      case "thread.session-set":
        if (event.payload.session.activeTurnId !== null) ran.add(event.payload.threadId);
        return sendDeferred(event.payload.threadId, event.payload.session).pipe(
          Effect.andThen(
            event.payload.session.status === "starting" ||
              event.payload.session.status === "running"
              ? Effect.void
              : enqueueThreadProject(event.payload.threadId, false, event),
          ),
        );
      // The interrupted turn is gone, so nothing else lets its waiting messages go.
      case "thread.reverted":
        return sendDeferred(event.payload.threadId);
      case "thread.message-sent":
        return event.payload.messageId.startsWith(AGENT_SEND_MESSAGE_PREFIX) ||
          isScheduleMessageId(event.payload.messageId) ||
          isStatusMessageId(event.payload.messageId) ||
          // Handed over by a pass that had already read the coordinator's work,
          // or by a stop tool: nothing else may happen here to wake it.
          isHandedOverId(event.payload.messageId)
          ? enqueueThreadProject(event.payload.threadId, true)
          : Effect.void;
      case "thread.activity-appended":
        return event.payload.activity.kind === "provider.turn.start.failed"
          ? enqueueThreadProject(event.payload.threadId, true)
          : Effect.void;
      case "thread.settled":
        return handOverClosed(event.payload.threadId, event.sequence, "settled").pipe(
          Effect.andThen(enqueueThreadProject(event.payload.threadId, true)),
        );
      case "thread.archived":
        return handOverClosed(event.payload.threadId, event.sequence, "settled").pipe(
          Effect.andThen(closeThreadQuestions(event.payload.threadId)),
          Effect.andThen(sendDeferred(event.payload.threadId)),
        );
      case "thread.deleted":
        return closeThreadQuestions(event.payload.threadId).pipe(
          Effect.andThen(sendDeferred(event.payload.threadId)),
        );
      case "thread.session-stop-requested":
      case "thread.turn-interrupt-requested":
        // Settling and moving an agent also stop its session. Neither is a Stop.
        return event.commandId?.startsWith("session-stop-for-settle:") ||
          event.commandId?.startsWith("cp-handoff-stop:")
          ? Effect.void
          : handOverClosed(event.payload.threadId, event.sequence, "stopped");
      case "thread.unarchived":
        return enqueueThreadProject(event.payload.threadId, true);
      // Unarchive, Set as coordinator, and Move to Tasks (a null marker).
      case "project.meta-updated":
        return event.payload.assistant !== undefined
          ? enqueue(event.payload.projectId)
          : Effect.void;
      default:
        return Effect.void;
    }
  };

  // Highest event sequence the subscriber has handled; -1 until it runs.
  const seenSequence = yield* SubscriptionRef.make(-1);
  const noteSeen = (sequence: number) =>
    SubscriptionRef.update(seenSequence, (seen) => Math.max(seen, sequence));

  const start: AgentCompletionReactor["Service"]["start"] = Effect.fn(
    "AgentCompletionReactor.start",
  )(function* () {
    const events = yield* engine.subscribeDomainEvents;
    // Freed memory produces no domain event, so parked work retries on a timer.
    yield* forkParked(Effect.sleep("5 seconds").pipe(Effect.andThen(refresh), Effect.forever));
    // After activation, so startup has settled orphaned sessions before the
    // first pass. Events that arrive meanwhile wait in the subscription.
    yield* forkParked(
      Effect.gen(function* () {
        const head = yield* engine.latestSequence;
        yield* Effect.gen(function* () {
          const rows = yield* projects.listAll();
          const withMarker = rows.filter((row) => row.deletedAt === null && row.assistant != null);
          const withHeld = yield* queries.listProjectsWithHeldDeliveries();
          const withCut = yield* cutSendProjects(sql);
          for (const { projectId } of yield* closedQuestions(sql, "everywhere"))
            closing.add(projectId);
          yield* Effect.forEach(
            [
              ...withMarker.map((row) => row.projectId),
              ...withHeld,
              ...withCut.map((row) => row.projectId),
              ...closing,
            ],
            (id) => enqueue(id),
            {
              discard: true,
            },
          );
        }).pipe(warnOnFailure("agent result startup pass skipped", {}));
        yield* noteSeen(head);
        yield* Stream.runForEach(events, (event) =>
          processEvent(event).pipe(
            warnOnFailure("agent completion reactor skipped an event", {
              eventType: event.type,
            }),
            Effect.andThen(noteSeen(event.sequence)),
          ),
        );
      }),
    );
  });

  // The worker's own dispatches can make more work, so drain until a pass
  // commits nothing new.
  const drain: AgentCompletionReactor["Service"]["drain"] = Effect.gen(function* () {
    while (true) {
      const target = yield* engine.latestSequence;
      yield* SubscriptionRef.changes(seenSequence).pipe(
        Stream.filter((seen) => seen >= target),
        Stream.runHead,
      );
      yield* worker.drain;
      if ((yield* engine.latestSequence) === target) return;
    }
  });

  return {
    start,
    recoverWaitingStarts: recoverWaiting,
    drain,
    enqueueProject: enqueue,
  } satisfies AgentCompletionReactor["Service"];
});

const RepositoriesLive = Layer.mergeAll(
  ProjectionProjectRepositoryLive,
  ProjectionThreadRepositoryLive,
  ProjectionThreadSessionRepositoryLive,
  ProjectionTurnRepositoryLive,
  ProjectionThreadActivityRepositoryLive,
  ProjectionThreadMessageRepositoryLive,
);

/** Needs `AgentLineage`; tests provide a stub. */
export const layerWithoutLineage = Layer.effect(AgentCompletionReactor, make).pipe(
  Layer.provide(RepositoriesLive),
);

export const layer = layerWithoutLineage.pipe(Layer.provide(AgentLineage.layer));
