import { managerPhases, decodeRoute } from "./managerPhases.ts";
import { pendingPhaseClaim } from "./managerPhaseClaim.ts";
import { boundManagerPlacement } from "../agentMachines/verifiedManagerCreator.ts";
import { RefillTicket, isCapacityShortage } from "../agentMachines/admissionRefill.ts";
import { AgentAdmission, inspectAdmission } from "../agentMachines/admission.ts";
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
 * and a restart recomputes what is owed. Worker results are event-driven. Bound phases also
 * recheck capacity because external publications have no domain event.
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
  type OrchestrationEvent,
  type OrchestrationThreadActivityTone,
  type ProjectAssistant,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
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

import {
  RemoteAgentStore,
  type RemoteAgentStoreShape,
  type RemoteAgentRecord,
} from "../agentMachines/RemoteAgentStore.ts";
import { withRemoteAgentLock } from "../agentMachines/remoteAgentLock.ts";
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
import { resultBatch } from "../persistence/Layers/ProjectionThreadMessages.ts";
import { forkParked } from "../serverActivation.ts";
import { AgentLineage } from "./agentLineage.ts";
import {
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
} from "./agentProtocol.ts";
import {
  followsDeliveryStart,
  formatAgentResult,
  isDeliveryIdle,
  makeAgentPushQueries,
  openMessageQuestions,
  type AgentDelivery,
  type OwedResult,
} from "./agentPushes.ts";
import { isOrchestrationCommandRejection } from "./Errors.ts";
import { agentStatusReminder } from "./statusFreshness.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "./Services/OrchestrationEngine.ts";

/**
 * Cold process startup only, before any new starts can be dispatched. A
 * provider command accepted by the old process is not replayed. Fail that
 * request once instead of resending it or stealing a delayed live start.
 */
export const recoverUnadoptedAsks = Effect.fn("recoverUnadoptedAsks")(function* (
  protectedThreads: ReadonlySet<ThreadId>,
) {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* OrchestrationEngineService;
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
    if (protectedThreads.has(target)) continue;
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
  `;
  for (const row of interrupted) {
    const threadId = ThreadId.make(row.threadId);
    if (protectedThreads.has(threadId)) continue;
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
      protectedThreads.has(threadId) ||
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
});

export class AgentCompletionReactor extends Context.Service<
  AgentCompletionReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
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
  const lineage = yield* AgentLineage;
  const remoteStore = yield* Effect.serviceOption(RemoteAgentStore);
  const sql = yield* SqlClient.SqlClient;
  const queries = makeAgentPushQueries(sql);

  const phases = managerPhases(yield* SqlClient.SqlClient);
  const inspect = yield* inspectAdmission;
  const admission = Option.getOrUndefined(yield* Effect.serviceOption(AgentAdmission));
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
    const usable =
      recipient !== null &&
      recipient.deletedAt === null &&
      recipient.archivedAt === null &&
      recipient.projectId === project.id &&
      (requested === coordinatorId ||
        canManageAgent(project, managedThread(recipient), {
          ...managedThread(agent),
          createdByThreadId: creator,
        }));
    return {
      manager,
      target: usable ? requested : coordinatorId,
      blockedManagerId: !usable && owner !== null ? owner : undefined,
    };
  });

  const deliverResult = Effect.fn("AgentCompletionReactor.deliverResult")(function* (
    project: ActiveProject,
    owed: OwedResult,
    terminals: readonly Terminal[],
  ) {
    const { agentThreadId, requestId } = owed;
    const [agent, result] = yield* Effect.all([
      getThread(agentThreadId),
      queries.readAgentResult({ agentThreadId, requestId }),
    ]);
    if (agent === null || result === null) return;
    const pushId = agentPushId(agentThreadId, requestId);
    const createdAt = yield* nowIso;
    if (isReachRequestId(requestId)) {
      // Owed to a thread on another server, which collects it by this id.
      // The activity is the ledger: its push id marks the request handled.
      const text = formatAgentResult({
        agentTitle: agent.title,
        agentThreadId,
        outcome: result.outcome,
        text: result.text,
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
    const route = yield* resolveTarget(project, agent, owed.replyTo);
    const { manager, blockedManagerId } = route;
    let target = route.target;
    let assistant = project.assistant;
    if (target === agentThreadId) {
      // Set as coordinator promoted the agent, so the result has nowhere to go.
      // The activity takes the push id, which marks the request handled.
      yield* appendActivity({
        id: pushId,
        threadId: agentThreadId,
        tone: "info",
        kind: "agent-results.undelivered",
        summary: "Result not delivered",
        detail:
          "This thread became the coordinator, so its result for an earlier request was not sent.",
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
          text: result.text,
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
            text: formatAgentResult({
              agentTitle: agent.title,
              agentThreadId,
              outcome: result.outcome,
              text: result.text,
              questions,
              blockedManagerId,
              // The board may already describe a different request.
              statusNote:
                target === assistant.coordinatorThreadId
                  ? agentStatusReminder(
                      assistant.statuses,
                      agentThreadId,
                      result.outcome.kind === "finished"
                        ? "finished"
                        : result.outcome.kind === "stopped"
                          ? "stopped"
                          : "failed",
                      true,
                    )
                  : undefined,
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
              ...(agent.title.trim().length > 0 ? { threadTitle: agent.title } : {}),
            },
          },
          createdAt,
        },
        yield* resultPhaseOptions(sql, terminals, owed),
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

  const startDelivery = (
    delivery: AgentDelivery,
    commandId: string,
    createdAt: string,
    additionalAgentResults: readonly MessageId[],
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
      { additionalAgentResults },
    );

  // A held request may outlive a manager assignment or a coordinator change.
  // Consume an obsolete start like Stop so restart cannot replay it as work.
  const obsoleteRequest = Effect.fn("AgentCompletionReactor.obsoleteRequest")(function* (
    project: ActiveProject | null,
    delivery: AgentDelivery,
  ) {
    const source = delivery.source;
    if (
      !delivery.messageId.startsWith(AGENT_SEND_MESSAGE_PREFIX) ||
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

  const directResult = ({ started, source, messageId, threadId }: AgentDelivery) =>
    !started &&
    source?.kind === "agent" &&
    !!source.threadId &&
    !source.replyTo &&
    !source.answerTurnId &&
    messageId.startsWith(agentPushId(source.threadId, "")) &&
    source.replyPath?.length === 2 &&
    source.replyPath[0] === threadId &&
    source.replyPath[1] === source.threadId;

  const scope = yield* Effect.scope;
  const cooling = new Set<MessageId>();
  // A controller recovery does not necessarily produce a domain event.
  // Remember only Projects, never stale delivery payloads or a prior permission.
  const parkedDeliveries = new Set<ProjectId>();
  /** Starts at most one delivery, and only into an idle thread. */
  const startNextDelivery = Effect.fn("AgentCompletionReactor.startNextDelivery")(function* (
    projectId: ProjectId,
    project: ActiveProject | null,
    recipientId: ThreadId,
    deliveries: ReadonlyArray<AgentDelivery>,
  ) {
    const createdAt = yield* nowIso;
    const [session, pendingStart] = yield* Effect.all([
      sessions.getByThreadId({ threadId: recipientId }),
      turns.getPendingTurnStartByThreadId({ threadId: recipientId }),
    ]);
    if (!isDeliveryIdle(Option.getOrNull(session), Option.getOrNull(pendingStart), createdAt)) {
      return;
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
    // The query orders both first attempts and retries by append order.
    const pending = deliveries.filter((delivery) => !delivery.handled);
    for (const [index, head] of pending.entries()) {
      const commandId = head.started ? agentDeliveryRetryId : agentDeliveryStartId;
      if (!(yield* obsoleteRequest(project, head))) {
        const followers: MessageId[] = [];
        let bytes = Buffer.byteLength(head.text);
        // Keep retries, requests, schedules and nonstandard routes as FIFO
        // boundaries. Direct returns can share a turn with all edges intact.
        if (directResult(head)) {
          for (const next of pending.slice(index + 1, index + 16)) {
            bytes += Buffer.byteLength(next.text);
            if (!directResult(next) || bytes > 32 * 1024) break;
            followers.push(next.messageId);
          }
        }
        // Let startup rediscover deferred results immediately. Within a live
        // reactor, space repeated registry checks without blocking other Projects.
        const deferred = head.deferredSequence;
        if (deferred !== null && cooling.has(head.messageId)) return;
        const id = deferred !== null ? REGISTRY_RETRY_PREFIX + deferred : commandId(head.messageId);
        yield* startDelivery(head, id, createdAt, followers).pipe(
          Effect.tapError((error) =>
            error._tag === "AgentCapacityDeferred" &&
            (isCapacityShortage(error.detail) || error.detail === "capacity controller: unsafe") &&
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
        );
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
  });

  const waits = admission?.refill.waits;
  const drainQueue = admission?.refill.drain;
  const processProject = Effect.fn("AgentCompletionReactor.processProject")(function* (
    projectId: ProjectId,
    terminals: readonly Terminal[],
  ) {
    const row = Option.getOrNull(yield* projects.getById({ projectId }));
    if (row === null || row.deletedAt !== null) {
      parkedDeliveries.delete(projectId);
      return;
    }
    const assistant = row.assistant;
    // Archive holds everything; Unarchive delivers.
    if (assistant?.archivedAt != null) return;
    if (assistant != null) {
      const project: ActiveProject = { id: projectId, assistant };
      for (const owed of yield* queries.listOwedResults(projectId)) {
        yield* deliverResult(project, owed, terminals).pipe(
          warnOnFailure("agent result not delivered", {
            agentThreadId: owed.agentThreadId,
            requestId: owed.requestId,
          }),
        );
      }
      // After the requests: a continuation is owed only once its request's own
      // (empty) result is appended.
      for (const owed of yield* queries.listOwedContinuations(projectId)) {
        yield* deliverResult(project, owed, []).pipe(
          warnOnFailure("agent continuation result not delivered", {
            agentThreadId: owed.agentThreadId,
            requestId: owed.requestId,
          }),
        );
      }
    }
    // Without a marker (Move to Tasks) nothing new is owed, but what was
    // already held still starts, so a queued send is never stranded.
    const deliveries = yield* queries.listDeliveries(projectId);
    parkedDeliveries.delete(projectId);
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
      waits?.record(id, []);
      const ticket = drainQueue?.phase(id);
      const block = (reason: string, measurement = reason) =>
        phases.block(id, reason).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (
                isCapacityShortage(reason) ||
                [
                  "capacity controller: unsafe",
                  "capacity controller: drain",
                  "capacity controller: hold",
                  "stale capacity decision",
                  "capacity controller unavailable",
                ].includes(reason)
              )
                waits?.record(id, [
                  {
                    decision: phase.decision_id,
                    project: projectId,
                    destination: phase.destination_id,
                    blocker: reason,
                    measurement,
                  },
                ]);
            }),
          ),
        );

      let parked = false;
      yield* Effect.gen(function* () {
        const reason = yield* phases.reason(id);
        if (reason !== null) return yield* phases.block(id, reason);
        const targetId = phase.next_worker_id ?? phase.manager_id;
        const target = yield* getThread(targetId);
        if (!target || target.projectId !== projectId || !phase.source_json)
          return yield* phases.block(id, "Manager or route unavailable");
        const source = yield* decodeRoute(phase.source_json);
        const estimate = source.backlog?.nextPhase;
        // Commit discovery separately so a deferred dispatch cannot roll back
        // its observation. The engine still owns admission and reservation.
        const decision = yield* sql.withTransaction(
          Effect.gen(function* () {
            if (!admission || !Object.hasOwn(admission, "inspectPhase"))
              return yield* inspect(projectId, estimate);
            const claim = yield* pendingPhaseClaim(sql, {
              requestId: id,
              projectId,
              decisionId: phase.decision_id,
              destinationId: phase.destination_id,
              targetId,
            });
            if (!claim) return yield* inspect(projectId, estimate);
            const blocked = yield* phases.reason(id);
            if (blocked !== null) return { reason: blocked };
            const [route] = yield* sql<{
              project_id: string;
            }>`SELECT t.project_id FROM manager_phases q
            JOIN projection_threads t ON t.thread_id=COALESCE(q.next_worker_id,q.manager_id)
            WHERE q.request_id=${id} AND t.project_id=q.project_id AND q.action=${phase.action}
              AND q.source_json=${phase.source_json}`;
            if (!route) return { reason: "Manager or route unavailable" };
            return yield* admission
              .inspectPhase(
                {
                  ...claim,
                  workerId: targetId,
                  peerProjectId: route.project_id,
                },
                estimate,
              )
              .pipe(Effect.provideService(RefillTicket, ticket));
          }),
        );
        if ("reason" in decision) {
          parked = isCapacityShortage(decision.reason);
          return yield* block(decision.reason, parked ? ticket?.measurement : undefined);
        }
        if (decision.offer.environmentId !== phase.destination_id)
          return yield* phases.block(id, "Approved destination unavailable");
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
        Effect.catch((error) => {
          const detail = error._tag === "AgentCapacityDeferred" ? error.detail : error._tag;
          parked = isCapacityShortage(detail);
          return block(detail);
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (ticket && !parked) drainQueue?.forget(ticket);
          }),
        ),
        warnOnFailure("manager phase blocked", { projectId }),
      );
    }
  });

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
        return Effect.gen(function* () {
          if (drainQueue?.hasPhases() || waits?.active()) {
            const pending = yield* sql<{
              request_id: string;
            }>`SELECT q.request_id FROM manager_phases q
              JOIN projection_projects p ON p.project_id=q.project_id
              WHERE q.accepted=0 AND q.stopped IS NULL AND q.hold IS NULL AND q.source_json IS NOT NULL
              AND p.deleted_at IS NULL AND json_extract(p.assistant_json,'$.archivedAt') IS NULL`;
            const ids = new Set(pending.map((row) => row.request_id));
            drainQueue?.retain(ids);
            waits?.retain(ids);
          }
          return yield* phases.projects;
        }).pipe(
          Effect.flatMap((rows) =>
            Effect.forEach(
              new Set([...rows.map((row) => row.project_id), ...parkedDeliveries]),
              (id) => enqueueOther(id),
              { discard: true },
            ),
          ),
          warnOnFailure("manager capacity refresh skipped", {}),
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
      if (project.assistant != null || always || (yield* queries.hasHeldDelivery(threadId))) {
        yield* enqueue(thread.projectId, terminal);
      }
    });

  /** The events that can make a result owed or a thread idle for delivery. */
  const processEvent = (event: OrchestrationEvent) => {
    if (event.metadata.historyImport === true) return Effect.void;
    switch (event.type) {
      // Turn ends are frequent, so a plain workspace checks for a held delivery
      // first; the rest are rare.
      case "thread.session-set":
        return event.payload.session.status === "starting" ||
          event.payload.session.status === "running"
          ? Effect.void
          : enqueueThreadProject(event.payload.threadId, false, event);
      case "thread.message-sent":
        return event.payload.messageId.startsWith(AGENT_SEND_MESSAGE_PREFIX) ||
          isScheduleMessageId(event.payload.messageId) ||
          isStatusMessageId(event.payload.messageId)
          ? enqueueThreadProject(event.payload.threadId, true)
          : Effect.void;
      case "thread.activity-appended":
        return event.payload.activity.kind === "provider.turn.start.failed"
          ? enqueueThreadProject(event.payload.threadId, true)
          : Effect.void;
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
    // External controller publications do not produce domain events.
    yield* forkParked(
      (waits?.sleep(5000) ?? Effect.sleep("5 seconds")).pipe(
        Effect.andThen(refresh),
        Effect.forever,
      ),
    );
    // After activation, so startup has settled orphaned sessions before the
    // first pass. Events that arrive meanwhile wait in the subscription.
    yield* forkParked(
      Effect.gen(function* () {
        if (admission?.refill.subscribe) yield* admission.refill.subscribe(refresh);
        const head = yield* engine.latestSequence;
        yield* Effect.gen(function* () {
          const rows = yield* projects.listAll();
          const withMarker = rows.filter((row) => row.deletedAt === null && row.assistant != null);
          const withHeld = yield* queries.listProjectsWithHeldDeliveries();
          yield* Effect.forEach(
            [...withMarker.map((row) => row.projectId), ...withHeld],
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

  return { start, drain, enqueueProject: enqueue } satisfies AgentCompletionReactor["Service"];
});

const RepositoriesLive = Layer.mergeAll(
  ProjectionProjectRepositoryLive,
  ProjectionThreadRepositoryLive,
  ProjectionThreadSessionRepositoryLive,
  ProjectionTurnRepositoryLive,
  ProjectionThreadActivityRepositoryLive,
);

/** Needs `AgentLineage`; tests provide a stub. */
export const layerWithoutLineage = Layer.effect(AgentCompletionReactor, make).pipe(
  Layer.provide(RepositoriesLive),
);

export const layer = layerWithoutLineage.pipe(Layer.provide(AgentLineage.layer));
