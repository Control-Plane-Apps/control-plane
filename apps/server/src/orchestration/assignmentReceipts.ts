import {
  AssignmentContext,
  CommandId,
  EventId,
  ThreadId,
  type ProjectId,
  type RemoteAgentRecord,
  type ManagerPhaseReceipt,
} from "@cp/contracts";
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
import { managerReport, isActiveManager } from "../agentMachines/remoteAgentState.ts";
import {
  currentManagerCreator,
  boundManagerPlacement,
} from "../agentMachines/verifiedManagerCreator.ts";
import { projectMoveFenceOwner } from "../reach/projectMoveFence.ts";

const decodeContext = Schema.decodeUnknownSync(Schema.fromJsonString(AssignmentContext));
const encodeId = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
// Every receipt ID starts with who assigned the work, to whom, and for which request.
const receiptIdPrefix = (manager: string, target: string, request: string) =>
  "cp-assignment-receipt:" + encodeId([manager, target, request]).slice(0, -1);
interface Assignment {
  version: number;
  originalAction: string;
  context: string | null;
  since: string;
  reason: string | null;
  completed: number;
  requestId: string;
  assignmentId: string;
  managerId: ThreadId;
  targetId: ThreadId;
  action: string;
  model: string | null;
  running?: number;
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
  recovery = false,
) =>
  Effect.gen(function* () {
    const [home] = records.length
      ? yield* sql<{
          coordinator: ThreadId;
        }>`SELECT t.thread_id AS coordinator FROM projection_projects p
      JOIN projection_threads t ON t.project_id=p.project_id AND t.thread_id=json_extract(p.assistant_json,'$.coordinatorThreadId')
      WHERE p.project_id=${project} AND p.deleted_at IS NULL AND t.deleted_at IS NULL AND t.archived_at IS NULL`
      : [];
    const journal = new Map<string, ThreadId>();
    const placed = home
      ? records
          .filter((r) => r.homeProjectId === project && isActiveManager(r, home.coordinator))
          .map((r) => r.threadId)
      : [];
    const local = yield* sql<Assignment>`
    SELECT m.created_at AS since, first.text AS originalAction,
      (SELECT COUNT(*) FROM projection_thread_messages v WHERE v.thread_id=w.thread_id AND v.role='user'
        AND json_extract(v.source_json,'$.threadId')=w.created_by_thread_id AND json_extract(v.source_json,'$.replyTo')=w.created_by_thread_id
        AND (v.message_id=first.message_id OR json_extract(v.source_json,'$.assignmentFollowUp')=1)) AS version,
      (SELECT CASE WHEN v.message_id=m.message_id THEN json_extract(v.source_json,'$.assignmentContext')
        ELSE json_set(json_extract(v.source_json,'$.assignmentContext'),'$.nextAction',m.text) END FROM projection_thread_messages v
        WHERE v.thread_id=w.thread_id AND v.role='user' AND json_extract(v.source_json,'$.threadId')=w.created_by_thread_id
        AND json_extract(v.source_json,'$.replyTo')=w.created_by_thread_id AND json_extract(v.source_json,'$.assignmentContext') IS NOT NULL
        AND (v.message_id=first.message_id OR json_extract(v.source_json,'$.assignmentFollowUp')=1)
        ORDER BY v.rowid DESC LIMIT 1) AS context,
      CASE WHEN w.deleted_at IS NOT NULL OR w.archived_at IS NOT NULL OR s.deleted_at IS NOT NULL OR s.archived_at IS NOT NULL THEN 'Owner unavailable'
        WHEN w.settled_at IS NOT NULL OR w.settled_override='settled' OR s.settled_at IS NOT NULL OR s.settled_override='settled' THEN 'Owner settled before verification'
        WHEN EXISTS(SELECT 1 FROM projection_thread_activities a WHERE a.thread_id=w.thread_id AND a.kind='provider.turn.start.failed'
          AND json_extract(a.payload_json,'$.requestId')=m.message_id) THEN 'Provider failed to start'
        WHEN EXISTS(SELECT 1 FROM projection_turns v WHERE v.thread_id=w.thread_id AND v.pending_message_id=m.message_id AND v.state IN ('error','failed','interrupted')) THEN 'Owner turn failed'
        END AS reason,
      EXISTS(SELECT 1 FROM projection_turns v WHERE v.thread_id=w.thread_id AND v.pending_message_id=m.message_id AND v.state='completed' AND v.turn_id IS NOT NULL) AS completed,
      m.message_id AS requestId,first.message_id AS assignmentId,w.created_by_thread_id AS managerId,
      w.thread_id AS targetId,m.text AS action,json_extract(first.source_json,'$.requiredModel') AS model,
      EXISTS(SELECT 1 FROM projection_turns v WHERE v.thread_id=w.thread_id AND v.pending_message_id=m.message_id
        AND v.turn_id IS NOT NULL AND v.state='running') AS running,
      EXISTS(SELECT 1 FROM projection_turns v WHERE v.thread_id=w.thread_id AND v.pending_message_id=m.message_id
        AND v.turn_id IS NOT NULL AND v.state IN ('running','completed')) AS delivered,
      CASE WHEN w.pending_approval_count>0 OR w.pending_user_input_count>0 OR s.pending_approval_count>0 OR s.pending_user_input_count>0 THEN 'Waiting for input' END AS hold,
      CASE WHEN EXISTS(SELECT 1 FROM orchestration_events e WHERE e.stream_id IN (w.thread_id,w.created_by_thread_id) AND e.aggregate_kind='thread'
        AND e.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested') AND e.occurred_at>=m.created_at)
        THEN 'Stopped' END AS stopped
    FROM projection_threads w JOIN projection_projects p ON p.project_id=w.project_id
    LEFT JOIN projection_threads s ON s.thread_id=w.created_by_thread_id AND s.project_id=w.project_id
    JOIN projection_thread_messages first ON first.thread_id=w.thread_id AND first.role='user'
      AND first.message_id GLOB 'cp-agent-message:*' AND json_extract(first.source_json,'$.threadId')=w.created_by_thread_id
    JOIN projection_thread_messages m ON m.thread_id=w.thread_id AND m.role='user'
      AND json_extract(m.source_json,'$.kind')='agent' AND json_extract(m.source_json,'$.threadId')=w.created_by_thread_id
      AND json_extract(m.source_json,'$.replyTo')=w.created_by_thread_id
      AND (m.message_id=first.message_id OR json_extract(m.source_json,'$.assignmentFollowUp')=1)
    WHERE w.project_id=${project} AND (${recovery ? 1 : 0}=1 AND (json_extract(first.source_json,'$.assignmentVersion')=1 OR m.message_id<>first.message_id)
      OR ${recovery ? 1 : 0}=0 AND w.deleted_at IS NULL AND w.archived_at IS NULL AND (${viewer}=w.created_by_thread_id OR (w.settled_at IS NULL AND w.settled_override IS NOT 'settled'))
      AND s.deleted_at IS NULL AND s.archived_at IS NULL AND s.settled_at IS NULL AND s.settled_override IS NOT 'settled')
      AND NOT EXISTS(SELECT 1 FROM manager_phases q WHERE q.project_id=w.project_id AND q.request_id=m.message_id)
      AND ((s.thread_id IS NULL AND w.created_by_thread_id IN (SELECT value FROM json_each(${encodeId(placed)}))) OR s.pinned_at IS NOT NULL OR w.created_by_thread_id=json_extract(p.assistant_json,'$.coordinatorThreadId'))
      AND ${viewer} IN (w.thread_id,w.created_by_thread_id,json_extract(p.assistant_json,'$.coordinatorThreadId'))
      AND m.rowid=(SELECT max(next.rowid) FROM projection_thread_messages next WHERE next.thread_id=w.thread_id AND next.role='user'
        AND json_extract(next.source_json,'$.threadId')=w.created_by_thread_id AND json_extract(next.source_json,'$.replyTo')=w.created_by_thread_id
        AND (next.message_id=first.message_id OR json_extract(next.source_json,'$.assignmentFollowUp')=1))`;
    const requests = [...local];
    for (const row of local)
      if (home && placed.includes(row.managerId)) journal.set(row.targetId, home.coordinator);
    for (const r of records) {
      const first = r.firstMessageId;
      if (
        r.homeProjectId !== project ||
        !first ||
        !first.startsWith(AGENT_FIRST_MESSAGE_PREFIX) ||
        first.slice(AGENT_FIRST_MESSAGE_PREFIX.length).includes(":" + MANAGER_PHASE_PREFIX) ||
        (recovery
          ? !r.assignment
          : r.state !== "open" &&
            r.state !== "pending" &&
            !(viewer === r.creatorThreadId && r.state === "settled" && !r.archiveConfirmed)) ||
        (!recovery && viewer !== r.threadId && viewer !== r.creatorThreadId)
      )
        continue;
      const flight = r.inFlight;
      const direct = (id: string) =>
        id.startsWith("cp-remote-send:" + r.threadId + ":") &&
        !id.slice(("cp-remote-send:" + r.threadId + ":").length).includes(":");
      const pending = r.queuedSends.find(
        (q) =>
          q.replyTo === r.creatorThreadId &&
          !q.noResult &&
          !q.messageId.startsWith("cp-remote-send:" + r.threadId + ":peer:") &&
          (q.revisionOf || direct(q.messageId)),
      );
      const active =
        flight &&
        !flight.noResult &&
        flight.replyTo === r.creatorThreadId &&
        (flight.messageId === first ||
          flight.messageId === r.assignment?.requestId ||
          direct(flight.messageId))
          ? flight
          : null;
      // The bridge clears inFlight once the result lands. Only a matching
      // placement may recover the completed follow-up after that point.
      // A result's ID starts with its agent, and ";" follows ":". The unary plus keeps
      // SQLite on that range. By thread, it read the whole conversation for each agent.
      const [completed] =
        !r.assignment && !active && !pending && !r.creatorPlacement
          ? yield* sql<{ id: string }>`
        SELECT json_extract(source_json,'$.linkedResult.requestId') AS id FROM projection_thread_messages
        WHERE message_id>${agentPushId(r.threadId, "")} AND message_id<${agentPushId(r.threadId, "").slice(0, -1) + ";"}
          AND +thread_id=${r.creatorThreadId} AND json_extract(source_json,'$.threadId')=${r.threadId}
          AND json_extract(source_json,'$.linkedResult.machineId')=${r.machineId}
          AND json_extract(source_json,'$.linkedResult.projectId')=${r.peerProjectId}
          AND json_extract(source_json,'$.linkedResult.peerCreatedAt')=${r.peerCreatedAt ?? r.createdAt}
          AND json_extract(source_json,'$.linkedResult.recipient')=${r.creatorThreadId}
          AND message_id=${agentPushId(r.threadId, "")} || json_extract(source_json,'$.linkedResult.requestId')
        ORDER BY rowid DESC LIMIT 1`
          : [];
      const finished = completed && direct(completed.id) ? completed.id : undefined;
      const requestId =
        active?.messageId ??
        pending?.messageId ??
        r.assignment?.requestId ??
        finished ??
        r.statusFollowUp?.requestId ??
        first;
      if (r.creatorPlacement && home) journal.set(r.threadId, home.coordinator);
      const queued = pending?.messageId === requestId && requestId !== r.assignment?.requestId;
      const context =
        queued && pending
          ? (pending.assignmentContext ??
            (r.assignment?.context && { ...r.assignment.context, nextAction: pending.text }))
          : r.assignment?.context;
      requests.push({
        version: (r.assignment?.version ?? 1) + (queued ? 1 : 0),
        originalAction: r.assignment?.originalAction ?? r.assignment?.action ?? r.title,
        context: context ? encodeId(context) : null,
        requestId,
        assignmentId: first,
        managerId: ThreadId.make(r.creatorThreadId),
        targetId: ThreadId.make(r.threadId),
        action:
          requestId === r.assignment?.requestId ? r.assignment.action : (pending?.text ?? r.title),
        since: active?.sentAt ?? pending?.queuedAt ?? r.assignment?.since ?? r.createdAt,
        reason:
          r.assignment?.transferred && !queued
            ? "Ownership transferred, awaiting a new request"
            : r.failedStartRequestId === requestId
              ? "Provider failed to start"
              : r.assignment?.requestId === requestId && r.assignment.outcome === "failed"
                ? "Owner turn failed"
                : null,
        completed:
          r.assignment?.requestId === requestId && r.assignment.outcome === "completed" ? 1 : 0,
        model: r.requiredModel ?? null,
        delivered:
          active ||
          (finished && requestId === finished) ||
          (r.assignment?.requestId === requestId && r.assignment.outcome) ||
          (requestId === first && r.firstMessageAccepted) ||
          requestId === r.statusFollowUp?.requestId
            ? 1
            : 0,
        hold: r.handoff || r.waitId || r.preservedMoveWaitId ? "Placement held" : null,
        stopped:
          r.stoppingAt ||
          active?.suppressed ||
          (r.assignment?.requestId === requestId && r.assignment.outcome === "stopped")
            ? "Stopped"
            : null,
      });
    }
    if (!requests.length) return [];
    const journalOf = (q: Assignment) => journal.get(q.targetId) ?? q.managerId;
    // This runs on most Project reads and covers every request the Project ever made, so
    // look each one up by ID. Comparing them all with every receipt froze the server.
    // IDs go on with a comma, and "-" is the next character. The unary plus keeps SQLite
    // on the ID, since a coordinator's journal can hold most of a Project's receipts.
    const lookups = requests.map((q) => {
      const prefix = receiptIdPrefix(q.managerId, q.targetId, q.requestId);
      return [prefix + ",", prefix + "-", journalOf(q)];
    });
    const reports = yield* sql<{
      lookup: number;
      version: number;
      assignment: string;
      owner: string | null;
      at: string;
      manager: ThreadId;
      target: ThreadId;
      request: string;
      revision: number;
      state: string;
      evidence: string;
    }>`
    SELECT q.key AS lookup,json_extract(a.payload_json,'$.scopeVersion') AS version,
      json_extract(a.payload_json,'$.assignmentId') AS assignment,
      json_extract(a.payload_json,'$.managerId') AS owner,
      a.created_at AS at,a.thread_id AS manager,json_extract(a.payload_json,'$.target') AS target,
      json_extract(a.payload_json,'$.requestId') AS request,json_extract(a.payload_json,'$.revision') AS revision,
      json_extract(a.payload_json,'$.state') AS state,json_extract(a.payload_json,'$.evidence') AS evidence
    FROM json_each(${encodeId(lookups)}) q CROSS JOIN projection_thread_activities a
      ON a.activity_id>json_extract(q.value,'$[0]') AND a.activity_id<json_extract(q.value,'$[1]')
      AND +a.thread_id=json_extract(q.value,'$[2]') AND +a.kind='agent.assignment.receipt'
    CROSS JOIN projection_threads t ON t.thread_id=a.thread_id AND t.project_id=${project}
    ORDER BY revision DESC,a.rowid`;
    const histories = Map.groupBy(reports, (a) => a.lookup);
    return requests.map((q, index) => {
      const journalId = journalOf(q);
      const history = (histories.get(index) ?? []).filter(
        (a) =>
          a.version === q.version &&
          a.assignment === q.assignmentId &&
          (a.owner === q.managerId || (!a.owner && q.version === 1 && journalId === q.managerId)) &&
          a.manager === journalId &&
          a.target === q.targetId &&
          a.request === q.requestId,
      );
      const last = history[0];
      const context = q.context ? decodeContext(q.context) : null;
      const receiptState = last?.state ?? (q.delivered ? "delivered" : "queued");
      return {
        ...q,
        since: last?.at ?? q.since,
        journalId,
        phaseId: q.requestId,
        scopeVersion: q.version,
        scopeJson: JSON.stringify({
          version: q.version,
          criteria: context?.criteria ?? [q.originalAction],
          approvalRefs: context?.approvalRefs ?? [],
          nextAction: context?.nextAction ?? q.action,
          ...(q.model ? { requestedModel: q.model } : {}),
        }),
        decisionId: null,
        dependenciesJson: JSON.stringify(context?.dependencies ?? []),
        receiptState,
        revision: last ? last.revision + 1 : 0,
        evidence: last?.evidence ?? null,
        blocker: q.stopped ?? q.hold ?? q.reason ?? receiptState,
        bound: 1,
        consent: history.some((a) => a.state === "accepted"),
      };
    });
  });

export const assignmentDecision = (
  sql: SqlClient.SqlClient,
  engine: OrchestrationEngineShape,
  project: ProjectId,
  viewer: ThreadId,
  records: readonly RemoteAgentRecord[],
  input: ManagerPhaseReceipt,
) =>
  Effect.gen(function* () {
    if ((yield* projectMoveFenceOwner(sql, project)) !== null) return "Project move in progress.";
    const rows = (yield* assignmentEvidence(sql, project, viewer, records)).filter(
      (q) => q.requestId === input.requestId,
    );
    const q = rows[0];
    const closing = input.state === "verified" || input.state === "not-needed";
    if (!q || rows.length !== 1)
      return "Request missing, superseded or ambiguous. Check the current request ID.";
    if (input.scopeVersion !== q.scopeVersion)
      return "Scope changed. Read the current scope before reporting.";
    if (viewer !== (closing ? q.managerId : q.targetId))
      return closing
        ? "Only the assigning owner may close this request."
        : "Only the assigned target may report progress.";
    if (q.hold) return q.hold;
    if (q.stopped && input.state !== "not-needed") return q.stopped;
    if (
      q.reason &&
      !(closing && q.reason === "Owner settled before verification") &&
      !(
        input.state === "not-needed" &&
        ["Provider failed to start", "Owner turn failed"].includes(q.reason)
      )
    )
      return q.reason;
    if (!q.delivered && input.state !== "not-needed") return "Delivery has not been confirmed.";
    const placement = records.find((r) => r.threadId === q.targetId);
    const manager = records.find((r) => r.threadId === q.managerId);
    if (placement?.creatorPlacement) {
      if (!manager || !(yield* currentManagerCreator(sql, records, placement, manager, closing)))
        return "Manager or worker placement changed or unavailable.";
    } else if (placement) {
      const [owner] =
        yield* sql`SELECT 1 FROM projection_threads t JOIN projection_projects p ON p.project_id=t.project_id
        WHERE t.project_id=${project} AND t.thread_id=${q.managerId} AND p.deleted_at IS NULL
        AND t.deleted_at IS NULL AND t.archived_at IS NULL AND t.settled_at IS NULL AND t.settled_override IS NOT 'settled'
        AND t.pending_approval_count=0 AND t.pending_user_input_count=0
        AND (t.thread_id=json_extract(p.assistant_json,'$.coordinatorThreadId') OR t.pinned_at IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM projection_threads w WHERE w.thread_id=${q.targetId})`;
      if (!owner || manager || placement.unreachableSince || placement.lastPhase === "stale")
        return "Assigning owner unavailable, held or placement stale.";
    }
    const id =
      receiptIdPrefix(q.managerId, q.targetId, q.requestId) +
      `,${q.scopeVersion},${input.revision}]`;
    const matches = () =>
      sql`SELECT 1 FROM projection_thread_activities WHERE activity_id=${id} AND thread_id=${q.journalId}
      AND kind='agent.assignment.receipt' AND json_extract(payload_json,'$.state')=${input.state}
      AND json_extract(payload_json,'$.evidence')=${input.evidence} AND json_extract(payload_json,'$.reporter')=${viewer}`.pipe(
        Effect.map((rows) => rows.length === 1),
      );
    if (input.revision < q.revision)
      return (yield* matches()) || "Revision already used with different evidence or state.";
    if (
      input.revision !== q.revision ||
      q.receiptState === "verified" ||
      q.receiptState === "not-needed" ||
      (input.state === "accepted" && q.consent) ||
      (input.state === "working" && !q.consent)
    )
      return "Revision or transition invalid. Check the current state and acceptance.";
    if (
      input.state === "not-needed" &&
      (placement?.inFlight ||
        placement?.queuedSends.length ||
        (!placement &&
          (yield* sql`SELECT 1 FROM projection_turns WHERE thread_id=${q.targetId}
       AND pending_message_id=${q.requestId} AND state IN ('running','pending')`).length))
    )
      return "Work is still pending. Reconcile or stop it before closing.";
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
    // A placed manager receives the result through its durable queue. Verify
    // both placement generations and the completed child binding after drain.
    const push = agentPushId(q.targetId, q.requestId);
    const prior = manager?.resultPlacements?.[push];
    const delivery = "cp-remote-send:" + q.managerId + ":result:" + encodeURIComponent(push);
    const linked =
      placement &&
      manager &&
      prior &&
      q.completed &&
      boundManagerPlacement(placement, manager, closing) &&
      managerReport(manager, delivery) === q.targetId &&
      !manager.queuedSends.some((item) => item.messageId === delivery) &&
      prior.threadId === placement.threadId &&
      prior.machineId === placement.machineId &&
      prior.peerProjectId === placement.peerProjectId &&
      prior.createdAt === placement.createdAt &&
      prior.peerCreatedAt === (placement.peerCreatedAt ?? placement.createdAt);
    const placedLocal =
      !placement &&
      manager &&
      q.journalId !== q.managerId &&
      q.completed &&
      managerReport(manager, delivery) === q.targetId &&
      !prior &&
      !manager.queuedSends.some((item) => item.messageId === delivery);
    if (
      input.state === "verified" &&
      !(placement?.creatorPlacement ? linked : placedLocal || result)
    )
      return "No completed result matches this request, recipient and placement.";
    if (!closing && (result || q.completed))
      return "Result already returned. The assigning owner must review it.";
    if (
      input.state !== "not-needed" &&
      (yield* sql`SELECT 1 FROM orchestration_command_receipts WHERE status='accepted' AND command_id=${agentStopId(q.managerId, q.targetId, q.requestId)}`)
        .length
    )
      return "Request stopped.";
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
        payload: {
          ...input,
          managerId: q.managerId,
          target: q.targetId,
          reporter: viewer,
          assignmentId: q.assignmentId,
        },
        turnId: null,
        createdAt,
      },
    });
    return (
      (yield* matches()) || "Receipt conflicted with another write. Read the current revision."
    );
  });

export const reportAssignment = (...args: Parameters<typeof assignmentDecision>) =>
  assignmentDecision(...args).pipe(Effect.map((decision) => decision === true));

export const receiptResult = (decision: boolean | string) =>
  decision === true
    ? { recorded: true }
    : {
        recorded: false,
        reason:
          typeof decision === "string"
            ? decision
            : "Phase was not recorded. Check the owner, scope, revision, holds and result evidence.",
      };
