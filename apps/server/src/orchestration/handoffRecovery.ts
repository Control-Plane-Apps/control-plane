import {
  STATUS_MESSAGE_PREFIX,
  isStatusBoardVisible,
  statusKindOf,
  statusStateForKind,
  type ProjectId,
  type ProjectStatus,
  type ThreadId,
  type RemoteAgentRecord,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import {
  assignmentEvidence,
  readAssignments,
  readEach,
  readInPieces,
  type ClosedAssignment,
} from "./assignmentReceipts.ts";
import {
  recoveryPrefix as resumePrefix,
  stoppedNoticePrefix,
} from "./Services/OrchestrationEngine.ts";
import { agentCreateIds, agentPushId } from "./agentProtocol.ts";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

export type Handoff = {
  project: ProjectId;
  coordinator: ThreadId;
  manager: ThreadId;
  target: ThreadId;
  request: string;
  assignment: string;
  phase: string;
  version: number;
  revision: number;
  state: "queued" | "delivered" | "accepted" | "working" | "blocked" | "verified";
  since: string;
  reason: string | null;
  running?: boolean | number;
  held: number;
  completed: number;
  machine: string | null;
  peerProject: string | null;
  created: string | null;
  evidence: string | null;
  queueBlocker: string | null;
};

// Legacy command acceptance and ordinary turn completion never prove consent.
// A phase can exist without a board row, especially after restart.
export const readHandoffs = (
  sql: SqlClient.SqlClient,
  project?: ProjectId,
  includeVerified = false,
) =>
  sql<Handoff>`SELECT q.project_id AS project,q.coordinator_id AS coordinator,q.manager_id AS manager,
    COALESCE(q.next_worker_id,q.manager_id) AS target,q.request_id AS request,
    q.assignment_id AS assignment,q.phase_id AS phase,q.scope_version AS version,
    q.receipt_revision AS revision,q.receipt_state AS state,q.receipt_evidence AS evidence,
    r.recorded_at AS since, (v.state='running') IS TRUE AS running,
    CASE WHEN q.receipt_state='queued' THEN q.blocker END AS queueBlocker,
    json_extract(q.linked_route,'$.machineId') AS machine,
    json_extract(q.linked_route,'$.peerProjectId') AS peerProject,
    json_extract(q.linked_route,'$.createdAt') AS created,
    (q.linked_completed IS NOT NULL OR v.state='completed') IS TRUE AS completed,
    (q.stopped IS NOT NULL OR q.hold IS NOT NULL OR c.pending_approval_count>0
      OR c.pending_user_input_count>0 OR m.pending_approval_count>0 OR m.pending_user_input_count>0
      OR w.pending_approval_count>0 OR w.pending_user_input_count>0
      OR EXISTS(SELECT 1 FROM orchestration_events e WHERE e.aggregate_kind='thread'
        AND e.stream_id IN (q.manager_id,q.coordinator_id,q.next_worker_id)
        AND e.sequence>q.approved_sequence AND e.event_type IN
        ('thread.session-stop-requested','thread.turn-interrupt-requested'))) IS TRUE AS held,
    CASE
      WHEN m.thread_id IS NULL OR m.pinned_at IS NULL OR m.archived_at IS NOT NULL
        OR m.deleted_at IS NOT NULL THEN 'Manager unavailable'
      WHEN m.settled_at IS NOT NULL OR m.settled_override='settled' THEN 'Manager settled before verification'
      WHEN q.linked_grant IS NULL AND (w.thread_id IS NULL OR w.archived_at IS NOT NULL
        OR w.deleted_at IS NOT NULL) THEN 'Owner unavailable'
      WHEN q.linked_grant IS NULL AND (w.settled_at IS NOT NULL OR w.settled_override='settled')
        THEN 'Owner settled before verification'
      WHEN q.receipt_state='blocked' THEN 'Owner reported a blocker'
      WHEN EXISTS(SELECT 1 FROM orchestration_events e WHERE e.aggregate_kind='thread'
        AND e.stream_id IN (q.manager_id,q.next_worker_id) AND e.sequence>q.approved_sequence
        AND (e.event_type='thread.created' OR (e.event_type='thread.history-restored'
          AND json_extract(e.payload_json,'$.event.type')='thread.created'))) THEN 'Owner identity changed'
      WHEN q.linked_sent=2 OR EXISTS(SELECT 1 FROM orchestration_command_receipts failed
        WHERE failed.command_id=q.request_id AND failed.status='rejected') THEN 'Delivery rejected'
      WHEN q.receipt_state='queued' AND (q.blocker LIKE '%reconcil%' OR q.blocker IN
        ('Linked identity changed or held','Manager or route unavailable','Approved destination unavailable'))
        THEN 'Delivery requires reconciliation'
      WHEN EXISTS(SELECT 1 FROM projection_thread_activities a WHERE a.thread_id=w.thread_id AND a.kind='provider.turn.start.failed'
        AND json_extract(a.payload_json,'$.requestId')=q.request_id) THEN 'Provider failed to start'
      WHEN v.state IN ('error','interrupted','failed') THEN 'Owner turn ended without verification'
    END AS reason
    FROM manager_phases q JOIN projection_projects p ON p.project_id=q.project_id
    JOIN projection_threads c ON c.thread_id=q.coordinator_id AND c.project_id=q.project_id
    LEFT JOIN projection_threads m ON m.thread_id=q.manager_id AND m.project_id=q.project_id
    LEFT JOIN projection_threads w ON w.thread_id=COALESCE(q.next_worker_id,q.manager_id)
      AND w.project_id=q.project_id AND q.linked_grant IS NULL
    LEFT JOIN projection_turns v ON v.thread_id=w.thread_id AND v.pending_message_id=q.request_id
      AND v.turn_id=q.adopted_turn_id
    JOIN manager_phase_receipts r ON r.request_id=q.request_id AND r.scope_version=q.scope_version
      AND r.revision=q.receipt_revision AND r.state=q.receipt_state
    WHERE q.receipt_state IS NOT NULL AND (${project ?? null} IS NULL OR q.project_id=${project ?? null})
      AND (${includeVerified ? 1 : 0}=1 OR q.receipt_state!='verified')
      AND NOT EXISTS(SELECT 1 FROM manager_phases newer WHERE newer.project_id=q.project_id
        AND newer.assignment_id=q.assignment_id AND newer.scope_version>q.scope_version)
      AND p.deleted_at IS NULL AND json_extract(p.assistant_json,'$.coordinatorThreadId')=q.coordinator_id
      AND json_extract(p.assistant_json,'$.scope') IS NOT 'global'
      AND json_extract(p.assistant_json,'$.archivedAt') IS NULL
      AND json_extract(p.assistant_json,'$.retiredAt') IS NULL
      AND c.deleted_at IS NULL AND c.archived_at IS NULL AND c.settled_at IS NULL
      AND c.settled_override IS NOT 'settled'
      AND NOT EXISTS(SELECT 1 FROM project_move_fences f WHERE f.project_id=q.project_id)
    ORDER BY q.approved_sequence DESC`;

export function withLinkedOwner(row: Handoff, records: readonly RemoteAgentRecord[]): Handoff {
  if (!row.machine || row.state === "verified") return row;
  const [owner, duplicate] = records.filter((record) => record.threadId === row.target);
  if (
    !owner ||
    duplicate ||
    owner.homeProjectId !== row.project ||
    owner.creatorThreadId !== row.manager ||
    owner.machineId !== row.machine ||
    owner.peerProjectId !== row.peerProject ||
    owner.createdAt !== row.created
  )
    return { ...row, reason: "Linked owner unavailable or changed" };
  if (owner.stoppingAt || owner.waitId || owner.preservedMoveWaitId || owner.handoff)
    return { ...row, held: 1 };
  if (owner.state === "lost" || owner.state === "settled")
    return { ...row, reason: "Linked owner " + owner.state + " before verification" };
  if (
    owner.failedStartRequestId === row.request ||
    owner.failedStartRequestId === agentCreateIds(row.manager, row.request).messageId
  )
    return { ...row, reason: "Provider failed to start" };
  return owner.lastPhase === "running" || owner.lastPhase === "starting"
    ? { ...row, running: true }
    : row;
}

interface HandoffRead {
  /** Reads only the assignments of these agents, and of workers whose manager is one of them. */
  readonly agents?: ReadonlySet<string>;
  /** Which verified assignments the caller needs. Without it, none. */
  readonly verified?: (target: string, assignment: string) => boolean;
  /**
   * Leaves out ordinary assignments of agents that are settled, archived, deleted or lost.
   * `recoveryWake` never acts on one, and nothing can continue it.
   */
  readonly activeOnly?: boolean;
}

// All consumers use the same evidence, including when rechecking a
// notification after the coordinator was busy. This path never dispatches work.
// Assignments closed by their owner are left out before their history is read.
export const currentHandoffs = (
  sql: SqlClient.SqlClient,
  records: readonly RemoteAgentRecord[] | null,
  project?: ProjectId,
  options: HandoffRead = {},
): ReturnType<typeof readCurrent> =>
  project === undefined
    ? // One Project at a time, so a write in between repeats only that Project's read.
      sql<{
        id: ProjectId;
      }>`SELECT project_id AS id FROM projection_projects WHERE deleted_at IS NULL`.pipe(
        Effect.flatMap((projects) =>
          readEach(sql, projects, ({ id }) => currentHandoffs(sql, records, id, options)),
        ),
        Effect.map((rows) => rows.flat()),
      )
    : readInPieces(sql, (pause) => readCurrent(sql, records, project, options, pause));

const readCurrent = (
  sql: SqlClient.SqlClient,
  records: readonly RemoteAgentRecord[] | null,
  project: ProjectId,
  { agents, verified, activeOnly }: HandoffRead,
  pause: Effect.Effect<void> | null,
) =>
  Effect.gen(function* () {
    const phases = yield* readHandoffs(sql, project, !!verified);
    const rows = phases
      .filter((row) => !row.machine || records)
      .map((row) => withLinkedOwner(row, records ?? []));
    const homes = yield* sql<{ project: ProjectId; coordinator: ThreadId; held: number }>`
    SELECT p.project_id AS project,c.thread_id AS coordinator,
      (c.pending_approval_count>0 OR c.pending_user_input_count>0) AS held
    FROM projection_projects p JOIN projection_threads c ON c.project_id=p.project_id
      AND c.thread_id=json_extract(p.assistant_json,'$.coordinatorThreadId')
    WHERE (${project ?? null} IS NULL OR p.project_id=${project ?? null}) AND p.deleted_at IS NULL
      AND json_extract(p.assistant_json,'$.scope') IS NOT 'global'
      AND json_extract(p.assistant_json,'$.archivedAt') IS NULL AND json_extract(p.assistant_json,'$.retiredAt') IS NULL
      AND c.deleted_at IS NULL AND c.archived_at IS NULL AND c.settled_at IS NULL AND c.settled_override IS NOT 'settled'
      AND NOT EXISTS(SELECT 1 FROM project_move_fences f WHERE f.project_id=p.project_id)`;
    for (const home of homes) {
      const wanted = (target: string, manager: string) =>
        !agents || agents.has(target) || (manager !== home.coordinator && agents.has(manager));
      const unneeded = (closed: ClosedAssignment) =>
        closed.state === "not-needed" || !verified?.(closed.target, closed.assignment);
      const ordinary = yield* readAssignments(sql, home.project, home.coordinator, records ?? [], {
        recovery: true,
        pause,
        wanted,
        unneeded,
        activeOnly,
      });
      for (const q of ordinary) {
        if (!wanted(q.targetId, q.managerId)) continue;
        if (
          (q.receiptState === "not-needed" || q.receiptState === "verified") &&
          unneeded({ state: q.receiptState, target: q.targetId, assignment: q.assignmentId })
        )
          continue;
        // An approved phase bound to the same worker owns its recovery clock.
        if (
          phases.some(
            (phase) =>
              phase.project === home.project &&
              phase.target === q.targetId &&
              phase.state !== "verified",
          )
        )
          continue;
        const owner = records?.find(
          (r) => r.homeProjectId === home.project && r.threadId === q.targetId,
        );
        const row: Handoff = {
          project: home.project,
          coordinator: home.coordinator,
          manager: q.managerId,
          target: q.targetId,
          request: q.requestId,
          assignment: q.assignmentId,
          phase: "Assignment",
          version: q.scopeVersion,
          revision: q.revision,
          state: q.receiptState as Handoff["state"],
          since: q.since,
          reason: q.reason ?? (q.receiptState === "blocked" ? "Owner reported a blocker" : null),
          held: home.held || q.hold || q.stopped ? 1 : 0,
          completed: q.completed,
          running: !!q.running,
          machine: owner?.machineId ?? null,
          peerProject: owner?.peerProjectId ?? null,
          created: owner?.createdAt ?? null,
          evidence: q.evidence,
          queueBlocker: null,
        };
        rows.push(withLinkedOwner(row, records ?? []));
      }
    }
    return rows;
  });

export const recoveryPrefix = STATUS_MESSAGE_PREFIX + "handoff:";

/** The request a notice id names, or undefined when it cannot be read from the id. */
const noticeRequest = (id: string) => {
  try {
    const parts: unknown = JSON.parse(decodeURIComponent(id.slice(recoveryPrefix.length)));
    return Array.isArray(parts) && typeof parts[2] === "string" ? parts[2] : undefined;
  } catch {
    return undefined;
  }
};

// The notice id names its request and scope. Resolve them against the receipts
// that produced it, so the notice's text is never read as evidence. A replaced
// scope or a request with no single owner resolves to nothing.
export const noticeHandoff = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  records: readonly RemoteAgentRecord[],
  id: string,
  project: ProjectId,
  coordinator: ThreadId,
) {
  const phases = yield* readHandoffs(sql, project, true);
  const ordinary = yield* assignmentEvidence(
    sql,
    project,
    coordinator,
    records,
    true,
    noticeRequest(id),
  );
  const [match, extra] = [
    ...phases,
    ...ordinary.map((q) => ({
      request: q.requestId,
      version: q.scopeVersion,
      target: q.targetId,
      assignment: q.assignmentId,
    })),
  ].filter((row) =>
    id.startsWith(
      recoveryPrefix +
        encodeURIComponent(
          JSON.stringify([project, coordinator, row.request, row.version]).slice(0, -1) + ",",
        ),
    ),
  );
  return extra ? undefined : match;
});

// Older IDs appended the state and reason. A changed explanation does not
// create another outstanding request, even after the server restarts.
export const alreadyNotified = (sql: SqlClient.SqlClient, id: string) => {
  const legacy = id.slice(0, -encodeURIComponent("]").length) + encodeURIComponent(",");
  return sql`SELECT 1 FROM orchestration_command_receipts WHERE status='accepted'
    AND (command_id=${id} OR command_id GLOB ${legacy + "*"}) LIMIT 1`.pipe(
    Effect.map((rows) => rows.length > 0),
  );
};

export function recoveryWake(row: Handoff, now: number, minutes: number) {
  if (
    row.held ||
    row.state === "verified" ||
    row.running ||
    row.reason?.includes("settled before verification") ||
    row.reason === "Linked owner lost before verification" ||
    row.reason === "Owner unavailable" ||
    row.reason === "Manager unavailable" ||
    row.reason === "Ownership transferred, awaiting a new request"
  )
    return;
  const stalled = minutes > 0 && now >= Date.parse(row.since) + minutes * 60_000;
  const reason = row.reason ?? (stalled ? "No new progress receipt" : null);
  if (!reason) return;
  const id =
    recoveryPrefix +
    encodeURIComponent(
      JSON.stringify([row.project, row.coordinator, row.request, row.version, row.revision]),
    );
  const text = [
    "Handoff review requested. " + reason + ".",
    "Request " +
      row.request +
      ", scope v" +
      row.version +
      ", revision " +
      row.revision +
      ", " +
      row.state +
      ".",
    "Reconcile current receipts and outstanding effects by ID and version first. This notice grants no authority.",
    "Only the recorded manager " +
      row.manager +
      " or queue owner may resume within the existing scope.",
    "Respect Stop, holds, approvals and scope changes. Never replay uncertain work or duplicate effects.",
  ].join(" ");
  return { id, text };
}

// An empty provider interruption already has an owner notification. A second
// review would supersede that delivery before the guarded five-minute claim.
// Leave the gap before completion writes the notice private too. A delivered
// result without the engine's proof still follows the normal review path.
export const pendingInterruption = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  row: Handoff,
) {
  if (
    row.machine ||
    row.completed ||
    (row.state !== "accepted" && row.state !== "working") ||
    (row.reason !== "Owner turn failed" && row.reason !== "Owner turn ended without verification")
  )
    return false;
  const push = agentPushId(row.target, row.request);
  const [pending] = yield* sql`SELECT 1 FROM projection_turns t
    WHERE t.thread_id=${row.target} AND t.row_id=(SELECT max(row_id) FROM projection_turns WHERE thread_id=${row.target})
      AND ((t.pending_message_id=${resumePrefix + row.request} AND t.state IN ('pending','running'))
        OR (t.pending_message_id=${row.request} AND t.state='interrupted'
          AND t.turn_id IS NOT NULL AND t.assistant_message_id IS NULL
          AND (NOT EXISTS (SELECT 1 FROM orchestration_command_receipts WHERE command_id=${push})
            OR EXISTS (SELECT 1 FROM orchestration_command_receipts proof
              WHERE proof.command_id=${stoppedNoticePrefix + push} || ':' || t.turn_id
                AND proof.aggregate_id=t.thread_id AND proof.status='accepted'))))`;
  return !!pending;
});

const followsHandoffs = (status: ProjectStatus) =>
  isStatusBoardVisible(status) &&
  !status.decision &&
  !["your-move", "decide", "waiting"].includes(statusKindOf(status));

/** The agents whose assignments can change what `handoffStatus` returns for this board. */
export const handoffAgents = (statuses: readonly ProjectStatus[]): ReadonlySet<string> =>
  new Set(statuses.filter(followsHandoffs).flatMap((status) => status.agents ?? []));

/** What a board reads to run `handoffStatus` on each of its rows, or null when it needs nothing. */
export const boardHandoffs = (statuses: readonly ProjectStatus[]) => {
  const agents = handoffAgents(statuses);
  if (!agents.size) return null;
  const ids = new Set<string>(statuses.map((status) => status.id));
  // A verified assignment counts only for its own row or its own agent, not for its manager's.
  return {
    agents,
    verified: (target: string, assignment: string) => agents.has(target) || ids.has(assignment),
  };
};

export function handoffStatus(status: ProjectStatus, rows: readonly Handoff[]): ProjectStatus {
  if (!followsHandoffs(status)) return status;
  const linked = rows.filter(
    (row) =>
      status.agents?.includes(row.target) ||
      (row.manager !== row.coordinator && status.agents?.includes(row.manager)),
  );
  const exact = linked.filter((row) => row.assignment === status.id);
  const direct = linked.filter((row) => status.agents?.includes(row.target));
  const candidates = exact.length ? exact : linked;
  const current = exact.length ? exact : direct.length ? direct : linked;
  const active = current.filter((row) => row.state !== "verified");
  const singleAssignment = new Set(active.map((row) => row.assignment)).size === 1;
  const blocked = singleAssignment
    ? active.find((row) => row.held || row.state === "blocked" || row.reason)
    : undefined;
  // A blocked manager can have an independently running child. Only an
  // aggregate may reflect that activity, and a hold still takes precedence.
  const aggregateManager =
    !exact.length && blocked && !active.some((row) => row.held) ? blocked.target : undefined;
  if (
    candidates.some(
      (row) =>
        (!blocked ||
          (row.manager === aggregateManager &&
            row.target !== aggregateManager &&
            row.assignment !== blocked.assignment)) &&
        !row.held &&
        !row.reason &&
        row.state !== "verified" &&
        row.state !== "blocked" &&
        (row.running || (row.state === "working" && !row.completed)),
    )
  )
    return { ...status, kind: "in-progress", state: statusStateForKind("in-progress") };
  if (!singleAssignment) return status;
  const blocker = blocked?.held
    ? "Work is on hold"
    : (blocked?.reason ?? (blocked ? "Work is blocked" : null));
  const kind = blocker ? "waiting" : "queued";
  return {
    ...status,
    kind,
    state: statusStateForKind(kind),
    ...(blocker ? { waitingOn: blocker } : {}),
  };
}
