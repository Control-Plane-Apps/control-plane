import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type {
  TurnoverAttempt,
  TurnoverCompletion,
  TurnoverStart,
} from "../agentMachines/turnoverEvidence.ts";
import { AgentAdmission } from "../agentMachines/admission.ts";
import { isCapacityShortage } from "../agentMachines/admissionRefill.ts";
import { TurnoverReader } from "../agentMachines/turnoverReport.ts";
import {
  readPhaseObservation,
  type CapacityObservation,
  type PhaseCapacitySource,
} from "./managerPhaseCapacity.ts";
import { agentPushId } from "./agentProtocol.ts";

interface Phase extends Omit<TurnoverAttempt, "attempt"> {
  attempt: number | null;
  expected: number;
  triggered: number;
  attemptSequence: number | null;
  triggerSequence: number | null;
  claimId: string | null;
  adoptedTurn: string | null;
  requestId: string;
  worker: string;
  triggerWorker: string | null;
  triggerRequest: string | null;
  completedAt: string | null;
  completionId: string | null;
  messageId: string | null;
  completionDelivery: string | null;
  startId: string | null;
  startDelivery: string | null;
  startedAt: string | null;
  adoptedSequence: number | null;
  accepted: number;
  hold: string | null;
  stopped: string | null;
  blocker: string | null;
  requestOccupied: number;
  matches: number;
}

function attempt(p: Phase): TurnoverAttempt | undefined {
  if (
    p.attempt === null ||
    !Number.isSafeInteger(p.attempt) ||
    p.attempt <= 0 ||
    !p.claimId ||
    p.accepted !== 1
  )
    return;
  const { projectId, owner, assignmentId, phaseId, attempt, decisionId, destinationId } = p;
  return { projectId, owner, assignmentId, phaseId, attempt, decisionId, destinationId };
}

function wait(p: Phase): TurnoverCompletion["wait"] {
  if (p.accepted || p.adoptedSequence !== null || p.startedAt !== null || p.requestOccupied) return;
  if (
    p.stopped !== null ||
    p.blocker === "Stopped after approval" ||
    p.blocker === "Worker stopped"
  )
    return "stopped";
  if (p.hold !== null) return "hold";
  if (p.blocker === "Waiting for verified worker results") return "dependency";
  if (
    p.blocker === "No free worker capacity" ||
    p.blocker === "capacity controller: hold" ||
    p.blocker === "capacity controller: unsafe" ||
    p.blocker === "capacity controller: drain"
  )
    return "capacity";
}

function canonicalTime(value: string, asOf: number) {
  const time = DateTime.make(value);
  return (
    Option.isSome(time) &&
    DateTime.toEpochMillis(time.value) <= asOf &&
    DateTime.formatIso(time.value) === value
  );
}

function delivery(value: string | null): value is TurnoverCompletion["delivery"] {
  return value === "original" || value === "delayed" || value === "stale" || value === "replay";
}

// Count the scoped journal before joining current owners. A failed join must
// invalidate a mixed sample instead of silently dropping one handoff.
export function makeManagerPhaseTurnover(
  sql: SqlClient.SqlClient,
  capacitySource?: (completionId: string, requestId: string) => PhaseCapacitySource | undefined,
  readCapacity?: (typeof AgentAdmission.Service)["phaseCapacitySource"],
) {
  const reader = {
    read: ({ destinationId, projects, asOf }) =>
      Effect.gen(function* () {
        if (
          !projects.length ||
          !destinationId.trim() ||
          !Number.isSafeInteger(asOf) ||
          projects.some((p) => !p.projectId.trim() || !p.peerProjectId.trim())
        )
          return;
        const [available] =
          yield* sql`SELECT 1 FROM pragma_table_info('manager_phases') WHERE name='attempt'`;
        if (!available) return;
        const phases = yield* sql<Phase>`
        WITH scoped AS (
          SELECT *, (trigger_worker_id IS NOT NULL OR trigger_request_id IS NOT NULL
            OR trigger_turn_id IS NOT NULL OR trigger_completed_at IS NOT NULL
            OR trigger_sequence IS NOT NULL OR trigger_delivery IS NOT NULL) AS triggered
          FROM manager_phases WHERE destination_id=${destinationId}
            AND project_id IN ${sql.in(projects.map((p) => p.projectId))}
        ), relevant AS (
          SELECT * FROM scoped WHERE triggered OR request_id IN (SELECT trigger_request_id FROM scoped WHERE triggered)
        )
        SELECT (SELECT count(*) FROM relevant) AS expected, q.triggered, q.attempt_sequence AS attemptSequence,
          q.trigger_sequence AS triggerSequence, claim.event_id AS claimId, q.adopted_turn_id AS adoptedTurn,
          q.project_id AS projectId, q.manager_id AS owner, q.assignment_id AS assignmentId,
          q.phase_id AS phaseId, q.attempt, q.decision_id AS decisionId, q.destination_id AS destinationId,
          q.request_id AS requestId, q.next_worker_id AS worker, q.trigger_worker_id AS triggerWorker,
          q.trigger_request_id AS triggerRequest, q.trigger_completed_at AS completedAt,
          result.event_id AS completionId, result.command_id AS messageId,
          q.trigger_delivery AS completionDelivery,
          start.event_id AS startId, q.adopted_delivery AS startDelivery,
          q.adopted_at AS startedAt, q.adopted_sequence AS adoptedSequence,
          q.accepted, q.hold, q.stopped, q.blocker,
          (EXISTS (SELECT 1 FROM orchestration_command_receipts WHERE command_id=q.request_id)
            OR EXISTS (SELECT 1 FROM orchestration_events WHERE command_id=q.request_id)
            OR EXISTS (SELECT 1 FROM projection_thread_messages WHERE message_id=q.request_id)
            OR EXISTS (SELECT 1 FROM projection_turns WHERE pending_message_id=q.request_id)) AS requestOccupied,
          (SELECT count(*) FROM projection_turns v WHERE v.thread_id=q.next_worker_id
            AND v.pending_message_id=q.request_id AND v.turn_id IS NOT NULL) AS matches
        FROM relevant q
        JOIN projection_projects p ON p.project_id=q.project_id AND p.deleted_at IS NULL
          AND json_extract(p.assistant_json,'$.coordinatorThreadId')=q.coordinator_id
          AND json_extract(p.assistant_json,'$.archivedAt') IS NULL
          AND json_extract(p.assistant_json,'$.scope') IS NOT 'global'
        LEFT JOIN orchestration_events claim ON claim.sequence=q.attempt_sequence
          AND claim.sequence>q.approved_sequence AND claim.aggregate_kind='thread'
          AND claim.stream_id=q.next_worker_id AND claim.event_type='thread.turn-start-requested'
          AND claim.command_id=q.request_id AND json_extract(claim.payload_json,'$.messageId')=q.request_id
          AND json_extract(claim.payload_json,'$.threadId')=q.next_worker_id
          AND json_extract(claim.metadata_json,'$.historyImport') IS NULL
          AND EXISTS (SELECT 1 FROM orchestration_command_receipts c WHERE c.command_id=q.request_id
            AND c.aggregate_kind='thread' AND c.aggregate_id=q.next_worker_id
            AND c.status='accepted' AND c.result_sequence=claim.sequence)
        LEFT JOIN orchestration_events result ON result.sequence=q.trigger_sequence
          AND result.aggregate_kind='thread' AND result.stream_id=q.manager_id
          AND json_extract(result.payload_json,'$.source.kind')='agent'
          AND result.event_type='thread.message-sent' AND result.sequence>q.approved_sequence
          AND json_extract(result.payload_json,'$.messageId')=result.command_id
          AND json_extract(result.payload_json,'$.source.threadId')=q.trigger_worker_id
          AND json_extract(result.metadata_json,'$.historyImport') IS NULL
          AND json_extract(result.metadata_json,'$.delivery')=q.trigger_delivery
          AND json_extract(result.payload_json,'$.threadId')=q.manager_id
          AND json_extract(result.payload_json,'$.source.replyTo') IS NULL
          AND json_extract(result.payload_json,'$.source.clarificationOf') IS NULL
          AND json_extract(result.payload_json,'$.source.linkedResult') IS NULL
          AND json_extract(result.payload_json,'$.source.placementHome') IS NULL
          AND json_extract(result.payload_json,'$.source.answerTurnId') IS NULL
          AND json_extract(result.payload_json,'$.source.replyPath[#-2]')=q.manager_id
          AND json_extract(result.payload_json,'$.source.replyPath[#-1]')=q.trigger_worker_id
          AND EXISTS (SELECT 1 FROM projection_turns v WHERE v.thread_id=q.trigger_worker_id
            AND v.pending_message_id=q.trigger_request_id AND v.turn_id=q.trigger_turn_id
            AND v.state='completed' AND v.completed_at=q.trigger_completed_at)
        LEFT JOIN orchestration_events start ON start.sequence=q.adopted_sequence
          AND start.sequence>q.attempt_sequence AND start.aggregate_kind='thread'
          AND json_extract(start.metadata_json,'$.delivery')=q.adopted_delivery
          AND json_extract(start.payload_json,'$.threadId')=q.next_worker_id
          AND start.stream_id=q.next_worker_id AND start.event_type='thread.session-set'
          AND json_extract(start.payload_json,'$.session.status')='running'
          AND json_extract(start.payload_json,'$.session.activeTurnId')=q.adopted_turn_id
          AND json_extract(start.payload_json,'$.session.updatedAt')=q.adopted_at
          AND json_extract(start.metadata_json,'$.historyImport') IS NULL
          AND EXISTS (SELECT 1 FROM projection_turns v WHERE v.thread_id=q.next_worker_id
            AND v.pending_message_id=q.request_id AND v.turn_id=q.adopted_turn_id)
        WHERE q.next_worker_id IS NOT NULL AND q.manager_id<>q.coordinator_id
          AND NOT EXISTS (SELECT 1 FROM project_move_fences f WHERE f.project_id=q.project_id)
          AND (NOT q.triggered OR json_array_length(q.results_json)=0 OR EXISTS (
            SELECT 1 FROM json_each(q.results_json) r
            WHERE json_extract(r.value,'$.workerId')=q.trigger_worker_id
              AND json_extract(r.value,'$.requestId')=q.trigger_request_id
              AND json_extract(r.value,'$.push')=result.command_id))
          AND NOT EXISTS (SELECT 1 FROM orchestration_events e WHERE e.aggregate_kind='thread'
            AND e.stream_id=q.coordinator_id AND e.sequence>q.approved_sequence
            AND (e.event_type='thread.created' OR (e.event_type='thread.history-restored'
              AND json_extract(e.payload_json,'$.event.type')='thread.created')))
          AND json_extract(q.source_json,'$.kind')='agent'
          AND json_extract(q.source_json,'$.linkedResult') IS NULL
          AND json_extract(q.source_json,'$.placementHome') IS NULL
          AND json_extract(q.source_json,'$.clarificationOf') IS NULL
          AND json_extract(q.source_json,'$.threadId')=q.manager_id
          AND json_extract(q.source_json,'$.replyTo')=q.manager_id
          AND json_extract(q.source_json,'$.replyPath[#-1]')=q.manager_id
          AND (SELECT count(*) FROM projection_threads t
            WHERE t.project_id=q.project_id AND t.deleted_at IS NULL AND t.archived_at IS NULL
              AND t.thread_id IN (q.coordinator_id,q.manager_id,q.next_worker_id)
              AND (t.thread_id=q.coordinator_id OR (
                (t.pinned_at IS NOT NULL)=(t.thread_id=q.manager_id) AND
                (SELECT CASE WHEN e.sequence<=q.approved_sequence THEN
                  CASE WHEN e.event_type='thread.created' THEN json_extract(e.payload_json,'$.createdByThreadId')
                    ELSE json_extract(e.payload_json,'$.event.payload.createdByThreadId') END END
                 FROM orchestration_events e WHERE e.aggregate_kind='thread' AND e.stream_id=t.thread_id
                  AND (e.event_type='thread.created' OR (e.event_type='thread.history-restored'
                    AND json_extract(e.payload_json,'$.event.type')='thread.created'))
                 ORDER BY e.sequence DESC LIMIT 1)=
                  CASE WHEN t.thread_id=q.manager_id THEN q.coordinator_id ELSE q.manager_id END
              )))=3
      `;
        const byRequest = new Map(phases.map((p) => [p.requestId, p]));
        if (phases.length !== phases[0]?.expected || byRequest.size !== phases.length) return;
        const peers = new Map(projects.map((p) => [p.projectId, p.peerProjectId]));
        if (peers.size !== projects.length || new Set(peers.values()).size !== projects.length)
          return;
        const owners = [];
        const completions: TurnoverCompletion[] = [];
        const capacityObservations: CapacityObservation[] = [];
        const starts: TurnoverStart[] = [];
        const rows = [];
        for (const p of phases) {
          if (
            ![p.owner, p.assignmentId, p.phaseId, p.decisionId, p.worker, p.requestId].every((id) =>
              id?.trim(),
            )
          )
            return;
          const next = attempt(p);
          if (next) rows.push({ ...next, receipts: [] });
          else if (p.accepted !== 0 || p.attempt !== null || p.attemptSequence !== null) return;
          if (!p.triggered) continue;
          if (
            !p.completedAt ||
            !canonicalTime(p.completedAt, asOf) ||
            !p.triggerRequest ||
            !p.triggerWorker ||
            !p.triggerSequence ||
            !p.completionId?.trim() ||
            !delivery(p.completionDelivery) ||
            p.messageId !== agentPushId(p.triggerWorker, p.triggerRequest)
          )
            return;
          const source = byRequest.get(p.triggerRequest);
          const peerProjectId = peers.get(p.projectId);
          if (
            !source ||
            source === p ||
            !peerProjectId ||
            source.projectId !== p.projectId ||
            source.owner !== p.owner ||
            source.worker !== p.triggerWorker ||
            source.matches !== 1 ||
            !source.attemptSequence ||
            source.attemptSequence >= p.triggerSequence ||
            (p.attemptSequence !== null && p.attemptSequence <= p.triggerSequence)
          )
            return;
          const previous = attempt(source);
          if (!previous) return;
          owners.push({ projectId: p.projectId, peerProjectId, owner: p.owner });
          const reason = wait(p);
          const pending = {
            projectId: p.projectId,
            peerProjectId,
            owner: p.owner,
            assignmentId: p.assignmentId,
            phaseId: p.phaseId,
            destinationId,
            decisionId: p.decisionId,
            requestId: p.requestId,
            workerId: p.worker,
          };
          const eligible =
            p.completionDelivery === "original" &&
            (reason === "capacity" ||
              (!p.accepted &&
                !p.requestOccupied &&
                !reason &&
                p.adoptedSequence === null &&
                p.startedAt === null &&
                isCapacityShortage(p.blocker)));
          const evidence = eligible
            ? readCapacity
              ? yield* readCapacity(pending)
              : capacitySource?.(p.completionId, p.requestId)
            : undefined;
          const observation =
            evidence && (yield* readPhaseObservation(sql, pending, evidence, asOf));
          if (
            observation &&
            observation.reason === p.blocker &&
            observation.observedAt >= DateTime.toEpochMillis(DateTime.makeUnsafe(p.completedAt))
          ) {
            capacityObservations.push(observation.receipt);
          }
          completions.push({
            ...previous,
            eventId: p.completionId,
            completedAt: p.completedAt,
            delivery: p.completionDelivery,
            ...(reason ? { wait: reason } : next ? { next } : {}),
          });
          if (
            p.adoptedSequence === null &&
            p.startedAt === null &&
            p.adoptedTurn === null &&
            p.startDelivery === null
          )
            continue;
          if (
            !next ||
            p.hold !== null ||
            p.stopped !== null ||
            p.matches !== 1 ||
            !p.startId?.trim() ||
            !p.startedAt ||
            !canonicalTime(p.startedAt, asOf) ||
            !delivery(p.startDelivery)
          )
            return;
          starts.push({
            ...next,
            kind: "native-start",
            eventId: p.startId,
            completionId: p.completionId,
            startedAt: p.startedAt,
            delivery: p.startDelivery,
          });
        }
        if (!completions.length) return;
        return {
          destinationId,
          sampledAt: asOf,
          ...(capacityObservations.length ? { capacityObservations } : {}),
          owners,
          rows,
          completions,
          starts,
        };
      }).pipe(Effect.orElseSucceed(() => undefined)),
  } satisfies typeof TurnoverReader.Service;
  return reader;
}

export const ManagerPhaseTurnoverLive = Layer.effect(
  TurnoverReader,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const admission = yield* AgentAdmission;
    return makeManagerPhaseTurnover(sql, undefined, admission.phaseCapacitySource);
  }),
);
