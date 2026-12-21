import {
  CommandId,
  EventId,
  ThreadId,
  type ProjectId,
  type RemoteAgentRecord,
  type ManagerPhaseReceipt,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type { OrchestrationEngineShape } from "./Services/OrchestrationEngine.ts";
import {
  agentPushId,
  agentStopId,
  AGENT_FIRST_MESSAGE_PREFIX,
  MANAGER_PHASE_PREFIX,
} from "./agentProtocol.ts";
import { projectMoveFenceOwner } from "../reach/projectMoveFence.ts";

interface Assignment {
  requestId: string;
  assignmentId: string;
  managerId: ThreadId;
  targetId: ThreadId;
  action: string;
  model: string | null;
  delivered: number;
  hold: string | null;
  stopped: string | null;
}

// Ordinary managed requests already have durable delivery IDs. Recording them
// as grants would make them eligible for dispatch and prevent Project moves.
export const assignmentEvidence = (
  sql: SqlClient.SqlClient,
  project: ProjectId,
  viewer: ThreadId,
  records: readonly RemoteAgentRecord[],
) =>
  Effect.gen(function* () {
    const local = yield* sql<Assignment>`
    SELECT m.message_id AS requestId,first.message_id AS assignmentId,s.thread_id AS managerId,
      w.thread_id AS targetId,m.text AS action,json_extract(first.source_json,'$.requiredModel') AS model,
      EXISTS(SELECT 1 FROM projection_turns v WHERE v.thread_id=w.thread_id AND v.pending_message_id=m.message_id
        AND v.turn_id IS NOT NULL AND v.state IN ('running','completed')) AS delivered,
      CASE WHEN w.pending_approval_count>0 OR w.pending_user_input_count>0 THEN 'Waiting for input' END AS hold,
      CASE WHEN EXISTS(SELECT 1 FROM orchestration_events e WHERE e.stream_id=w.thread_id AND e.aggregate_kind='thread'
        AND e.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested') AND e.occurred_at>=m.created_at)
        THEN 'Stopped' END AS stopped
    FROM projection_threads w JOIN projection_projects p ON p.project_id=w.project_id
    JOIN projection_threads s ON s.thread_id=w.created_by_thread_id AND s.project_id=w.project_id
    JOIN projection_thread_messages first ON first.thread_id=w.thread_id AND first.role='user'
      AND first.message_id GLOB 'cp-agent-message:*' AND json_extract(first.source_json,'$.threadId')=s.thread_id
    JOIN projection_thread_messages m ON m.thread_id=w.thread_id AND m.role='user'
      AND json_extract(m.source_json,'$.kind')='agent' AND json_extract(m.source_json,'$.threadId')=s.thread_id
      AND json_extract(m.source_json,'$.replyTo')=s.thread_id
      AND (m.message_id=first.message_id OR json_extract(m.source_json,'$.assignmentFollowUp')=1)
    WHERE w.project_id=${project} AND w.deleted_at IS NULL AND w.archived_at IS NULL AND w.settled_at IS NULL AND w.settled_override IS NOT 'settled'
      AND s.deleted_at IS NULL AND s.archived_at IS NULL AND s.settled_at IS NULL AND s.settled_override IS NOT 'settled'
      AND (s.pinned_at IS NOT NULL OR s.thread_id=json_extract(p.assistant_json,'$.coordinatorThreadId'))
      AND ${viewer} IN (w.thread_id,s.thread_id,json_extract(p.assistant_json,'$.coordinatorThreadId'))
      AND m.rowid=(SELECT max(next.rowid) FROM projection_thread_messages next WHERE next.thread_id=w.thread_id
        AND (next.message_id=first.message_id OR json_extract(next.source_json,'$.assignmentFollowUp')=1))`;
    const requests = [...local];
    const [home] = records.length
      ? yield* sql<{
          coordinator: ThreadId;
        }>`SELECT t.thread_id AS coordinator FROM projection_projects p
      JOIN projection_threads t ON t.project_id=p.project_id AND t.thread_id=json_extract(p.assistant_json,'$.coordinatorThreadId')
      WHERE p.project_id=${project} AND p.deleted_at IS NULL AND t.deleted_at IS NULL AND t.archived_at IS NULL`
      : [];
    const journal = new Map<string, ThreadId>();
    for (const r of records) {
      const first = r.firstMessageId;
      if (
        r.homeProjectId !== project ||
        !first ||
        !first.startsWith(AGENT_FIRST_MESSAGE_PREFIX) ||
        first.startsWith(
          AGENT_FIRST_MESSAGE_PREFIX + r.creatorThreadId + ":" + MANAGER_PHASE_PREFIX,
        ) ||
        (r.state !== "open" && r.state !== "pending") ||
        (viewer !== r.threadId && viewer !== r.creatorThreadId)
      )
        continue;
      const flight = r.inFlight;
      const direct = (id: string) =>
        id.startsWith("cp-remote-send:" + r.threadId + ":") &&
        !id.slice(("cp-remote-send:" + r.threadId + ":").length).includes(":");
      const pending = r.queuedSends.find(
        (q) => q.replyTo === r.creatorThreadId && !q.noResult && direct(q.messageId),
      );
      const active =
        flight &&
        !flight.noResult &&
        flight.replyTo === r.creatorThreadId &&
        (flight.messageId === first || direct(flight.messageId))
          ? flight
          : null;
      // The bridge clears inFlight once the result lands. Only a matching
      // placement may recover the completed follow-up after that point.
      const [completed] =
        !active && !pending && !r.creatorPlacement
          ? yield* sql<{ id: string }>`
        SELECT json_extract(source_json,'$.linkedResult.requestId') AS id FROM projection_thread_messages
        WHERE thread_id=${r.creatorThreadId} AND json_extract(source_json,'$.threadId')=${r.threadId}
          AND json_extract(source_json,'$.linkedResult.machineId')=${r.machineId}
          AND json_extract(source_json,'$.linkedResult.projectId')=${r.peerProjectId}
          AND json_extract(source_json,'$.linkedResult.peerCreatedAt')=${r.peerCreatedAt ?? r.createdAt}
          AND json_extract(source_json,'$.linkedResult.recipient')=${r.creatorThreadId}
          AND message_id=${agentPushId(r.threadId, "")} || json_extract(source_json,'$.linkedResult.requestId')
        ORDER BY rowid DESC LIMIT 1`
          : [];
      const finished = completed && direct(completed.id) ? completed.id : undefined;
      const requestId =
        active?.messageId ?? pending?.messageId ?? finished ?? r.statusFollowUp?.requestId ?? first;
      if (r.creatorPlacement && home) journal.set(r.threadId, home.coordinator);
      requests.push({
        requestId,
        assignmentId: first,
        managerId: ThreadId.make(r.creatorThreadId),
        targetId: ThreadId.make(r.threadId),
        action: active ? r.title : (pending?.text ?? r.title),
        model: r.requiredModel ?? null,
        delivered:
          active ||
          finished ||
          (requestId === first && r.firstMessageAccepted) ||
          requestId === r.statusFollowUp?.requestId
            ? 1
            : 0,
        hold: r.handoff || r.waitId || r.preservedMoveWaitId ? "Placement held" : null,
        stopped: r.stoppingAt || active?.suppressed ? "Stopped" : null,
      });
    }
    if (!requests.length) return [];
    const reports = yield* sql<{
      manager: ThreadId;
      target: ThreadId;
      request: string;
      revision: number;
      state: string;
      evidence: string;
    }>`
    SELECT a.thread_id AS manager,json_extract(a.payload_json,'$.target') AS target,
      json_extract(a.payload_json,'$.requestId') AS request,json_extract(a.payload_json,'$.revision') AS revision,
      json_extract(a.payload_json,'$.state') AS state,json_extract(a.payload_json,'$.evidence') AS evidence
    FROM projection_thread_activities a JOIN projection_threads t ON t.thread_id=a.thread_id
      WHERE t.project_id=${project} AND a.kind='agent.assignment.receipt' ORDER BY revision DESC`;
    return requests.map((q) => {
      const journalId = journal.get(q.targetId) ?? q.managerId;
      const history = reports.filter(
        (a) => a.manager === journalId && a.target === q.targetId && a.request === q.requestId,
      );
      const last = history[0];
      const receiptState = last?.state ?? (q.delivered ? "delivered" : "queued");
      return {
        ...q,
        journalId,
        phaseId: q.requestId,
        scopeVersion: 1,
        scopeJson: q.model ? JSON.stringify({ requestedModel: q.model }) : null,
        decisionId: q.assignmentId,
        dependenciesJson: "[]",
        receiptState,
        revision: last ? last.revision + 1 : 0,
        evidence: last?.evidence ?? null,
        blocker: q.stopped ?? q.hold ?? receiptState,
        bound: 1,
        consent: history.some((a) => a.state === "accepted"),
      };
    });
  });

const encodeId = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const reportAssignment = (
  sql: SqlClient.SqlClient,
  engine: OrchestrationEngineShape,
  project: ProjectId,
  viewer: ThreadId,
  records: readonly RemoteAgentRecord[],
  input: ManagerPhaseReceipt,
) =>
  Effect.gen(function* () {
    if (input.scopeVersion !== 1 || (yield* projectMoveFenceOwner(sql, project)) !== null)
      return false;
    const rows = (yield* assignmentEvidence(sql, project, viewer, records)).filter(
      (q) => q.requestId === input.requestId,
    );
    const q = rows[0];
    if (
      !q ||
      rows.length !== 1 ||
      q.stopped ||
      q.hold ||
      !q.delivered ||
      viewer !== (input.state === "verified" ? q.managerId : q.targetId)
    )
      return false;
    const id =
      "cp-assignment-receipt:" + encodeId([q.managerId, q.targetId, q.requestId, input.revision]);
    const matches = () =>
      sql`SELECT 1 FROM projection_thread_activities WHERE activity_id=${id} AND thread_id=${q.journalId}
      AND kind='agent.assignment.receipt' AND json_extract(payload_json,'$.state')=${input.state}
      AND json_extract(payload_json,'$.evidence')=${input.evidence} AND json_extract(payload_json,'$.reporter')=${viewer}`.pipe(
        Effect.map((rows) => rows.length === 1),
      );
    if (input.revision < q.revision) return yield* matches();
    if (
      input.revision !== q.revision ||
      q.receiptState === "verified" ||
      (input.state === "accepted" && q.consent) ||
      (input.state === "working" && !q.consent)
    )
      return false;
    const placement = records.find((r) => r.threadId === q.targetId);
    const [result] =
      yield* sql`SELECT 1 FROM projection_thread_messages WHERE thread_id=${q.managerId}
      AND message_id=${agentPushId(q.targetId, q.requestId)} AND json_extract(source_json,'$.threadId')=${q.targetId}
      AND (${placement ? 1 : 0}=0 AND EXISTS(SELECT 1 FROM projection_turns v WHERE v.thread_id=${q.targetId}
        AND v.pending_message_id=${q.requestId} AND v.state='completed' AND v.turn_id IS NOT NULL)
        OR (json_extract(source_json,'$.linkedResult.requestId')=${q.requestId}
        AND json_extract(source_json,'$.linkedResult.machineId')=${placement?.machineId ?? null}
        AND json_extract(source_json,'$.linkedResult.projectId')=${placement?.peerProjectId ?? null}
        AND json_extract(source_json,'$.linkedResult.peerCreatedAt')=${placement?.peerCreatedAt ?? placement?.createdAt ?? null}
        AND json_extract(source_json,'$.linkedResult.recipient')=${q.managerId}
        AND length(json_extract(source_json,'$.linkedResult.turnId'))>0))`;
    if (input.state === "verified" ? !result || q.receiptState !== "working" : !!result)
      return false;
    if (
      (yield* sql`SELECT 1 FROM orchestration_command_receipts WHERE status='accepted' AND command_id=${agentStopId(q.managerId, q.targetId, q.requestId)}`)
        .length
    )
      return false;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* engine.dispatch({
      type: "thread.activity.append",
      threadId: q.journalId,
      commandId: CommandId.make(id),
      createdAt,
      activity: {
        id: EventId.make(id),
        kind: "agent.assignment.receipt",
        tone: "info",
        summary: "Assignment " + input.state,
        payload: { ...input, target: q.targetId, reporter: viewer, assignmentId: q.assignmentId },
        turnId: null,
        createdAt,
      },
    });
    return yield* matches();
  });
