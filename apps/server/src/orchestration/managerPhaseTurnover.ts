import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type {
  TurnoverAttempt,
  TurnoverCompletion,
  TurnoverStart,
} from "../agentMachines/turnoverEvidence.ts";
import { TurnoverReader } from "../agentMachines/turnoverReport.ts";
import { agentPushId } from "./agentProtocol.ts";

interface Phase extends TurnoverAttempt {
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
  matches: number;
}

function attempt(p: Phase): TurnoverAttempt {
  const { projectId, owner, assignmentId, phaseId, attempt, decisionId, destinationId } = p;
  return { projectId, owner, assignmentId, phaseId, attempt, decisionId, destinationId };
}

function wait(p: Phase): TurnoverCompletion["wait"] {
  if (p.accepted || p.adoptedSequence !== null || p.startedAt !== null || p.matches) return;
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

// Migration 067 has no attempt counter. Until the journal supplies one, fail
// closed instead of assigning the same synthetic attempt to every request.
export function makeManagerPhaseTurnover(sql: SqlClient.SqlClient): typeof TurnoverReader.Service {
  return {
    read: ({ destinationId, projects, asOf }) =>
      Effect.gen(function* () {
        if (!projects.length) return;
        const [available] =
          yield* sql`SELECT 1 FROM pragma_table_info('manager_phases') WHERE name='attempt'`;
        if (!available) return;
        const phases = yield* sql<Phase>`
        SELECT q.project_id AS projectId, q.manager_id AS owner, q.assignment_id AS assignmentId,
          q.phase_id AS phaseId, q.attempt, q.decision_id AS decisionId, q.destination_id AS destinationId,
          q.request_id AS requestId, q.next_worker_id AS worker, q.trigger_worker_id AS triggerWorker,
          q.trigger_request_id AS triggerRequest, q.trigger_completed_at AS completedAt,
          result.event_id AS completionId, result.command_id AS messageId,
          json_extract(result.metadata_json,'$.delivery') AS completionDelivery,
          start.event_id AS startId, json_extract(start.metadata_json,'$.delivery') AS startDelivery,
          q.adopted_at AS startedAt, q.adopted_sequence AS adoptedSequence,
          q.accepted, q.hold, q.stopped, q.blocker,
          (SELECT count(*) FROM projection_turns v WHERE v.thread_id=q.next_worker_id
            AND v.pending_message_id=q.request_id AND v.turn_id IS NOT NULL) AS matches
        FROM manager_phases q
        JOIN projection_projects p ON p.project_id=q.project_id AND p.deleted_at IS NULL
          AND json_extract(p.assistant_json,'$.coordinatorThreadId')=q.coordinator_id
          AND json_extract(p.assistant_json,'$.archivedAt') IS NULL
          AND json_extract(p.assistant_json,'$.scope') IS NOT 'global'
        LEFT JOIN orchestration_events result ON result.sequence=q.trigger_sequence
          AND result.aggregate_kind='thread' AND result.stream_id=q.manager_id
          AND json_extract(result.payload_json,'$.source.kind')='agent'
          AND result.event_type='thread.message-sent' AND result.sequence>q.approved_sequence
          AND json_extract(result.payload_json,'$.messageId')=result.command_id
          AND json_extract(result.payload_json,'$.source.threadId')=q.trigger_worker_id
          AND json_extract(result.metadata_json,'$.historyImport') IS NULL
          AND EXISTS (SELECT 1 FROM projection_turns v WHERE v.thread_id=q.trigger_worker_id
            AND v.pending_message_id=q.trigger_request_id AND v.turn_id=q.trigger_turn_id
            AND v.state='completed' AND v.completed_at=q.trigger_completed_at)
        LEFT JOIN orchestration_events start ON start.sequence=q.adopted_sequence
          AND start.sequence>q.trigger_sequence AND start.aggregate_kind='thread'
          AND start.stream_id=q.next_worker_id AND start.event_type='thread.session-set'
          AND json_extract(start.payload_json,'$.session.status')='running'
          AND json_extract(start.payload_json,'$.session.activeTurnId')=q.adopted_turn_id
          AND json_extract(start.payload_json,'$.session.updatedAt')=q.adopted_at
          AND json_extract(start.metadata_json,'$.historyImport') IS NULL
          AND EXISTS (SELECT 1 FROM projection_turns v WHERE v.thread_id=q.next_worker_id
            AND v.pending_message_id=q.request_id AND v.turn_id=q.adopted_turn_id)
        WHERE q.destination_id=${destinationId} AND q.project_id IN ${sql.in(projects.map((p) => p.projectId))}
          AND q.next_worker_id IS NOT NULL AND q.manager_id<>q.coordinator_id
          AND NOT EXISTS (SELECT 1 FROM orchestration_events e WHERE e.aggregate_kind='thread'
            AND e.stream_id=q.coordinator_id AND e.sequence>q.approved_sequence
            AND (e.event_type='thread.created' OR (e.event_type='thread.history-restored'
              AND json_extract(e.payload_json,'$.event.type')='thread.created')))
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
        const peers = new Map(projects.map((p) => [p.projectId, p.peerProjectId]));
        if (peers.size !== projects.length || new Set(peers.values()).size !== projects.length)
          return;
        const owners = [];
        const completions: TurnoverCompletion[] = [];
        const starts: TurnoverStart[] = [];
        for (const p of phases) {
          if (!Number.isSafeInteger(p.attempt) || p.attempt < 0) return;
          if (!p.completedAt || !p.triggerRequest || !p.triggerWorker) continue;
          const source = byRequest.get(p.triggerRequest);
          const peerProjectId = peers.get(p.projectId);
          if (
            !source ||
            !peerProjectId ||
            source.projectId !== p.projectId ||
            source.owner !== p.owner ||
            source.worker !== p.triggerWorker ||
            source.accepted !== 1 ||
            !p.completionId ||
            p.messageId !== agentPushId(p.triggerWorker, p.triggerRequest)
          )
            continue;
          owners.push({ projectId: p.projectId, peerProjectId, owner: p.owner });
          const reason = wait(p);
          const next = attempt(p);
          const delivery = p.completionDelivery;
          if (
            delivery !== "original" &&
            delivery !== "delayed" &&
            delivery !== "stale" &&
            delivery !== "replay"
          )
            return;
          completions.push({
            ...attempt(source),
            eventId: p.completionId,
            completedAt: p.completedAt,
            delivery,
            ...(reason ? { wait: reason } : { next }),
          });
          const startDelivery = p.startDelivery;
          if (
            p.accepted === 1 &&
            p.hold === null &&
            p.stopped === null &&
            p.matches === 1 &&
            p.startId &&
            p.startedAt &&
            (startDelivery === "original" ||
              startDelivery === "delayed" ||
              startDelivery === "stale" ||
              startDelivery === "replay")
          ) {
            starts.push({
              ...next,
              kind: "native-start",
              eventId: p.startId,
              completionId: p.completionId,
              startedAt: p.startedAt,
              delivery: startDelivery,
            });
          }
        }
        if (!completions.length) return;
        return {
          destinationId,
          sampledAt: asOf,
          owners,
          rows: phases.map((p) => ({ ...attempt(p), receipts: [] })),
          completions,
          starts,
        };
      }).pipe(Effect.orElseSucceed(() => undefined)),
  };
}

export const ManagerPhaseTurnoverLive = Layer.effect(
  TurnoverReader,
  Effect.map(SqlClient.SqlClient, makeManagerPhaseTurnover),
);
