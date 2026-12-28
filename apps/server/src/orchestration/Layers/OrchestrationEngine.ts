import { instructionBlock, managerTurnUndone } from "../coordinatorInstruction.ts";
import { queuedManagerClaim } from "../undeliveredSends.ts";
import { agentStartBlock } from "../sessionStop.ts";
import { restartAllowedByStop } from "../restartStop.ts";
import { isProgressQuestion } from "../progressClarification.ts";
import { pendingStatusAnswers } from "../pendingStatusAnswers.ts";
import * as NodeUtil from "node:util";
import { hasQuietState } from "../../quietThreads/codec.ts";
import { isNudgeMessageId } from "../../quietThreads/coordinatorNudge.ts";
import { correctedAnswers } from "../quietStatus.ts";
import { answerClaim, verifyManagedAnswer, type ManagedAnswer } from "../managedClarification.ts";
import { issuePhaseClaim } from "../managerPhaseClaim.ts";
import type { PhaseClaim } from "../managerPhaseProvenance.ts";
import {
  carriedStatusAssignment,
  permitsStatusWrite,
  statusAssignmentAtWrite,
} from "../statusResultGuard.ts";
import type { ManagerPhaseApproval } from "@cp/contracts";
import {
  recordPhaseEvent,
  managerPhases,
  phasePrefix,
  encodePhaseValue,
} from "../managerPhases.ts";
import { isActiveManager } from "../../agentMachines/remoteAgentState.ts";
import { remoteManagerCreation } from "../../agentMachines/remoteManager.ts";
import {
  confirmedPlacement,
  PlacedManagerAuthority,
  type ValidatedPlacedManager,
} from "../../mcp/toolkits/agents/placedManagerAuthority.ts";
import { makeAgentLineage } from "../agentLineage.ts";
import { placedManagerScope } from "../placedManagerScope.ts";
import { AgentAdmission } from "../../agentMachines/admission.ts";
import { drainingMessage, serviceDrain, published } from "../../serviceDrain.ts";
import type {
  AgentWorkloadEstimate,
  RemoteManagerIdentity,
  MessageId,
  OrchestrationClientOrigin,
  OrchestrationEvent,
  ProjectId,
  TaskId,
  ThreadId,
} from "@cp/contracts";
import {
  agentManagerRole,
  isStatusMessageId,
  canManageAgent,
  OrchestrationCommand,
  taskIntentKey,
} from "@cp/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  metricAttributes,
  orchestrationCommandAckDuration,
  orchestrationCommandsTotal,
  orchestrationCommandDuration,
} from "../../observability/Metrics.ts";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import {
  assertProjectWorkspaceAvailable,
  ProjectMovePermitRef,
  projectMoveFenceOwner,
  type ProjectMovePermit,
} from "../../reach/projectMoveFence.ts";
import { OrchestrationCommandReceiptRepository } from "../../persistence/Services/OrchestrationCommandReceipts.ts";
import {
  AgentCapacityDeferred,
  isOrchestrationCommandRejection,
  OrchestrationProjectMoveFencedError,
  OrchestrationThreadSettleBlockedError,
  OrchestrationCommandIdConflictError,
  OrchestrationCommandInvariantError,
  OrchestrationCommandPreviouslyRejectedError,
  type OrchestrationDispatchError,
} from "../Errors.ts";
import {
  AGENT_FIRST_MESSAGE_PREFIX,
  AGENT_DELIVERY_START_PREFIX,
  agentDeliveryRetryId,
  agentCreateIds,
  agentPushId,
  agentStopId,
  resumeAssignment,
  REGISTRY_RETRY_PREFIX,
  agentDeliveryStartId,
  isAgentPushMessageId,
  isDeliveryReport,
} from "../agentProtocol.ts";
import { currentHandoffs } from "../handoffRecovery.ts";
import { makeStatusPlacements } from "../../agentMachines/statusPlacements.ts";
import { currentManagerCreator } from "../../agentMachines/verifiedManagerCreator.ts";
import { makeStatusOwnership } from "../statusOwnership.ts";
import { makeAgentPushQueries } from "../agentPushes.ts";
import { decideOrchestrationCommand } from "../decider.ts";
import { followOpenSends } from "../cutSends.ts";
import { endResume } from "../projectQuestions.ts";
import { recordWaitingStart } from "../waitingStarts.ts";
import { createCommandReadModelStore, createEmptyReadModel } from "../projector.ts";
import { OrchestrationProjectionPipeline } from "../Services/ProjectionPipeline.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { ThreadBackgroundLivenessService } from "../ThreadBackgroundLiveness.ts";
import {
  OrchestrationEngineService,
  recoveryPrefix,
  stoppedNoticePrefix,
  type InterruptedRecovery,
  type OrchestrationDispatchMetadata,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
const isOrchestrationCommandPreviouslyRejectedError = Schema.is(
  OrchestrationCommandPreviouslyRejectedError,
);
const isOrchestrationCommandIdConflictError = Schema.is(OrchestrationCommandIdConflictError);

const encodeResultIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

interface CommandEnvelope {
  clarificationText: string | undefined;
  localAgentSender: ThreadId | undefined;
  emptyStoppedNotice: NonNullable<
    Parameters<OrchestrationEngineShape["dispatch"]>[1]
  >["emptyStoppedNotice"];
  interruptedRecovery: InterruptedRecovery | undefined;
  managedAnswer: ManagedAnswer | undefined;
  managerPhaseApproval: ManagerPhaseApproval | undefined;
  managerPhaseStart: boolean;
  metadata: OrchestrationDispatchMetadata | undefined;
  manager: ValidatedPlacedManager | undefined;
  statusPeer: NonNullable<Parameters<OrchestrationEngineShape["dispatch"]>[1]>["statusPeer"];
  remoteManager: RemoteManagerIdentity | undefined;
  agentExecutionRole: "standing" | "manager" | "worker" | undefined;
  agentEstimate: AgentWorkloadEstimate | undefined;
  linkedStartHomeId: string | undefined;
  launchMeasured: boolean;
  release?: (() => void) | undefined;
  command: OrchestrationCommand;
  additionalAgentResults: readonly MessageId[];
  handedOver: { readonly from: ThreadId; readonly claim: string } | undefined;
  canceledPushSequence: number | undefined;
  onlyIf: NonNullable<Parameters<OrchestrationEngineShape["dispatch"]>[1]>["onlyIf"];
  resendsWaitingStart: boolean;
  unansweredStart: boolean;
  restartPreparation: NonNullable<
    Parameters<OrchestrationEngineShape["dispatch"]>[1]
  >["restartPreparation"];
  origin: OrchestrationClientOrigin | undefined;
  result: Deferred.Deferred<{ sequence: number }, OrchestrationDispatchError>;
  startedAtMs: number;
  movePermit: ProjectMovePermit | null;
}

const TASK_SYNC_AGGREGATE_ID = "task-sync" as TaskId;

function commandToAggregateRef(command: OrchestrationCommand): {
  readonly aggregateKind: "project" | "thread" | "task";
  readonly aggregateId: ProjectId | ThreadId | TaskId;
} {
  switch (command.type) {
    case "task.create":
    case "task.update":
    case "task.delete":
    case "task.proposal.respond":
    case "task.handoff":
    case "task.propose":
    case "task.agent.create":
    case "task.agent.update":
    case "task.agent.delete":
    case "task.agent.restore":
    case "task.agent.respond":
    case "task.agent.handoff":
      return { aggregateKind: "task", aggregateId: command.taskId };
    case "task.sync.apply":
      return { aggregateKind: "task", aggregateId: TASK_SYNC_AGGREGATE_ID };
    case "task.intent.set":
      return {
        aggregateKind: "task",
        aggregateId: taskIntentKey(command.horizon, command.startsOn),
      };
    case "project.coordinator.restore":
    case "project.create":
    case "project.meta.update":
    case "project.reorder":
    case "project.delete":
    case "project.schedule.record":
    case "project.schedule.agent-change":
    case "project.status.set":
    case "project.status.deadline":
    case "project.status.automate":
    case "project.status.action":
    case "project.status.expire":
    case "project.status.dismiss":
      return {
        aggregateKind: "project",
        aggregateId: command.projectId,
      };
    default:
      return {
        aggregateKind: "thread",
        aggregateId: command.threadId,
      };
  }
}

const recoveryOwner = (row: InterruptedRecovery["row"]) =>
  row.target === row.manager ? row.coordinator : row.manager;

// Run after acquiring SQLite's writer lock. A newer receipt, a replacement
// turn or any uncertainty about the original delivery leaves the wake unused.
const canRecover = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { row, turnId }: InterruptedRecovery,
  destination: string,
) {
  const { project, target, request, coordinator } = row;
  const owner = recoveryOwner(row);
  const candidates = (yield* currentHandoffs(sql, [], project)).filter((h) => h.target === target);
  const [current] = candidates;
  if (
    !current ||
    candidates.length !== 1 ||
    current.machine ||
    current.held ||
    current.completed ||
    current.request !== request ||
    current.assignment !== row.assignment ||
    current.phase !== row.phase ||
    current.coordinator !== coordinator ||
    current.manager !== row.manager ||
    current.version !== row.version ||
    current.revision !== row.revision ||
    current.state !== row.state ||
    current.since !== row.since ||
    current.evidence !== row.evidence ||
    (current.state !== "accepted" && current.state !== "working") ||
    (current.reason !== "Owner turn failed" &&
      current.reason !== "Owner turn ended without verification")
  )
    return false;

  const prefix = agentCreateIds(owner, "").messageId;
  const brief =
    request.startsWith(prefix) && request.length > prefix.length
      ? agentCreateIds(owner, request.slice(prefix.length))
      : undefined;
  const push = agentPushId(target, request);
  const [eligible] = yield* sql`
    SELECT 1 FROM projection_projects p
    JOIN projection_threads w ON w.project_id=p.project_id AND w.thread_id=${target}
    JOIN projection_threads m ON m.project_id=p.project_id AND m.thread_id=${owner}
    JOIN projection_thread_sessions s ON s.thread_id=w.thread_id
    JOIN projection_turns t ON t.thread_id=w.thread_id AND t.turn_id=${turnId}
    JOIN orchestration_events e ON e.aggregate_kind='thread' AND e.stream_id=w.thread_id
      AND e.event_type='thread.message-sent' AND json_extract(e.payload_json,'$.messageId')=${request}
    JOIN orchestration_command_receipts r ON r.command_id=e.command_id AND r.status='accepted'
      AND r.aggregate_kind='thread' AND r.aggregate_id=w.thread_id
    WHERE p.project_id=${project} AND w.created_by_thread_id=m.thread_id
      AND (m.thread_id=${coordinator} OR (m.pinned_at IS NOT NULL AND w.pinned_at IS NULL))
      AND s.status IN ('ready','idle','interrupted') AND s.active_turn_id IS NULL AND s.last_error IS NULL
      AND NOT EXISTS (SELECT 1 FROM projection_threads child
        WHERE child.project_id=p.project_id AND child.created_by_thread_id=w.thread_id
          AND child.archived_at IS NULL AND child.deleted_at IS NULL AND child.settled_at IS NULL
          AND child.settled_override IS NOT 'settled')
      AND t.pending_message_id=${request} AND t.state='interrupted' AND t.assistant_message_id IS NULL
      AND t.completed_at IS NOT NULL AND t.started_at IS NOT NULL
      AND json_extract(e.payload_json,'$.source.threadId')=m.thread_id
      AND json_extract(e.payload_json,'$.source.replyTo')=m.thread_id
      AND json_extract(e.payload_json,'$.source.kind')='agent'
      AND json_extract(e.payload_json,'$.source.placementHome') IS NULL
      AND (json_extract(e.payload_json,'$.source.requiredModel') IS NULL OR
        json_extract(e.payload_json,'$.source.requiredModel')=json_extract(w.model_selection_json,'$.model'))
      AND EXISTS (SELECT 1 FROM orchestration_events adopted
        WHERE adopted.aggregate_kind='thread' AND adopted.stream_id=w.thread_id
          AND adopted.sequence>e.sequence AND adopted.event_type='thread.session-set'
          AND json_extract(adopted.payload_json,'$.session.status')='running'
          AND json_extract(adopted.payload_json,'$.session.activeTurnId')=t.turn_id)
      AND (json_extract(e.metadata_json,'$.localAgentSender')=m.thread_id OR
        (e.command_id=${brief?.startCommandId ?? null} AND EXISTS (
          SELECT 1 FROM orchestration_events c JOIN orchestration_command_receipts cr
            ON cr.command_id=c.command_id AND cr.status='accepted' AND cr.aggregate_id=w.thread_id
          WHERE c.aggregate_kind='thread' AND c.stream_id=w.thread_id AND c.event_type='thread.created'
            AND c.command_id=${brief?.createCommandId ?? null} AND c.sequence<e.sequence
            AND json_extract(c.payload_json,'$.createdByThreadId')=m.thread_id))
        OR EXISTS (SELECT 1 FROM manager_phases q WHERE q.request_id=${request}
          AND e.command_id=q.request_id AND q.destination_id=${destination} AND q.accepted=1
          AND q.adopted_turn_id=t.turn_id AND q.linked_grant IS NULL AND q.linked_route IS NULL
          AND q.linked_sent=0 AND q.linked_completed IS NULL AND q.hold IS NULL AND q.stopped IS NULL))
      AND (EXISTS (SELECT 1 FROM manager_phase_receipts a
          WHERE a.request_id=${request} AND a.scope_version=${row.version}
            AND a.state='accepted' AND a.reporter_id=w.thread_id AND a.revision<=${row.revision})
        OR EXISTS (SELECT 1 FROM projection_thread_activities a
          WHERE a.thread_id=m.thread_id AND a.kind='agent.assignment.receipt'
            AND json_extract(a.payload_json,'$.requestId')=${request}
            AND json_extract(a.payload_json,'$.assignmentId')=${row.assignment}
            AND json_extract(a.payload_json,'$.scopeVersion')=${row.version}
            AND json_extract(a.payload_json,'$.managerId')=m.thread_id
            AND json_extract(a.payload_json,'$.reporter')=w.thread_id
            AND json_extract(a.payload_json,'$.target')=w.thread_id
            AND json_extract(a.payload_json,'$.state')='accepted'
            AND json_extract(a.payload_json,'$.revision')<${row.revision}))
      AND EXISTS (
        SELECT 1 FROM orchestration_command_receipts notice
        JOIN orchestration_command_receipts proof ON proof.result_sequence=notice.result_sequence
          AND proof.command_id=${stoppedNoticePrefix + push} || ':' || t.turn_id AND proof.aggregate_id=w.thread_id
          AND proof.status='accepted'
        JOIN orchestration_events sent ON sent.sequence=notice.result_sequence AND sent.command_id=notice.command_id
          AND sent.stream_id=m.thread_id AND sent.event_type='thread.message-sent'
        JOIN projection_thread_messages result ON result.message_id=notice.command_id
          AND result.thread_id=m.thread_id AND result.text=json_extract(sent.payload_json,'$.text')
          AND json_extract(result.source_json,'$.threadId')=w.thread_id
        JOIN orchestration_command_receipts delivery ON delivery.command_id=${agentDeliveryStartId(push)}
          AND delivery.status='accepted' AND delivery.aggregate_id=m.thread_id
        JOIN orchestration_events started ON started.sequence=delivery.result_sequence
          AND started.stream_id=m.thread_id AND started.event_type='thread.turn-start-requested'
          AND json_extract(started.payload_json,'$.messageId')=result.message_id
        JOIN projection_turns review ON review.thread_id=m.thread_id AND review.pending_message_id=result.message_id
          AND review.turn_id IS NOT NULL AND review.state='completed'
        JOIN projection_thread_sessions recipient ON recipient.thread_id=m.thread_id
          AND recipient.active_turn_id IS NULL AND recipient.status IN ('ready','idle') AND recipient.last_error IS NULL
        WHERE notice.command_id=${push} AND notice.status='accepted' AND notice.aggregate_id=m.thread_id
          AND notice.result_sequence>e.sequence AND delivery.result_sequence>notice.result_sequence
          AND NOT EXISTS (SELECT 1 FROM projection_turns later WHERE later.thread_id=m.thread_id
            AND (later.row_id>review.row_id OR later.state IN ('pending','running')))
          AND NOT EXISTS (SELECT 1 FROM projection_thread_messages action
            WHERE action.thread_id=m.thread_id AND action.rowid>result.rowid AND action.role='user')
          AND NOT EXISTS (SELECT 1 FROM orchestration_events action WHERE action.sequence>notice.result_sequence
            AND ((action.event_type='thread.message-sent' AND json_extract(action.metadata_json,'$.localAgentSender')=m.thread_id)
              OR (action.event_type='thread.created' AND json_extract(action.payload_json,'$.createdByThreadId')=m.thread_id)))
      )
      AND NOT EXISTS (SELECT 1 FROM projection_turns v WHERE v.thread_id=w.thread_id
        AND (v.row_id>t.row_id OR v.state IN ('pending','running')))
      AND NOT EXISTS (SELECT 1 FROM projection_thread_messages a WHERE a.thread_id=w.thread_id
        AND (a.turn_id=t.turn_id AND a.role='assistant' OR a.message_id=${recoveryPrefix + request}))
      AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts WHERE command_id=${agentStopId(owner, target, request)})
      AND NOT EXISTS (SELECT 1 FROM orchestration_events later WHERE later.aggregate_kind='thread'
        AND later.stream_id IN (w.thread_id,m.thread_id,${coordinator}) AND later.sequence>e.sequence
        AND (later.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested',
          'thread.created','thread.history-restored','thread.settled','thread.archived','thread.deleted','thread.unpinned')
          OR (later.stream_id=w.thread_id AND (later.event_type='thread.message-sent'
            OR (later.event_type='thread.turn-start-requested' AND json_extract(later.payload_json,'$.messageId') IS NOT ${request})))))
      AND NOT EXISTS (SELECT 1 FROM json_each(p.assistant_json,'$.statuses') b
        WHERE json_extract(b.value,'$.dismissedAt') IS NULL AND json_extract(b.value,'$.scheduleId') IS NULL
          AND (json_extract(b.value,'$.id')=${row.assignment} OR EXISTS (
            SELECT 1 FROM json_each(b.value,'$.agents') WHERE value IN (w.thread_id,m.thread_id)))
          AND coalesce(json_extract(b.value,'$.kind'),json_extract(b.value,'$.state'))<>'done'
          AND (json_extract(b.value,'$.decision') IS NOT NULL OR json_extract(b.value,'$.signal') IS NOT NULL
            OR json_extract(b.value,'$.kind') IN ('decide','waiting','your-move')
            OR json_extract(b.value,'$.state')='needs-you'))`;
  return !!eligible;
});

const makeOrchestrationEngine = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const deliveries = makeAgentPushQueries(sql);
  const lineage = yield* makeAgentLineage;
  const admission = Option.getOrNull(yield* Effect.serviceOption(AgentAdmission));
  // Whether a turn start goes to an agent thread, and whether that thread is mid-turn.
  const agentDestination = (threadId: string) => sql<{
    project_id: string;
    agent: number;
    active: number;
  }>`
    SELECT t.project_id,
      CASE WHEN p.assistant_json IS NOT NULL
        AND coalesce(json_extract(p.assistant_json, '$.scope'), 'project') <> 'global'
        AND json_extract(p.assistant_json, '$.coordinatorThreadId') <> t.thread_id
        THEN 1 ELSE 0 END AS agent,
      CASE WHEN s.status = 'running' AND s.active_turn_id IS NOT NULL
        THEN 1 ELSE 0 END AS active
    FROM projection_threads t JOIN projection_projects p ON p.project_id=t.project_id
    LEFT JOIN projection_thread_sessions s ON s.thread_id=t.thread_id
    WHERE t.thread_id=${threadId}`;
  const eventStore = yield* OrchestrationEventStore;
  const commandReceiptRepository = yield* OrchestrationCommandReceiptRepository;
  const projectionPipeline = yield* OrchestrationProjectionPipeline;
  const statusOwnership = yield* makeStatusOwnership;
  const statusPlacements = yield* makeStatusPlacements;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const threadBackgroundLiveness = yield* ThreadBackgroundLivenessService;
  const crypto = yield* Crypto.Crypto;

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const commandReadModelStore = createCommandReadModelStore(createEmptyReadModel(yield* nowIso));

  const commandQueue = yield* Queue.unbounded<CommandEnvelope>();
  const eventPubSub = yield* PubSub.unbounded<OrchestrationEvent>();

  const processEnvelope = (envelope: CommandEnvelope): Effect.Effect<void> => {
    const dispatchStartSequence = commandReadModelStore.getReadModel().snapshotSequence;
    // Events this dispatch appended. Reconcile republishes only these: a
    // shared state directory can contain events another server already
    // handled, and republishing them starts a second provider turn.
    const appendedEventIds = new Set<OrchestrationEvent["eventId"]>();
    let processingStartedAtMs = 0;
    let managerReplay = false;
    let staleResultBatch = false;
    const aggregateRef = commandToAggregateRef(envelope.command);
    const baseMetricAttributes = {
      commandType: envelope.command.type,
      aggregateKind: aggregateRef.aggregateKind,
    } as const;
    const reconcileReadModelAfterDispatchFailure = Effect.gen(function* () {
      const persistedEvents = yield* Stream.runCollect(
        eventStore.readFromSequence(dispatchStartSequence),
      ).pipe(Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)));
      if (persistedEvents.length === 0) {
        return;
      }

      const staged = commandReadModelStore.beginStage();
      for (const persistedEvent of persistedEvents) {
        yield* commandReadModelStore.stageEvent(staged, persistedEvent);
      }
      commandReadModelStore.commitStage(staged);

      for (const persistedEvent of persistedEvents) {
        if (appendedEventIds.has(persistedEvent.eventId)) {
          published(persistedEvent);
          yield* PubSub.publish(eventPubSub, persistedEvent);
        }
      }
    });

    return Effect.exit(
      Effect.gen(function* () {
        processingStartedAtMs = yield* Clock.currentTimeMillis;
        yield* Effect.annotateCurrentSpan({
          "orchestration.command_id": envelope.command.commandId,
          "orchestration.command_type": envelope.command.type,
          "orchestration.aggregate_kind": aggregateRef.aggregateKind,
          "orchestration.aggregate_id": aggregateRef.aggregateId,
        });

        const replay = Effect.gen(function* () {
          const existingReceipt = yield* commandReceiptRepository.getByCommandId({
            commandId: envelope.command.commandId,
          });
          if (Option.isSome(existingReceipt)) {
            const approval = envelope.managerPhaseApproval;
            const command = envelope.command;
            // A receipt only proves this exact command was handled. Replaying it
            // for a command aimed at another aggregate would report success for
            // work that never happened.
            if (
              existingReceipt.value.aggregateKind !== aggregateRef.aggregateKind ||
              existingReceipt.value.aggregateId !== aggregateRef.aggregateId ||
              (existingReceipt.value.status === "accepted" &&
                (approval === undefined
                  ? (yield* sql`SELECT 1 FROM manager_phases WHERE decision_id=${command.commandId} LIMIT 1`)
                      .length > 0
                  : command.type !== "thread.turn.start" ||
                    command.message.source !== undefined ||
                    !(yield* managerPhases(sql).matchApproval({
                      ...approval,
                      coordinatorId: command.threadId,
                      decisionId: command.commandId,
                    }))))
            ) {
              return yield* new OrchestrationCommandIdConflictError({
                commandId: envelope.command.commandId,
                receiptAggregateKind: existingReceipt.value.aggregateKind,
                receiptAggregateId: existingReceipt.value.aggregateId,
                commandAggregateKind: aggregateRef.aggregateKind,
                commandAggregateId: aggregateRef.aggregateId,
              });
            }
            if (existingReceipt.value.status === "accepted") {
              return {
                sequence: existingReceipt.value.resultSequence,
              };
            }
            return yield* new OrchestrationCommandPreviouslyRejectedError({
              commandId: envelope.command.commandId,
              detail: existingReceipt.value.error ?? "Previously rejected.",
            });
          }
          return null;
        });
        const receipt = yield* replay;
        const probe = envelope.command;
        if (probe.type === "thread.archive" && probe.archiveReceiptOnly) {
          const guard = probe.agentLifecycle;
          const target = commandReadModelStore.getThread(probe.threadId);
          const project =
            guard?.projectId !== undefined
              ? commandReadModelStore.getProject(guard.projectId)
              : undefined;
          if (
            !receipt ||
            !guard ||
            !probe.commandId.startsWith("cp-remote-archive:") ||
            !target ||
            target.deletedAt != null ||
            target.archivedAt == null ||
            target.createdAt !== guard.createdAt ||
            target.projectId !== guard.projectId ||
            !project ||
            project.deletedAt != null ||
            project.assistant?.coordinatorThreadId === target.id ||
            (guard.oneOffOnly && target.pinnedAt != null)
          ) {
            return yield* new OrchestrationCommandInvariantError({
              commandType: probe.type,
              detail: "The original linked archive could not be confirmed.",
            });
          }
        }
        if (envelope.remoteManager && receipt) {
          // A mismatched retry must not replace the original successful receipt.
          managerReplay = true;
          const expected = envelope.remoteManager;
          const grant =
            probe.type === "thread.create"
              ? yield* remoteManagerCreation(sql, probe.threadId)
              : null;
          if (
            probe.type !== "thread.create" ||
            !grant ||
            grant.commandId !== probe.commandId ||
            grant.createdAt !== probe.createdAt ||
            grant.projectId !== probe.projectId ||
            grant.identity.machineId !== expected.machineId ||
            grant.identity.projectId !== expected.projectId ||
            grant.identity.creatorThreadId !== expected.creatorThreadId
          )
            return yield* new OrchestrationCommandInvariantError({
              commandType: probe.type,
              detail: "The original manager placement could not be verified.",
            });
        }
        if (probe.commandId.startsWith(stoppedNoticePrefix))
          return yield* new AgentCapacityDeferred({ detail: "Reserved completion notice." });
        const recovery = envelope.interruptedRecovery;
        if (
          recovery ||
          probe.commandId.startsWith(recoveryPrefix) ||
          ((probe.type === "thread.turn.start" || probe.type === "thread.message.user.append") &&
            probe.message.messageId.startsWith(recoveryPrefix))
        ) {
          if (
            !recovery ||
            receipt ||
            probe.type !== "thread.turn.start" ||
            probe.threadId !== recovery.row.target ||
            probe.commandId !== recoveryPrefix + recovery.row.request ||
            probe.message.messageId !== recoveryPrefix + recovery.row.request ||
            probe.message.text !== resumeAssignment ||
            probe.message.attachments.length ||
            probe.message.context ||
            probe.message.source?.kind !== "agent" ||
            !probe.message.source.hidden ||
            probe.message.source.threadId ||
            probe.message.source.replyTo !== recoveryOwner(recovery.row) ||
            probe.sourceProposedPlan ||
            probe.modelSelection ||
            probe.bootstrap ||
            envelope.localAgentSender ||
            envelope.manager ||
            envelope.remoteManager ||
            envelope.managerPhaseApproval
          )
            return yield* new AgentCapacityDeferred({ detail: "Reserved assignment recovery." });
        }
        if (receipt) return receipt;

        if (
          envelope.command.type === "thread.auto-settle" &&
          (yield* eventStore.hasEventAfter({
            aggregateKind: "thread",
            aggregateId: envelope.command.threadId,
            sequenceExclusive: envelope.command.snapshotSequence,
          }))
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: envelope.command.type,
            detail: `thread ${envelope.command.threadId} changed before automatic settlement`,
          });
        }

        // The decider compares the lookup inputs. Only recreation needs an
        // event check, since it can reset a thread to the same field values.
        if (
          envelope.command.type === "thread.pull-request.sync" &&
          (yield* eventStore.hasEventAfter({
            aggregateKind: "thread",
            aggregateId: envelope.command.threadId,
            sequenceExclusive: envelope.command.snapshotSequence,
            type: "thread.created",
          }))
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: envelope.command.type,
            detail: `thread ${envelope.command.threadId} was recreated before pull request discovery`,
          });
        }

        if (
          envelope.command.type === "thread.auto-settle" &&
          threadBackgroundLiveness.getThreadBackgroundLiveness(envelope.command.threadId) !== null
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: envelope.command.type,
            detail: `thread ${envelope.command.threadId} has live background work`,
          });
        }

        // New and moved projects do not carry a resolved identity in the event-derived
        // command model. Legacy PR edits need it to identify the link they replace.
        if (
          envelope.command.type === "thread.meta.update" &&
          envelope.command.linkedPullRequest !== undefined
        ) {
          const threadId = envelope.command.threadId;
          const thread = commandReadModelStore.getThread(threadId);
          if (thread !== undefined) {
            const project = yield* projectionSnapshotQuery.getProjectShellById(thread.projectId);
            if (Option.isSome(project)) {
              const existingProject = commandReadModelStore.getProject(thread.projectId);
              if (existingProject !== undefined) {
                commandReadModelStore.setProject({
                  ...existingProject,
                  repositoryIdentity: project.value.repositoryIdentity,
                });
              }
            }
          }
        }

        // Compact snapshots omit activities. Consult the durable markers for every
        // archived-thread mutation and for a fence that could race with cancellation.
        const handoffActivities =
          aggregateRef.aggregateKind === "thread" &&
          ((envelope.command.type === "thread.session.stop" && envelope.command.handoffWaitId) ||
            (envelope.command.type === "thread.archive" && envelope.command.handoff) ||
            (envelope.command.type === "thread.unarchive" && envelope.command.handoffRelease) ||
            commandReadModelStore.getThread(aggregateRef.aggregateId)?.archivedAt != null)
            ? yield* projectionSnapshotQuery.getHandoffActivities(
                aggregateRef.aggregateId as ThreadId,
              )
            : undefined;
        if (
          envelope.command.type === "thread.archive" &&
          envelope.command.handoff &&
          threadBackgroundLiveness.getThreadBackgroundLiveness(envelope.command.threadId) !== null
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: envelope.command.type,
            detail: "The original agent still has live background work.",
          });
        }

        // Command snapshots omit activities at startup and cap them while running.
        // Read this request's durable state before deciding how to send the answer.
        const userInputActivity =
          envelope.command.type === "thread.user-input.respond" ||
          envelope.command.type === "thread.user-input.dismiss"
            ? yield* projectionSnapshotQuery.getUserInputActivity(envelope.command)
            : Option.none();
        const statusCommand =
          envelope.command.type === "project.status.set" ? envelope.command : null;
        const statusGuard = statusCommand
          ? yield* permitsStatusWrite(
              sql,
              commandReadModelStore.getReadModel(),
              statusCommand,
              statusPlacements,
              lineage,
              envelope.statusPeer,
            ).pipe(
              Effect.orElseSucceed(
                () => "Could not read this Status row's history. Try again." as const,
              ),
            )
          : true;
        const staleStatus = (revision = false) =>
          new OrchestrationCommandInvariantError({
            commandType: "project.status.set",
            detail: revision
              ? "Cannot verify this result. The Status revision, assignment or active delivery changed, or no assignment was recorded when this manager was linked to the line. Preserve the current row and reconcile the original assignment. If the question still stands, ask it in a turn the user started."
              : "Cannot verify this result against the current request and unchanged Status row. Check the assignment, delivery receipt, linked machine and row history. Leave newer edits and outstanding approvals in place.",
          });
        if (typeof statusGuard === "string")
          return yield* new OrchestrationCommandInvariantError({
            commandType: "project.status.set",
            detail: `Cannot verify this result. ${statusGuard}`,
          });
        if (!statusGuard) return yield* staleStatus();
        const verifiedManager = envelope.manager
          ? yield* placedManagerScope(
              lineage,
              commandReadModelStore.getReadModel(),
              probe,
              envelope.manager,
            )
          : undefined;
        if (
          probe.type === "project.meta.update" &&
          probe.assistant &&
          commandReadModelStore.getProject(probe.projectId)?.assistant == null
        ) {
          // A pin in an Assistant Project would grant unrelated local tools.
          for (const thread of commandReadModelStore.getReadModel().threads) {
            if (
              thread.projectId === probe.projectId &&
              thread.pinnedAt != null &&
              (yield* remoteManagerCreation(sql, thread.id))
            )
              return yield* new OrchestrationCommandInvariantError({
                commandType: probe.type,
                detail: "Unpin linked managers before making this workspace a Project.",
              });
          }
        }
        const managerSettlement =
          (probe.type === "thread.settle" || probe.type === "thread.auto-settle") &&
          commandReadModelStore.getThread(probe.threadId)?.pinnedAt != null &&
          (yield* remoteManagerCreation(sql, probe.threadId)) !== null;
        const verifiedPlacements =
          statusCommand?.change.kind === "upsert" && statusCommand.change.agents?.length
            ? yield* statusOwnership(
                [
                  {
                    projectId: statusCommand.projectId,
                    assistant: commandReadModelStore.getProject(statusCommand.projectId)?.assistant,
                  },
                ],
                statusCommand.change.agents,
              ).pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationCommandInvariantError({
                      commandType: "project.status.set",
                      detail: "Could not verify the linked agent placement.",
                      cause,
                    }),
                ),
              )
            : undefined;
        let heldAnswers: readonly string[] = [];
        if (
          probe.type === "thread.turn.start" &&
          !probe.message.source &&
          !envelope.localAgentSender
        ) {
          const target = commandReadModelStore.getThread(probe.threadId);
          const board = target && commandReadModelStore.getProject(target.projectId)?.assistant;
          if (
            board &&
            !board.scope &&
            board.coordinatorThreadId === probe.threadId &&
            !board.archivedAt &&
            !board.retiredAt
          ) {
            const candidates = correctedAnswers(probe.message.text, board.statuses ?? []);
            if (candidates.length) {
              const pending = yield* pendingStatusAnswers(sql, probe.threadId, candidates).pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationCommandInvariantError({
                      commandType: probe.type,
                      detail: "Could not verify pending decision deliveries.",
                      cause,
                    }),
                ),
              );
              heldAnswers = pending.map((row) => row.id);
            }
          }
        }
        const eventBase = yield* decideOrchestrationCommand({
          heldAnswers,
          ...(envelope.remoteManager ? { remoteManager: envelope.remoteManager } : {}),
          managerSettlement,
          verifiedManager,
          command: envelope.command,
          resendsWaitingStart: envelope.resendsWaitingStart,
          readModel: commandReadModelStore.getReadModel(),
          ...(verifiedPlacements ? { placements: verifiedPlacements } : {}),
          ...(handoffActivities ? { handoffActivities } : {}),
          ...(Option.isSome(userInputActivity)
            ? { userInputActivity: userInputActivity.value }
            : {}),
        }).pipe(
          Effect.provideService(Crypto.Crypto, crypto),
          Effect.mapError((cause) =>
            isOrchestrationCommandRejection(cause)
              ? cause
              : new OrchestrationCommandInvariantError({
                  commandType: envelope.command.type,
                  detail: "Failed to generate an event identifier.",
                  cause,
                }),
          ),
        );
        const plannedEvents = Array.isArray(eventBase) ? eventBase : [eventBase];
        if (
          envelope.clarificationText &&
          probe.type === "thread.message.assistant.complete" &&
          probe.messageId.startsWith("clarification:")
        ) {
          const event = plannedEvents[0];
          if (event?.type === "thread.message-sent")
            Object.assign(event.payload, { text: envelope.clarificationText });
        }
        // An agent-shaped client message alone is not trusted provenance.
        // Only an internal append or a locally authenticated sender can fold a turn.
        const internalDelivery =
          envelope.command.type === "thread.message.user.append" || !!envelope.localAgentSender;
        // Only server progress checks and validated assignment wakes may be hidden.
        for (const event of plannedEvents) {
          if (event.type !== "thread.message-sent") continue;
          const source = event.payload.source;
          if (source?.kind !== "agent" || !source.hidden || recovery) continue;
          if (
            envelope.command.type === "thread.message.user.append" &&
            event.payload.role === "user" &&
            isNudgeMessageId(event.payload.messageId)
          )
            continue;
          const { hidden: _hidden, ...visible } = source;
          Object.assign(event.payload, { source: visible });
        }
        if (internalDelivery) {
          for (const event of plannedEvents) {
            if (event.type !== "thread.message-sent" || event.payload.role !== "user") continue;
            const source = event.payload.source;
            if (
              source?.kind !== "agent" ||
              // A hidden check is not routine activity: its reply is the visible update.
              source.hidden ||
              source.scheduleId ||
              (!source.threadId && !isStatusMessageId(event.payload.messageId))
            )
              continue;
            const target = commandReadModelStore.getThread(event.payload.threadId);
            if (
              !target ||
              commandReadModelStore.getProject(target.projectId)?.assistant?.coordinatorThreadId !==
                target.id
            )
              continue;
            Object.assign(event.payload, { source: { ...source, quietOrigin: true } });
          }
        }
        // Stamp the dispatching client's origin onto every event the command
        // produced. The decider stays pure; attribution is an engine concern.
        const eventBases =
          !envelope.localAgentSender &&
          envelope.origin === undefined &&
          !envelope.agentEstimate &&
          !envelope.agentExecutionRole
            ? plannedEvents
            : plannedEvents.map((planned) => ({
                ...planned,
                metadata: {
                  ...planned.metadata,
                  ...(planned.type === "thread.message-sent" && envelope.localAgentSender
                    ? { localAgentSender: envelope.localAgentSender }
                    : {}),
                  ...(envelope.origin ? { origin: envelope.origin } : {}),
                  ...(planned.type === "thread.created" && envelope.agentExecutionRole
                    ? { agentExecutionRole: envelope.agentExecutionRole }
                    : {}),
                  ...(planned.type === "thread.created" && envelope.agentEstimate
                    ? { agentEstimate: envelope.agentEstimate }
                    : {}),
                },
              }));
        // The one launch check: live memory on this machine, right now. It runs
        // before the write transaction so a slow reading never holds the writer
        // lock. Only the first agent start that is not steering is checked,
        // matching the transactional step, which then just uses this decision.
        const launchDecisions = new Map<string, string | null>();
        if (admission) {
          const command = envelope.command;
          const firstAgentTurn =
            command.type === "thread.turn.start" &&
            command.message.messageId.startsWith(AGENT_FIRST_MESSAGE_PREFIX);
          const phaseTurn =
            command.type === "thread.turn.start" &&
            command.message.messageId.startsWith(phasePrefix);
          for (const start of eventBases) {
            if (start.type !== "thread.turn-start-requested") continue;
            const thread = commandReadModelStore.getThread(start.aggregateId);
            if (!thread) continue;
            if (!firstAgentTurn && !phaseTurn) {
              const [destination] = yield* agentDestination(start.aggregateId).pipe(
                Effect.orElseSucceed(() => []),
              );
              if (destination && (!destination.agent || destination.active)) continue;
            }
            launchDecisions.set(
              thread.id,
              yield* admission.launch(thread.id, envelope.launchMeasured && firstAgentTurn),
            );
            break;
          }
        }
        const committedCommand = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const command = envelope.command;
              const restart = envelope.restartPreparation;
              if (restart && command.type === "thread.session.set") {
                yield* sql`UPDATE orchestration_command_receipts SET status=status WHERE 0`;
                const [owned] = yield* sql`SELECT 1 FROM projection_thread_sessions s
                  JOIN projection_threads t ON t.thread_id=s.thread_id
                  WHERE s.thread_id=${command.threadId} AND s.status=${restart.status}
                    AND (${restartAllowedByStop(sql, command.threadId, restart.activeTurnId ?? restart.previousTurnId ?? null)})
                      = ${command.session.status === "stopped" ? 0 : 1}
                    AND NOT EXISTS (SELECT 1 FROM projection_turns newer
                      WHERE newer.thread_id=s.thread_id AND newer.turn_id IS NULL AND newer.state='pending'
                        -- Proven unsent, so it is sent once this turn runs again.
                        AND NOT EXISTS (SELECT 1 FROM waiting_turn_starts unsent
                          WHERE unsent.thread_id=newer.thread_id
                            AND unsent.message_id=newer.pending_message_id
                            AND unsent.handed_over_at IS NULL)
                        AND NOT EXISTS (
                          SELECT 1 FROM projection_turns active
                          JOIN projection_thread_messages m ON m.thread_id=active.thread_id
                            AND m.message_id=newer.pending_message_id AND m.role='user'
                            AND json_extract(m.source_json,'$.kind') IS NOT 'agent'
                          JOIN orchestration_events ack ON ack.aggregate_kind='thread'
                            AND ack.stream_id=active.thread_id AND ack.event_type='thread.activity-appended'
                            AND ack.command_id GLOB 'server:user-steer:*'
                            AND json_extract(ack.payload_json,'$.activity.kind')='provider.user-steer.accepted'
                            AND json_extract(ack.payload_json,'$.activity.turnId')=active.turn_id
                            AND json_extract(ack.payload_json,'$.activity.payload.requestId')=m.message_id
                          WHERE active.thread_id=s.thread_id AND active.turn_id=s.active_turn_id
                            AND active.state='running' AND active.row_id<newer.row_id
                            AND ack.sequence<=${restart.snapshotSequence}
                            AND ack.sequence>(SELECT max(req.sequence) FROM orchestration_events req
                              WHERE req.aggregate_kind='thread' AND req.stream_id=s.thread_id
                                AND req.event_type='thread.turn-start-requested'
                                AND json_extract(req.payload_json,'$.messageId')=m.message_id)
                        ))
                    AND s.active_turn_id IS ${restart.activeTurnId} AND s.updated_at=${restart.updatedAt}
                    AND t.created_at=${restart.createdAt} AND t.deleted_at IS NULL AND t.archived_at IS NULL
                    AND t.pending_approval_count=0 AND t.pending_user_input_count=0
                    AND NOT EXISTS (SELECT 1 FROM orchestration_events WHERE aggregate_kind='thread'
                      AND stream_id=${command.threadId} AND sequence>${restart.snapshotSequence}
                      AND event_type IN ('thread.session-stop-requested','thread.session-set','thread.turn-start-requested'))`;
                if (!owned)
                  return {
                    committedEvents: [],
                    attachmentCleanups: [],
                    lastSequence: dispatchStartSequence,
                    stagedReadModel: null,
                  } as const;
                // Same-turn steering has an acceptance receipt instead of turn.started.
                // Under this writer lock every remaining pending row passed the exact
                // receipt check above or waits to be sent. Never let a resumed turn adopt
                // either as its root.
                yield* sql`DELETE FROM projection_turns WHERE thread_id=${command.threadId}
                  AND turn_id IS NULL AND state='pending'`;
                yield* restart.persist;
              }
              const firstAgentTurn =
                command.type === "thread.turn.start" &&
                command.message.messageId.startsWith(AGENT_FIRST_MESSAGE_PREFIX);
              const phaseTurn =
                command.type === "thread.turn.start" &&
                command.message.messageId.startsWith(phasePrefix);
              const starts = eventBases.filter(
                (event) => event.type === "thread.turn-start-requested",
              );
              if (admission && starts.length) {
                // Take SQLite's writer lock before establishing a read snapshot.
                // The local command queue cannot serialize a second connection.
                yield* sql`UPDATE orchestration_command_receipts SET status = status WHERE 0`;
                const concurrent = yield* replay;
                if (concurrent && recovery)
                  return yield* new AgentCapacityDeferred({
                    detail: "Assignment already resumed.",
                  });
                if (concurrent) {
                  return {
                    committedEvents: [],
                    attachmentCleanups: [],
                    lastSequence: concurrent.sequence,
                    stagedReadModel: null,
                  } as const;
                }
              }
              if (recovery) {
                const { target, manager, project } = recovery.row;
                const unavailable = new AgentCapacityDeferred({
                  detail: "The interrupted assignment is no longer safe to resume.",
                });
                if (
                  !admission ||
                  starts.length !== 1 ||
                  launchDecisions.get(target) !== null ||
                  threadBackgroundLiveness.getThreadBackgroundLiveness(target) !== null ||
                  (yield* deliveries.hasHeldDelivery(target)) ||
                  (yield* deliveries.hasHeldDelivery(recovery.row.coordinator)) ||
                  (manager !== target &&
                    manager !== recovery.row.coordinator &&
                    (yield* deliveries.hasHeldDelivery(manager))) ||
                  !(yield* canRecover(sql, recovery, admission.environmentId)) ||
                  (yield* statusPlacements.pipe(Effect.mapError(() => unavailable))).some(
                    (r) =>
                      r.threadId === target ||
                      r.threadId === manager ||
                      (r.homeProjectId === project &&
                        r.creatorThreadId === target &&
                        r.state !== "settled"),
                  )
                )
                  return yield* unavailable;
              }
              if (
                command.type === "thread.turn.start" ||
                command.type === "thread.message.user.append"
              ) {
                const id = command.message.messageId;
                const prefix = "cp-managed-send:instruction-";
                const heldPrefix = "cp-send:" + command.threadId + ":managed-v2:" + prefix;
                const held = command.type === "thread.turn.start" && id.startsWith(heldPrefix);
                if (held || command.commandId.startsWith(prefix)) {
                  const source = command.message.source;
                  const reason = yield* instructionBlock(
                    sql,
                    held ? id.slice(heldPrefix.length) : command.commandId.slice(prefix.length),
                    source?.kind === "agent" ? (source.threadId ?? "") : "",
                    command.threadId,
                    held,
                  );
                  if (reason) {
                    staleResultBatch = true;
                    return yield* new OrchestrationCommandInvariantError({
                      commandType: command.type,
                      detail: reason + " Nothing was sent.",
                    });
                  }
                }

                const ownClaim =
                  command.type === "thread.turn.start"
                    ? queuedManagerClaim({ threadId: command.threadId, messageId: id })
                    : null;
                if (ownClaim !== null && command.message.source?.kind === "agent") {
                  const undone = yield* managerTurnUndone(
                    sql,
                    ownClaim,
                    command.message.source.threadId ?? "",
                  );
                  if (undone) {
                    staleResultBatch = true;
                    return yield* new OrchestrationCommandInvariantError({
                      commandType: command.type,
                      detail: undone.detail + " Nothing was sent.",
                    });
                  }
                }

                // The sender's own check can be stale by now, or predate this rule.
                // A deferral leaves no receipt, so the same delivery can start later.
                const sender = command.message.source;
                if (
                  command.type === "thread.turn.start" &&
                  sender?.kind === "agent" &&
                  !sender.scheduleId &&
                  !recovery &&
                  !phaseTurn
                ) {
                  const report = isDeliveryReport(id, command.threadId);
                  const blocked = yield* agentStartBlock(
                    sql,
                    command.threadId,
                    report ||
                      isAgentPushMessageId(id) ||
                      id.startsWith(`cp-remote-send:${command.threadId}:result:`),
                    report,
                  );
                  if (blocked) return yield* new AgentCapacityDeferred({ detail: blocked.detail });
                }

                const [prior] = yield* sql<{ text: string; message_id: string }>`
                  SELECT message_id, text FROM projection_thread_messages
                  WHERE message_id IN (${id}, ${"clarification:" + id})
                  ORDER BY message_id = ${id} LIMIT 1`;
                if (
                  id.startsWith("clarification:") ||
                  (prior &&
                    (prior.message_id !== id ||
                      isProgressQuestion(prior.text) ||
                      isProgressQuestion(command.message.text)))
                )
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: "This clarification has already been submitted.",
                  });
              }
              if (
                command.type === "thread.turn.start" &&
                isProgressQuestion(command.message.text)
              ) {
                // The normal receipt path above acknowledges identical submissions.
                // A second command cannot start another turn for that same message.
                const target = commandReadModelStore.getThread(command.threadId);
                const project = target && commandReadModelStore.getProject(target.projectId);
                const owner = project?.assistant;
                if (
                  !owner ||
                  project?.deletedAt ||
                  owner.scope ||
                  owner.archivedAt ||
                  owner.retiredAt ||
                  owner.coordinatorThreadId !== command.threadId ||
                  envelope.managerPhaseApproval ||
                  command.sourceProposedPlan ||
                  envelope.managedAnswer ||
                  envelope.localAgentSender ||
                  (yield* sql`SELECT 1 FROM orchestration_events WHERE aggregate_kind='thread'
                    AND stream_id=${command.threadId} AND event_type='thread.turn-start-requested'
                    AND json_extract(payload_json,'$.messageId')=${command.message.messageId} LIMIT 1`)
                    .length
                )
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail:
                      "This clarification is no longer available or has already been submitted.",
                  });
              }
              if (
                command.type === "thread.turn.start" &&
                isAgentPushMessageId(command.message.messageId)
              ) {
                const id = command.message.messageId;
                const recovery = command.commandId.startsWith(REGISTRY_RETRY_PREFIX);
                const retry = recovery || command.commandId === agentDeliveryRetryId(id);
                if (
                  (retry || command.commandId === agentDeliveryStartId(id)) &&
                  !(yield* deliveries.canStartResultBatch(
                    command.threadId,
                    [id, ...envelope.additionalAgentResults],
                    retry,
                    recovery ? command.commandId : undefined,
                  ))
                ) {
                  // A stopped follower must not consume an eligible head's start ID.
                  staleResultBatch = true;
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: "The queued agent results changed before delivery.",
                  });
                }
              }
              if (
                command.type === "thread.turn.start" &&
                !envelope.resendsWaitingStart &&
                command.message.messageId.startsWith(
                  "cp-send:" + command.threadId + ":managed-v2:",
                ) &&
                !(yield* deliveries.canStartManagedSend(
                  command.threadId,
                  command.message.messageId,
                ))
              ) {
                staleResultBatch = true;
                return yield* new OrchestrationCommandInvariantError({
                  commandType: command.type,
                  detail: "The queued managed send changed before delivery.",
                });
              }
              const answer = envelope.managedAnswer;
              if (
                answer &&
                (command.type !== "thread.turn.start" ||
                  command.threadId !== answer.target ||
                  envelope.localAgentSender !== answer.sender ||
                  command.message.source?.kind !== "agent" ||
                  command.message.source.threadId !== answer.sender ||
                  command.message.source.replyTo !== undefined ||
                  !(yield* verifyManagedAnswer(sql, answer)))
              ) {
                return yield* new OrchestrationCommandInvariantError({
                  commandType: command.type,
                  detail: "The clarification has expired or was already answered.",
                });
              }
              if (envelope.manager) {
                const manager = envelope.manager;
                const records = yield* statusPlacements.pipe(
                  Effect.mapError(
                    () =>
                      new OrchestrationCommandInvariantError({
                        commandType: command.type,
                        detail: "Could not verify the manager placement.",
                      }),
                  ),
                );
                const record = records.find((r) => r.threadId === manager.caller.id);
                if (
                  !record ||
                  !manager.project.assistant ||
                  !isActiveManager(
                    manager.claimed ? confirmedPlacement(record) : record,
                    manager.project.assistant.coordinatorThreadId,
                  ) ||
                  record.homeProjectId !== manager.project.id ||
                  record.machineId !== manager.machineId ||
                  record.peerProjectId !== manager.peerProjectId ||
                  (record.peerCreatedAt ?? record.createdAt) !== manager.caller.createdAt
                )
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: "The linked manager placement changed before dispatch.",
                  });
              }
              if ("agentLifecycle" in command && command.agentLifecycle) {
                const guard = command.agentLifecycle;
                const project = commandReadModelStore.getProject(guard.projectId);
                const target = commandReadModelStore.getThread(command.threadId);
                const caller = guard.localCaller;
                const actor = caller && commandReadModelStore.getThread(caller.id);
                if (
                  !project ||
                  project.deletedAt != null ||
                  !target ||
                  target.projectId !== guard.projectId ||
                  target.deletedAt != null ||
                  target.archivedAt != null ||
                  target.createdAt !== guard.createdAt ||
                  project.assistant?.coordinatorThreadId === target.id ||
                  (guard.oneOffOnly && target.pinnedAt != null) ||
                  (caller &&
                    !verifiedManager &&
                    (!actor ||
                      actor.deletedAt != null ||
                      actor.archivedAt != null ||
                      actor.createdAt !== caller.createdAt ||
                      agentManagerRole(project, actor) !==
                        (guard.oneOffOnly ? "standing" : "coordinator")))
                ) {
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: "The agent or its management authority changed before dispatch.",
                  });
                }
              }
              // Only agent-driven settlement needs this stricter check. The user's
              // Settle button can still dismiss an asynchronous question. Compact
              // command snapshots may omit approvals and held deliveries.
              if (
                (command.type === "thread.settle" || command.type === "thread.archive") &&
                (command.commandId.startsWith("mcp-agent-settle:") ||
                  command.commandId.startsWith("cp-remote-settle:"))
              ) {
                const pending = yield* sql`
                  SELECT 1 FROM projection_threads t WHERE t.thread_id = ${command.threadId}
                    AND (t.pending_approval_count > 0 OR t.pending_user_input_count > 0
                      OR (${command.type} = 'thread.archive' AND t.settled_at IS NULL)
                      OR EXISTS (
                        SELECT 1 FROM projection_thread_sessions s WHERE s.thread_id = t.thread_id
                          AND s.status IN ('starting', 'running')
                      )
                      OR EXISTS (
                        SELECT 1 FROM projection_turns p WHERE p.thread_id = t.thread_id
                          AND p.turn_id IS NULL AND p.pending_message_id IS NOT NULL
                          AND p.state = 'pending'
                      ))
                `;
                if (
                  pending.length ||
                  threadBackgroundLiveness.getThreadBackgroundLiveness(command.threadId) !== null ||
                  (yield* deliveries.hasHeldDelivery(command.threadId))
                )
                  return yield* new OrchestrationThreadSettleBlockedError({
                    threadId: command.threadId,
                  });
              }
              if (
                envelope.command.type === "project.coordinator.restore" &&
                envelope.movePermit?.projectId !== envelope.command.projectId
              ) {
                return yield* new OrchestrationProjectMoveFencedError({
                  projectId: envelope.command.projectId,
                });
              }
              if (envelope.onlyIf && !(yield* envelope.onlyIf))
                return {
                  committedEvents: [],
                  attachmentCleanups: [],
                  lastSequence: dispatchStartSequence,
                  stagedReadModel: null,
                } as const;
              // A forked send can observe Stop just before another turn starts.
              // Recheck ownership in the transaction that would publish ready.
              if (
                envelope.canceledPushSequence !== undefined &&
                envelope.command.type === "thread.session.set"
              ) {
                const { threadId, session } = envelope.command;
                const owned = yield* sql`
                  SELECT 1 FROM projection_thread_sessions
                  WHERE thread_id = ${threadId} AND status = 'starting' AND active_turn_id IS NULL
                    AND provider_instance_id = ${session.providerInstanceId ?? null}
                    AND NOT EXISTS (
                      SELECT 1 FROM orchestration_events
                      WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
                        AND sequence > ${envelope.canceledPushSequence}
                        AND event_type IN ('thread.turn-start-requested', 'thread.session-stop-requested')
                    )
                `;
                if (!owned.length) {
                  return {
                    committedEvents: [],
                    attachmentCleanups: [],
                    lastSequence: dispatchStartSequence,
                    stagedReadModel: null,
                  } as const;
                }
              }
              // Check every affected Project inside the same write transaction as
              // the events. This includes new threads and multi-aggregate commands.
              const projectIds = new Set<string>();
              for (const event of eventBases) {
                if (event.aggregateKind === "project") {
                  projectIds.add(event.aggregateId);
                  if (
                    "workspaceRoot" in event.payload &&
                    typeof event.payload.workspaceRoot === "string"
                  ) {
                    yield* assertProjectWorkspaceAvailable(
                      sql,
                      event.aggregateId,
                      event.payload.workspaceRoot,
                    ).pipe(
                      Effect.catchTag("ProjectMoveFenceError", () =>
                        Effect.fail(
                          new OrchestrationProjectMoveFencedError({ projectId: event.aggregateId }),
                        ),
                      ),
                    );
                  }
                }
                if (event.aggregateKind === "thread") {
                  const thread = commandReadModelStore.getThread(event.aggregateId);
                  if (thread !== undefined) projectIds.add(thread.projectId);
                }
                if ("projectId" in event.payload && typeof event.payload.projectId === "string") {
                  projectIds.add(event.payload.projectId);
                }
              }
              for (const projectId of projectIds) {
                const owner = yield* projectMoveFenceOwner(sql, projectId);
                const permit = envelope.movePermit;
                if (permit?.projectId === projectId ? owner !== permit.moveId : owner !== null) {
                  return yield* new OrchestrationProjectMoveFencedError({ projectId });
                }
              }
              // A second client can acknowledge an already read revision with a
              // fresh command ID. Preserve idempotency without waking subscribers.
              if (command.type === "thread.quiet.read" || command.type === "thread.quiet.publish") {
                const current = commandReadModelStore.getThread(command.threadId)?.quietThread;
                const next = eventBases[0];
                if (
                  current &&
                  next?.type === "thread.meta-updated" &&
                  NodeUtil.isDeepStrictEqual(current, next.payload.quietThread)
                ) {
                  const [existing] = yield* sql<{ sequence: number }>`
                    SELECT sequence FROM orchestration_events
                    WHERE aggregate_kind='thread' AND stream_id=${command.threadId}
                      AND event_type='thread.meta-updated' AND ${sql.literal(hasQuietState)}
                    ORDER BY sequence DESC LIMIT 1`;
                  if (existing) {
                    yield* commandReceiptRepository.upsert({
                      commandId: command.commandId,
                      aggregateKind: "thread",
                      aggregateId: command.threadId,
                      acceptedAt: command.createdAt,
                      resultSequence: existing.sequence,
                      status: "accepted",
                      error: null,
                    });
                    return {
                      committedEvents: [],
                      attachmentCleanups: [],
                      lastSequence: existing.sequence,
                      stagedReadModel: null,
                    };
                  }
                }
              }
              // A create can leave a durable shell after deferral or restart.
              // Follow-ups, queue drains and alternate turn commands must not
              // start it before the original reserved first message.
              for (const event of eventBases) {
                if (event.type !== "thread.turn-start-requested") continue;
                const [shell] = yield* sql<{ command_id: string; creator: string | null }>`
                  SELECT created.command_id, json_extract(created.payload_json,'$.createdByThreadId') AS creator
                  FROM orchestration_events created
                  WHERE created.aggregate_kind = 'thread' AND created.stream_id = ${event.aggregateId}
                    AND created.event_type = 'thread.created'
                    AND created.command_id GLOB 'cp-agent-create:*'
                    AND NOT EXISTS (
                      SELECT 1 FROM orchestration_events started
                      WHERE started.aggregate_kind = 'thread' AND started.stream_id = created.stream_id
                        AND started.event_type = 'thread.turn-start-requested'
                        AND started.sequence > created.sequence
                    ) LIMIT 1
                `;
                if (
                  shell &&
                  (!firstAgentTurn ||
                    command.threadId !== event.aggregateId ||
                    command.message.messageId !==
                      AGENT_FIRST_MESSAGE_PREFIX +
                        shell.command_id.slice("cp-agent-create:".length))
                )
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: "The agent is awaiting its original admitted first turn.",
                  });
                if (firstAgentTurn && envelope.localAgentSender) {
                  const actor =
                    envelope.localAgentSender !== undefined
                      ? commandReadModelStore.getThread(envelope.localAgentSender)
                      : undefined;
                  const target = commandReadModelStore.getThread(event.aggregateId);
                  const project =
                    target !== undefined
                      ? commandReadModelStore.getProject(target.projectId)
                      : undefined;
                  const prior = yield* sql`SELECT 1 WHERE
                    EXISTS (SELECT 1 FROM projection_turns WHERE thread_id=${event.aggregateId})
                    OR EXISTS (SELECT 1 FROM projection_thread_messages WHERE thread_id=${event.aggregateId} AND role='user')
                    OR EXISTS (SELECT 1 FROM orchestration_command_receipts WHERE command_id=${command.message.messageId})`;
                  if (
                    !shell ||
                    !actor ||
                    !target ||
                    !project ||
                    prior.length ||
                    actor.deletedAt != null ||
                    actor.archivedAt != null ||
                    target.archivedAt != null ||
                    target.deletedAt != null ||
                    project.deletedAt != null ||
                    shell.creator !== actor.id ||
                    !canManageAgent(project, actor, { ...target, createdByThreadId: actor.id }) ||
                    command.commandId !==
                      "cp-agent-start:" + shell.command_id.slice("cp-agent-create:".length) ||
                    command.message.source?.kind !== "agent" ||
                    command.message.source.threadId !== actor.id ||
                    command.message.source.replyTo !== actor.id
                  )
                    return yield* new AgentCapacityDeferred({
                      detail: "The original first delivery is no longer available.",
                    });
                }
                if (shell && (yield* deliveries.hasHeldDelivery(event.aggregateId)))
                  return yield* new AgentCapacityDeferred({
                    detail: "An earlier agent delivery is pending.",
                  });
              }
              let checked = false;
              if (envelope.managerPhaseApproval) {
                const approval = envelope.managerPhaseApproval;
                const owner =
                  command.type === "thread.turn.start" &&
                  !command.message.source &&
                  (yield* sql`
                  SELECT 1 FROM projection_projects p JOIN projection_threads t ON t.project_id=p.project_id
                  WHERE p.project_id=${approval.projectId} AND p.deleted_at IS NULL
                    AND json_extract(p.assistant_json,'$.coordinatorThreadId')=${command.threadId}
                    AND json_extract(p.assistant_json,'$.archivedAt') IS NULL
                    AND t.thread_id=${approval.managerId} AND t.pinned_at IS NOT NULL
                    AND t.deleted_at IS NULL AND t.archived_at IS NULL`).length > 0;
                if (
                  !owner ||
                  command.type !== "thread.turn.start" ||
                  !(yield* managerPhases(sql).approve({
                    ...approval,
                    coordinatorId: command.threadId,
                    decisionId: command.commandId,
                  }))
                )
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: "Invalid or conflicting manager phase approval.",
                  });
              }
              let phaseClaim: PhaseClaim | undefined;
              if (phaseTurn) {
                if (!envelope.managerPhaseStart)
                  return yield* new AgentCapacityDeferred({
                    detail: "Reserved manager phase request",
                  });
                if (threadBackgroundLiveness.getThreadBackgroundLiveness(command.threadId) !== null)
                  return yield* new AgentCapacityDeferred({
                    detail: "Manager has live background work",
                  });
                const id = command.message.messageId;
                const phases = managerPhases(sql);
                const reason = yield* phases.reason(id);
                if (reason !== null) return yield* new AgentCapacityDeferred({ detail: reason });
                const [grant] = yield* sql<{
                  project_id: string;
                  destination_id: string;
                  decision_id: string;
                }>`SELECT project_id,destination_id,decision_id FROM manager_phases
                  WHERE request_id=${id} AND COALESCE(next_worker_id,manager_id)=${command.threadId} AND action=${command.message.text}
                    AND source_json=${yield* encodePhaseValue(command.message.source ?? null)}`;
                if (
                  !grant ||
                  String(command.commandId) !== String(id) ||
                  command.message.attachments.length ||
                  !admission
                )
                  return yield* new AgentCapacityDeferred({
                    detail: "Unverified phase route or admission",
                  });
                if (admission.environmentId !== grant.destination_id)
                  return yield* new AgentCapacityDeferred({
                    detail: "Approved destination unavailable",
                  });
                const issued = yield* issuePhaseClaim(sql, {
                  requestId: id,
                  projectId: grant.project_id,
                  decisionId: grant.decision_id,
                  destinationId: admission.environmentId,
                  targetId: command.threadId,
                });
                if (!issued?.fresh)
                  return yield* new AgentCapacityDeferred({
                    detail: "Manager phase claim unavailable or already issued",
                  });
                phaseClaim = issued.claim;
              }
              for (const start of starts) {
                if (start.type !== "thread.turn-start-requested") continue;
                const thread = commandReadModelStore.getThread(start.aggregateId);
                const threadProject =
                  thread !== undefined
                    ? commandReadModelStore.getProject(thread.projectId)
                    : undefined;
                if (
                  !admission &&
                  !firstAgentTurn &&
                  !phaseTurn &&
                  threadProject !== undefined &&
                  threadProject.assistant == null
                )
                  continue;
                const [destination] = yield* agentDestination(start.aggregateId);
                // Active steering and clarification answers share the running turn.
                if (
                  !firstAgentTurn &&
                  !phaseTurn &&
                  destination &&
                  (!destination.agent || destination.active)
                )
                  continue;
                if (checked || !destination || destination.project_id !== thread?.projectId)
                  return yield* new AgentCapacityDeferred({
                    detail: "Unverified agent destination",
                  });
                if (firstAgentTurn) {
                  // A deferred create can leave an empty shell visible to Stop.
                  // Receipt replay above still acknowledges an already accepted turn.
                  const stopped = yield* sql`
                  SELECT 1 FROM orchestration_events
                  WHERE aggregate_kind = 'thread' AND stream_id = ${start.aggregateId}
                    AND event_type IN ('thread.session-stop-requested', 'thread.turn-interrupt-requested')
                    AND sequence > (
                      SELECT MAX(sequence) FROM orchestration_events
                      WHERE aggregate_kind = 'thread' AND stream_id = ${start.aggregateId}
                        AND event_type = 'thread.created'
                    )
                  LIMIT 1
                `;
                  if (stopped.length)
                    return yield* new OrchestrationCommandInvariantError({
                      commandType: command.type,
                      detail: "The agent was stopped before its first turn.",
                    });
                }
                // The launch check ran before the transaction; only use its decision here.
                const refusal =
                  admission && thread
                    ? launchDecisions.has(thread.id)
                      ? (launchDecisions.get(thread.id) ?? null)
                      : yield* Effect.logWarning(
                          "agent launch check did not run before the transaction, launching anyway",
                          { threadId: thread.id },
                        ).pipe(Effect.as(null))
                    : null;
                if (refusal) return yield* new AgentCapacityDeferred({ detail: refusal });
                checked = true;
              }
              const verifiedAssignment =
                statusGuard === true
                  ? undefined
                  : yield* statusGuard.pipe(Effect.orElseSucceed(() => false as const));
              if (verifiedAssignment === false) return yield* staleStatus(true);
              if (verifiedPlacements && statusCommand) {
                const linked = verifiedPlacements.filter(
                  (row) => row.statusOwnerId && row.creatorPlacement,
                );
                if (linked.length) {
                  const changed = new OrchestrationCommandInvariantError({
                    commandType: statusCommand.type,
                    detail: "The Status caller or linked placement changed before dispatch.",
                  });
                  if (!statusCommand.actorThreadId) return yield* changed;
                  const actor = commandReadModelStore.getThread(statusCommand.actorThreadId);
                  if (statusCommand.remoteActor) {
                    const collision = yield* sql`SELECT 1 FROM projection_threads
                      WHERE thread_id = ${statusCommand.actorThreadId}`;
                    if (collision.length) return yield* changed;
                  } else {
                    const assistant =
                      actor !== undefined
                        ? commandReadModelStore.getProject(actor.projectId)?.assistant
                        : undefined;
                    if (!actor || !assistant) return yield* changed;
                    const current = yield* sql`
                      SELECT 1 FROM projection_threads t
                      JOIN projection_projects p ON p.project_id = t.project_id
                      WHERE t.thread_id = ${actor.id} AND t.created_at = ${actor.createdAt}
                        AND t.project_id = ${actor.projectId} AND t.pinned_at IS ${actor.pinnedAt ?? null}
                        AND t.deleted_at IS NULL AND t.settled_at IS NULL AND t.archived_at IS NULL
                        AND p.deleted_at IS NULL AND json_extract(p.assistant_json, '$.archivedAt') IS NULL
                        AND json_extract(p.assistant_json, '$.retiredAt') IS NULL
                        AND json_extract(p.assistant_json, '$.scope') IS ${assistant.scope ?? null}
                        AND json_extract(p.assistant_json, '$.coordinatorThreadId') = ${assistant.coordinatorThreadId}`;
                    if (current.length !== 1) return yield* changed;
                  }
                  const records = yield* statusPlacements.pipe(Effect.mapError(() => changed));
                  for (const child of linked) {
                    const manager = verifiedPlacements.find(
                      (r) => r.threadId === child.creatorThreadId,
                    );
                    if (!manager || !(yield* currentManagerCreator(sql, records, child, manager)))
                      return yield* changed;
                  }
                }
              }
              const committedEvents: OrchestrationEvent[] = [];
              const attachmentCleanups: Effect.Effect<void>[] = [];
              const stagedReadModel = commandReadModelStore.beginStage();

              for (const nextEvent of eventBases) {
                // A write verified against the manager's result carries its
                // assignment forward; otherwise only the first explicit link records one.
                const assignment =
                  statusCommand && verifiedAssignment && nextEvent.type === "project.status-updated"
                    ? carriedStatusAssignment(verifiedAssignment, nextEvent.payload.status)
                    : statusCommand &&
                        statusGuard === true &&
                        verifiedPlacements?.some((r) => r.manager) &&
                        nextEvent.type === "project.status-updated"
                      ? yield* statusAssignmentAtWrite(
                          sql,
                          commandReadModelStore.getReadModel(),
                          statusCommand,
                          nextEvent.payload.status,
                          yield* statusPlacements.pipe(Effect.mapError(() => staleStatus())),
                        ).pipe(Effect.mapError(() => staleStatus()))
                      : undefined;
                const savedEvent = yield* eventStore.append(
                  assignment
                    ? {
                        ...nextEvent,
                        metadata: { ...nextEvent.metadata, statusAssignment: assignment },
                      }
                    : nextEvent,
                );
                appendedEventIds.add(savedEvent.eventId);
                yield* commandReadModelStore.stageEvent(stagedReadModel, savedEvent);
                const cleanup = yield* projectionPipeline.projectEventDeferred(savedEvent);
                attachmentCleanups.push(cleanup);
                yield* recordWaitingStart(sql, savedEvent, envelope);
                yield* followOpenSends(sql, savedEvent.sequence);
                yield* endResume(sql, savedEvent);
                yield* recordPhaseEvent(
                  sql,
                  savedEvent,
                  phaseClaim,
                  envelope.metadata?.phaseDelivery,
                );
                committedEvents.push(savedEvent);
              }

              const lastSavedEvent = committedEvents.at(-1) ?? null;
              if (lastSavedEvent === null) {
                return yield* new OrchestrationCommandInvariantError({
                  commandType: envelope.command.type,
                  detail: "Command produced no events.",
                });
              }

              yield* commandReceiptRepository.upsert({
                commandId: envelope.command.commandId,
                aggregateKind: lastSavedEvent.aggregateKind,
                aggregateId: lastSavedEvent.aggregateId,
                acceptedAt: lastSavedEvent.occurredAt,
                resultSequence: lastSavedEvent.sequence,
                status: "accepted",
                error: null,
              });

              // A displayed "stopped" label is not proof. Bind the reactor's
              // empty notice to the exact provider interruption in this commit.
              // Missing or conflicting evidence still delivers the notice normally.
              const notice = envelope.emptyStoppedNotice;
              if (
                notice &&
                command.type === "thread.message.user.append" &&
                command.commandId === agentPushId(notice.worker, notice.request) &&
                String(command.message.messageId) === String(command.commandId) &&
                command.message.source?.kind === "agent" &&
                command.message.source.threadId === notice.worker
              ) {
                yield* sql`INSERT INTO orchestration_command_receipts
                  (command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status)
                  SELECT ${stoppedNoticePrefix + command.commandId} || ':' || t.turn_id,'thread',t.thread_id,
                    ${lastSavedEvent.occurredAt},${lastSavedEvent.sequence},'accepted'
                  FROM projection_turns t JOIN projection_thread_messages original
                    ON original.thread_id=t.thread_id AND original.message_id=t.pending_message_id
                  WHERE t.thread_id=${notice.worker} AND t.pending_message_id=${notice.request}
                    AND json_extract(original.source_json,'$.replyTo')=${command.threadId}
                    AND t.turn_id IS NOT NULL AND t.state='interrupted' AND t.assistant_message_id IS NULL
                    AND t.row_id=(SELECT max(row_id) FROM projection_turns WHERE thread_id=t.thread_id)
                    AND EXISTS (SELECT 1 FROM orchestration_events terminal
                      JOIN orchestration_command_receipts accepted ON accepted.command_id=terminal.command_id
                        AND accepted.status='accepted' AND accepted.aggregate_id=t.thread_id
                      WHERE terminal.aggregate_kind='thread' AND terminal.stream_id=t.thread_id
                        AND terminal.event_type='thread.session-set'
                        AND terminal.command_id GLOB 'provider:*:thread-session-set:*'
                        AND json_extract(terminal.payload_json,'$.session.status')='interrupted'
                        AND json_extract(terminal.payload_json,'$.session.activeTurnId') IS NULL
                        AND json_extract(terminal.payload_json,'$.session.updatedAt')=t.completed_at
                        AND (SELECT json_extract(a.payload_json,'$.session.activeTurnId')
                          FROM orchestration_events a WHERE a.stream_id=t.thread_id AND a.aggregate_kind='thread'
                            AND a.event_type='thread.session-set' AND a.sequence<terminal.sequence
                          ORDER BY a.sequence DESC LIMIT 1)=t.turn_id)
                  ON CONFLICT(command_id) DO NOTHING`;
              }

              // A shared result_sequence identifies the complete batch, including
              // on retry. INSERT (never upsert) makes a competing claim roll back
              // the entire start, without overwriting a Stop or prior delivery.
              if (envelope.additionalAgentResults.length) {
                yield* sql`
                  INSERT INTO orchestration_command_receipts
                    (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
                  SELECT ${AGENT_DELIVERY_START_PREFIX} || value, 'thread', ${lastSavedEvent.aggregateId},
                         ${lastSavedEvent.occurredAt}, ${lastSavedEvent.sequence}, 'accepted'
                  FROM json_each(${yield* encodeResultIds(envelope.additionalAgentResults).pipe(Effect.orDie)})
                `;
              }

              if (envelope.handedOver) {
                yield* sql`INSERT INTO orchestration_command_receipts
                  (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
                  VALUES (${envelope.handedOver.claim},'thread',${envelope.handedOver.from},
                    ${lastSavedEvent.occurredAt},${lastSavedEvent.sequence},'accepted')`;
              }

              // Share the peer answer's durable key. A refused start or a
              // competing claim rolls back the answer and its receipt together.
              if (answer) {
                yield* sql`INSERT INTO orchestration_command_receipts
                  (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
                  VALUES (${answerClaim(answer.target, answer.question)},'thread',${answer.sender},
                    ${lastSavedEvent.occurredAt},${lastSavedEvent.sequence},'accepted')`;
              }
              return {
                committedEvents,
                attachmentCleanups,
                lastSequence: lastSavedEvent.sequence,
                stagedReadModel,
              } as const;
            }),
          )
          .pipe(
            Effect.catchTag("SqlError", (sqlError) =>
              Effect.fail(
                toPersistenceSqlError("OrchestrationEngine.processEnvelope:transaction")(sqlError),
              ),
            ),
          );

        if (committedCommand.stagedReadModel !== null) {
          commandReadModelStore.commitStage(committedCommand.stagedReadModel);
        }
        for (const cleanup of committedCommand.attachmentCleanups) {
          yield* cleanup;
        }
        for (const [index, event] of committedCommand.committedEvents.entries()) {
          published(event);
          yield* PubSub.publish(eventPubSub, event);
          if (index === 0) {
            yield* Metric.update(
              Metric.withAttributes(
                orchestrationCommandAckDuration,
                metricAttributes({
                  ...baseMetricAttributes,
                  ackEventType: event.type,
                }),
              ),
              Duration.millis(Math.max(0, (yield* Clock.currentTimeMillis) - envelope.startedAtMs)),
            );
          }
        }
        return { sequence: committedCommand.lastSequence };
      }).pipe(Effect.withSpan(`orchestration.command.${envelope.command.type}`)),
    ).pipe(
      Effect.flatMap((exit) =>
        Effect.gen(function* () {
          const outcome = Exit.isSuccess(exit)
            ? "success"
            : Cause.hasInterruptsOnly(exit.cause)
              ? "interrupt"
              : "failure";
          yield* Metric.update(
            Metric.withAttributes(
              orchestrationCommandDuration,
              metricAttributes(baseMetricAttributes),
            ),
            Duration.millis(Math.max(0, (yield* Clock.currentTimeMillis) - processingStartedAtMs)),
          );
          yield* Metric.update(
            Metric.withAttributes(
              orchestrationCommandsTotal,
              metricAttributes({
                ...baseMetricAttributes,
                outcome,
              }),
            ),
            1,
          );

          if (Exit.isSuccess(exit)) {
            yield* Deferred.succeed(envelope.result, exit.value);
            return;
          }

          const error = Cause.squash(exit.cause) as OrchestrationDispatchError;
          if (
            !isOrchestrationCommandPreviouslyRejectedError(error) &&
            !isOrchestrationCommandIdConflictError(error)
          ) {
            yield* reconcileReadModelAfterDispatchFailure.pipe(
              Effect.catch(() =>
                Effect.logWarning(
                  "failed to reconcile orchestration read model after dispatch failure",
                ).pipe(
                  Effect.annotateLogs({
                    commandId: envelope.command.commandId,
                    snapshotSequence: commandReadModelStore.getReadModel().snapshotSequence,
                  }),
                ),
              ),
            );

            // A refused cancellation must not consume the queued delivery's start ID.
            const refusedDrop =
              envelope.command.type === "thread.activity.append" &&
              envelope.command.agentLifecycle &&
              envelope.command.activity.kind === "agent-send.dropped";
            const receiptProbe =
              envelope.command.type === "thread.archive" && envelope.command.archiveReceiptOnly;
            if (
              isOrchestrationCommandRejection(error) &&
              !envelope.interruptedRecovery &&
              !refusedDrop &&
              !receiptProbe &&
              !staleResultBatch &&
              !managerReplay
            ) {
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const projectId =
                      "projectId" in envelope.command
                        ? envelope.command.projectId
                        : aggregateRef.aggregateKind === "thread"
                          ? commandReadModelStore.getThread(aggregateRef.aggregateId)?.projectId
                          : undefined;
                    // A paused Project must not accumulate permanent refusal receipts
                    // for deliveries that should retry on its active owner.
                    if (projectId && (yield* projectMoveFenceOwner(sql, projectId)) !== null)
                      return;
                    yield* commandReceiptRepository.upsert({
                      commandId: envelope.command.commandId,
                      aggregateKind: aggregateRef.aggregateKind,
                      aggregateId: aggregateRef.aggregateId,
                      acceptedAt: yield* nowIso,
                      resultSequence: commandReadModelStore.getReadModel().snapshotSequence,
                      status: "rejected",
                      error: error.message,
                    });
                  }),
                )
                .pipe(Effect.catch(() => Effect.void));
            }
          }

          yield* Deferred.fail(envelope.result, error);
        }),
      ),
    );
  };

  yield* projectionPipeline.bootstrap;
  commandReadModelStore.reset(yield* projectionSnapshotQuery.getCommandReadModel());

  const worker = Effect.forever(
    Queue.take(commandQueue).pipe(
      Effect.flatMap((envelope) =>
        processEnvelope(envelope).pipe(Effect.ensuring(Effect.sync(() => envelope.release?.()))),
      ),
    ),
  );
  yield* Effect.forkScoped(worker);
  yield* Effect.logDebug("orchestration engine started").pipe(
    Effect.annotateLogs({ sequence: commandReadModelStore.getReadModel().snapshotSequence }),
  );

  const readEvents: OrchestrationEngineShape["readEvents"] = (fromSequenceExclusive, limit) =>
    eventStore.readFromSequence(fromSequenceExclusive, limit);

  const readThreadEvents: OrchestrationEngineShape["readThreadEvents"] = ({ threadId, ...range }) =>
    eventStore.readAggregateRange({ ...range, aggregateKind: "thread", aggregateId: threadId });

  const getThreadReplayStats: OrchestrationEngineShape["getThreadReplayStats"] = ({
    threadId,
    ...range
  }) =>
    eventStore.getAggregateReplayStats({
      ...range,
      aggregateKind: "thread",
      aggregateId: threadId,
    });

  const dispatch: OrchestrationEngineShape["dispatch"] = (command, options) =>
    Effect.gen(function* () {
      const result = yield* Deferred.make<{ sequence: number }, OrchestrationDispatchError>();
      // Peer I/O must finish before joining the serialized command queue.
      const authority = Option.getOrUndefined(yield* Effect.serviceOption(PlacedManagerAuthority));
      const manager = authority
        ? yield* authority.validate.pipe(
            Effect.mapError(
              () =>
                new OrchestrationCommandInvariantError({
                  commandType: command.type,
                  detail: "The linked manager is no longer available.",
                }),
            ),
          )
        : undefined;
      const movePermit = yield* ProjectMovePermitRef;
      const startedAtMs = yield* Clock.currentTimeMillis;
      // The worker owns the reservation even if a disconnected caller stops awaiting its receipt.
      const gate = serviceDrain();
      const release = gate?.enter();
      if (gate && !release)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: drainingMessage,
        });
      if (
        !Queue.offerUnsafe(commandQueue, {
          release,
          command,
          localAgentSender: options?.localAgentSender,
          clarificationText: options?.clarificationText,
          emptyStoppedNotice: options?.emptyStoppedNotice,
          interruptedRecovery: options?.interruptedRecovery,
          managedAnswer: options?.managedAnswer,
          managerPhaseApproval: options?.managerPhaseApproval,
          managerPhaseStart: options?.managerPhaseStart === true,
          metadata: options?.metadata,
          manager,
          statusPeer: options?.statusPeer,
          remoteManager: options?.remoteManager,
          agentExecutionRole: options?.agentExecutionRole,
          agentEstimate: options?.agentEstimate,
          linkedStartHomeId: options?.linkedStartHomeId,
          launchMeasured: options?.launchMeasured === true,
          origin: options?.origin,
          additionalAgentResults: options?.additionalAgentResults ?? [],
          handedOver: options?.handedOver,
          canceledPushSequence: options?.canceledPushSequence,
          onlyIf: options?.onlyIf,
          resendsWaitingStart: options?.resendsWaitingStart === true,
          unansweredStart: options?.unansweredStart === true,
          restartPreparation: options?.restartPreparation,
          movePermit,
          result,
          startedAtMs,
        })
      ) {
        release?.();
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The command queue is closed.",
        });
      }
      return yield* Deferred.await(result);
    });

  return {
    readEvents,
    readThreadEvents,
    getThreadReplayStats,
    dispatch,
    subscribeDomainEvents: PubSub.subscribe(eventPubSub).pipe(Effect.map(Stream.fromSubscription)),
    // Each access creates a fresh PubSub subscription so that multiple
    // consumers (wsServer, ProviderRuntimeIngestion, CheckpointReactor, etc.)
    // each independently receive all domain events.
    get streamDomainEvents(): OrchestrationEngineShape["streamDomainEvents"] {
      return Stream.fromPubSub(eventPubSub);
    },
    // The command read model's snapshotSequence tracks the latest committed
    // event sequence (updated on the worker fiber). A plain property read is a
    // consistent, committed value; committing `commandReadModelStore` is
    // atomic on the single-threaded event loop.
    latestSequence: Effect.sync(() => commandReadModelStore.getReadModel().snapshotSequence),
  } satisfies OrchestrationEngineShape;
});

export const OrchestrationEngineLive = Layer.effect(
  OrchestrationEngineService,
  makeOrchestrationEngine,
);
