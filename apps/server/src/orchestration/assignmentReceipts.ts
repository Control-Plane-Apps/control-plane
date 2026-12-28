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
import * as Option from "effect/Option";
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

/** Messages or receipts per statement. Each one can need several pages that are not in memory. */
const MESSAGES_PER_READ = 150;

type ReceiptKey = Pick<
  Assignment,
  "managerId" | "targetId" | "requestId" | "version" | "assignmentId"
>;

interface AssignmentReceipt {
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
}

const receiptColumns = (sql: SqlClient.SqlClient) => sql`q.key AS lookup,
  json_extract(a.payload_json,'$.scopeVersion') AS version,
  json_extract(a.payload_json,'$.assignmentId') AS assignment,
  json_extract(a.payload_json,'$.managerId') AS owner,
  a.created_at AS at,a.thread_id AS manager,json_extract(a.payload_json,'$.target') AS target,
  json_extract(a.payload_json,'$.requestId') AS request,json_extract(a.payload_json,'$.revision') AS revision,
  json_extract(a.payload_json,'$.state') AS state,json_extract(a.payload_json,'$.evidence') AS evidence`;

// IDs go on with a comma, and "-" is the next character.
const receiptRange = (q: ReceiptKey, journalId: string) => {
  const prefix = receiptIdPrefix(q.managerId, q.targetId, q.requestId);
  return [prefix + ",", prefix + "-", journalId];
};

/** Whether a receipt speaks for this scope of the request, under its current owner. */
const speaksFor = (a: AssignmentReceipt, q: ReceiptKey, journalId: string) =>
  a.version === q.version &&
  a.assignment === q.assignmentId &&
  (a.owner === q.managerId || (!a.owner && q.version === 1 && journalId === q.managerId)) &&
  a.manager === journalId &&
  a.target === q.targetId &&
  a.request === q.requestId;

/** A closed assignment: the newest receipt of its current request is one of these. */
export interface ClosedAssignment {
  readonly state: "verified" | "not-needed";
  readonly target: string;
  readonly assignment: string;
}

/**
 * The requests that are closed, by position. It reads one receipt per request, the one with the
 * highest revision in its ID. Anything unexpected about that receipt leaves the request out, so
 * the full read decides.
 */
const readClosed = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: ProjectId,
  requests: readonly ReceiptKey[],
  journalOf: (q: ReceiptKey) => string,
  pause: Effect.Effect<void> | null,
) {
  const closed = new Map<number, ClosedAssignment>();
  const size = pause ? MESSAGES_PER_READ : requests.length;
  for (let start = 0; start < requests.length; start += size) {
    if (pause && start) yield* pause;
    const page = requests.slice(start, start + size);
    // 23 is where the JSON in an ID starts. The inner read needs only the primary key's index.
    for (const a of yield* sql<AssignmentReceipt & { id: string }>`
      SELECT a.activity_id AS id,${receiptColumns(sql)}
      FROM json_each(${encodeId(page.map((q) => receiptRange(q, journalOf(q))))}) q
      CROSS JOIN projection_thread_activities a ON a.activity_id=(
        SELECT b.activity_id FROM projection_thread_activities b
        WHERE b.activity_id>json_extract(q.value,'$[0]') AND b.activity_id<json_extract(q.value,'$[1]')
        ORDER BY CASE WHEN json_valid(substr(b.activity_id,23))
          THEN json_extract(substr(b.activity_id,23),'$[#-1]') ELSE 9e999 END DESC,b.rowid LIMIT 1)
        AND +a.kind='agent.assignment.receipt'
      CROSS JOIN projection_threads t ON t.thread_id=a.thread_id AND t.project_id=${project}
      WHERE CASE WHEN json_valid(a.payload_json) THEN json_extract(a.payload_json,'$.state') END IN ('verified','not-needed')`) {
      const q = page[a.lookup]!;
      if (a.id.endsWith(`,${a.revision}]`) && speaksFor(a, q, journalOf(q)))
        closed.set(start + a.lookup, {
          state: a.state as ClosedAssignment["state"],
          target: q.targetId,
          assignment: q.assignmentId,
        });
    }
  }
  return closed;
});

const inTransaction = (sql: SqlClient.SqlClient) =>
  Effect.map(Effect.serviceOption(sql.transactionService), Option.isSome);

/** Reads each item in turn, letting other requests in between them outside a transaction. */
export const readEach = <T, A, E, R>(
  sql: SqlClient.SqlClient,
  items: readonly T[],
  read: (item: T) => Effect.Effect<A, E, R>,
) =>
  Effect.flatMap(inTransaction(sql), (held) =>
    Effect.forEach(items, (item, index) =>
      index && !held ? Effect.andThen(Effect.yieldNow, read(item)) : read(item),
    ),
  );

/**
 * Runs a long read in pieces, with `pause` letting other requests in between them. A write
 * during a pause could mix two states, so the read then runs again without pausing, from
 * pages that are now in memory. Inside a transaction it never pauses.
 */
export const readInPieces = <A, E, R>(
  sql: SqlClient.SqlClient,
  read: (pause: Effect.Effect<void> | null) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    if (yield* inTransaction(sql)) return yield* read(null);
    // Counts writes on this connection and commits on any other.
    const writes = sql<{
      n: number;
    }>`SELECT total_changes()+data_version AS n FROM pragma_data_version`;
    const [before] = yield* writes;
    const result = yield* read(Effect.yieldNow);
    const [after] = yield* writes;
    return before!.n === after!.n ? result : yield* read(null);
  });

// Ordinary managed requests already have durable delivery IDs. Recording them
// as grants would make them eligible for dispatch and prevent Project moves.
// With `request`, it reads only the assignments whose current request can be that one.
export const assignmentEvidence = (
  sql: SqlClient.SqlClient,
  project: ProjectId,
  viewer: ThreadId,
  records: readonly RemoteAgentRecord[],
  recovery = false,
  request?: string,
) =>
  readInPieces(sql, (pause) =>
    Effect.gen(function* () {
      // A local request's ID is its message's ID. A linked agent's messages are elsewhere.
      const [message] =
        request === undefined
          ? []
          : yield* sql<{
              thread: string;
            }>`SELECT thread_id AS thread FROM projection_thread_messages WHERE message_id=${request}`;
      const linked = new Set(records.map((r) => r.threadId));
      return yield* readAssignments(sql, project, viewer, records, {
        recovery,
        pause,
        wanted: (target) =>
          request === undefined || target === message?.thread || linked.has(target),
      });
    }),
  );

interface AssignmentRead {
  readonly recovery: boolean;
  readonly pause: Effect.Effect<void> | null;
  /** Leaves out requests by target and manager before their history is read. */
  readonly wanted: (target: string, manager: string) => boolean;
  /**
   * Which closed assignments the caller has no use for. They are left out before their
   * history is read. A few still come back, when closing them takes the full read to see.
   */
  readonly unneeded?: (closed: ClosedAssignment) => boolean;
  /** Leaves out agents that are settled, archived, deleted or lost, or whose manager is. */
  readonly activeOnly?: boolean | undefined;
}

export const readAssignments = (
  sql: SqlClient.SqlClient,
  project: ProjectId,
  viewer: ThreadId,
  records: readonly RemoteAgentRecord[],
  { recovery, pause, wanted, unneeded, activeOnly = false }: AssignmentRead,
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
    // Rows of an ID that is both here and linked depend on each other, so those are never left out.
    const known = new Set(records.map((r) => r.threadId));
    const workers = (yield* sql<{ id: ThreadId; manager: ThreadId; away: number }>`
      SELECT w.thread_id AS id,w.created_by_thread_id AS manager,
        (w.deleted_at IS NOT NULL OR w.archived_at IS NOT NULL OR w.settled_at IS NOT NULL OR w.settled_override='settled'
          OR s.deleted_at IS NOT NULL OR s.archived_at IS NOT NULL OR s.settled_at IS NOT NULL OR s.settled_override='settled') IS TRUE AS away
      FROM projection_threads w LEFT JOIN projection_threads s ON s.thread_id=w.created_by_thread_id AND s.project_id=w.project_id
      WHERE w.project_id=${project} AND w.created_by_thread_id IS NOT NULL
      ORDER BY w.deleted_at,w.created_at,w.rowid`).filter(
      (w) => wanted(w.id, w.manager) && !(activeOnly && w.away && !known.has(w.id)),
    );
    // Only the first message and requests from the manager can make an assignment. This index
    // holds what tells them apart, so no message is read here.
    const found = workers.length
      ? (yield* sql<{ place: number; messages: number; openings: number; opening: string | null }>`
      SELECT k.key AS place,count(*) AS messages,sum(v.message_id GLOB 'cp-agent-message:*') AS openings,
        max(CASE WHEN v.message_id GLOB 'cp-agent-message:*' AND json_extract(v.source_json,'$.replyTo')=json_extract(k.value,'$[1]')
          THEN v.message_id END) AS opening
      FROM json_each(${encodeId(workers.map((w) => [w.id, w.manager]))}) k
      CROSS JOIN projection_thread_messages v INDEXED BY idx_projection_thread_messages_user_requests
        ON v.thread_id=json_extract(k.value,'$[0]') AND v.role='user'
        AND (v.message_id GLOB 'cp-agent-message:*' OR json_extract(v.source_json,'$.replyTo')=json_extract(k.value,'$[1]'))
      GROUP BY k.key ORDER BY k.key`)
          .filter((row) => row.openings)
          .map((row) => ({ ...row, ...workers[row.place]! }))
      : [];
    const skipped = new Set<string>();
    if (unneeded) {
      // One first message that asks for a result makes at most one assignment. Without another
      // request from the manager, its current request is that message, at version 1.
      const single = found.filter((w) => w.openings === 1 && w.opening && !known.has(w.id));
      const keyOf = (w: (typeof single)[number], requestId: string, version: number) => ({
        managerId: w.manager,
        targetId: w.id,
        assignmentId: w.opening!,
        requestId,
        version,
      });
      const current: ReceiptKey[] = single
        .filter((w) => w.messages === 1)
        .map((w) => keyOf(w, w.opening!, 1));
      // Otherwise its follow-ups count. Only their source tells them from other requests, so
      // look only where the worker has a receipt at all.
      const several = single.filter((w) => w.messages > 1);
      const pages: (typeof several)[] = [];
      let size = 0;
      for (const w of several) {
        if (!pages.length || (pause && size + w.messages > MESSAGES_PER_READ)) {
          pages.push([]);
          size = 0;
        }
        pages.at(-1)!.push(w);
        size += w.messages;
      }
      for (const page of pages) {
        if (pause && page !== pages[0]) yield* pause;
        const keys = page.map((w) => {
          const prefix = "cp-assignment-receipt:" + encodeId([w.manager, w.id]).slice(0, -1);
          return [w.id, w.manager, prefix + ",", prefix + "-"];
        });
        for (const row of yield* sql<{ place: number; version: number; request: string }>`
          SELECT f.place,f.version,m.message_id AS request FROM (
            SELECT k.key AS place,count(*) AS version,max(v.rowid) AS latest
            FROM json_each(${encodeId(keys)}) k
            CROSS JOIN projection_thread_messages v INDEXED BY idx_projection_thread_messages_user_requests
              ON v.thread_id=json_extract(k.value,'$[0]') AND v.role='user'
            WHERE EXISTS(SELECT 1 FROM projection_thread_activities a
                WHERE a.activity_id>json_extract(k.value,'$[2]') AND a.activity_id<json_extract(k.value,'$[3]'))
              AND CASE WHEN v.message_id GLOB 'cp-agent-message:*' THEN 1
                WHEN json_extract(v.source_json,'$.replyTo')=json_extract(k.value,'$[1]')
                THEN json_extract(v.source_json,'$.threadId')=json_extract(k.value,'$[1]')
                  AND json_extract(v.source_json,'$.assignmentFollowUp')=1 END
            GROUP BY k.key) f
          CROSS JOIN projection_thread_messages m ON m.rowid=f.latest`)
          current.push(keyOf(page[row.place]!, row.request, row.version));
      }
      if (pause && pages.length) yield* pause;
      const closed = yield* readClosed(
        sql,
        project,
        current,
        (q) => (home && placed.includes(q.managerId) ? home.coordinator : q.managerId),
        pause,
      );
      for (const item of closed.values()) if (unneeded(item)) skipped.add(item.target);
    }
    const read = new Set<string>();
    const managers = new Set<string>();
    const batches: string[][] = [];
    const limit = pause ? MESSAGES_PER_READ : Infinity;
    let size = 0;
    for (const w of found) {
      if (skipped.has(w.id)) continue;
      if (!batches.length || size + w.messages > limit) {
        batches.push([]);
        size = 0;
      }
      batches.at(-1)!.push(w.id);
      read.add(w.id);
      managers.add(w.manager);
      size += w.messages;
    }
    // A manager's stops apply to all of its workers, so read them once instead of per batch.
    const stops = managers.size
      ? new Map(
          (yield* sql<{ id: string; at: string }>`
      SELECT e.stream_id AS id,max(e.occurred_at) AS at
      FROM json_each(${encodeId([...managers])}) k CROSS JOIN orchestration_events e ON e.stream_id=k.value
        AND e.aggregate_kind='thread' AND e.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested')
      GROUP BY e.stream_id`).map((row) => [row.id, row.at]),
        )
      : new Map<string, string>();
    const local: Assignment[] = [];
    for (const batch of batches) {
      if (pause && batch !== batches[0]) yield* pause;
      const ids = encodeId(batch);
      // source_json is stored after the message text, so every look at it can cost several
      // pages. "asks" is the only pass over a worker's requests. CROSS JOIN keeps SQLite on this order.
      local.push(
        ...(yield* sql<Assignment>`
    WITH work AS MATERIALIZED (
      SELECT k.key AS place,w.thread_id AS worker,w.created_by_thread_id AS manager,
        CASE WHEN w.deleted_at IS NOT NULL OR w.archived_at IS NOT NULL OR s.deleted_at IS NOT NULL OR s.archived_at IS NOT NULL THEN 'Owner unavailable'
          WHEN w.settled_at IS NOT NULL OR w.settled_override='settled' OR s.settled_at IS NOT NULL OR s.settled_override='settled' THEN 'Owner settled before verification' END AS reason,
        CASE WHEN w.pending_approval_count>0 OR w.pending_user_input_count>0 OR s.pending_approval_count>0 OR s.pending_user_input_count>0 THEN 'Waiting for input' END AS hold
      FROM json_each(${ids}) k CROSS JOIN projection_threads w ON w.thread_id=k.value
      CROSS JOIN projection_projects p ON p.project_id=w.project_id
      LEFT JOIN projection_threads s ON s.thread_id=w.created_by_thread_id AND s.project_id=w.project_id
      WHERE w.project_id=${project} AND (${recovery ? 1 : 0}=1
        OR w.deleted_at IS NULL AND w.archived_at IS NULL AND (${viewer}=w.created_by_thread_id OR (w.settled_at IS NULL AND w.settled_override IS NOT 'settled'))
        AND s.deleted_at IS NULL AND s.archived_at IS NULL AND s.settled_at IS NULL AND s.settled_override IS NOT 'settled')
        AND ((s.thread_id IS NULL AND w.created_by_thread_id IN (SELECT value FROM json_each(${encodeId(placed)}))) OR s.pinned_at IS NOT NULL OR w.created_by_thread_id=json_extract(p.assistant_json,'$.coordinatorThreadId'))
        AND ${viewer} IN (w.thread_id,w.created_by_thread_id,json_extract(p.assistant_json,'$.coordinatorThreadId'))
    ), asks AS (
      SELECT work.*,v.rowid AS id,v.message_id GLOB 'cp-agent-message:*' AS opens,
        (json_extract(v.source_json,'$.replyTo')=manager) IS TRUE AS asked,
        (json_extract(v.source_json,'$.assignmentFollowUp')=1) IS TRUE AS follows,
        json_extract(v.source_json,'$.assignmentContext') IS NOT NULL AS scoped
      FROM work CROSS JOIN projection_thread_messages v INDEXED BY idx_projection_thread_messages_user_requests
        ON v.thread_id=worker AND v.role='user'
        AND (v.message_id GLOB 'cp-agent-message:*' OR json_extract(v.source_json,'$.replyTo')=manager)
      WHERE json_extract(v.source_json,'$.threadId')=manager
    ), totals AS (
      SELECT *,sum(asked AND follows) OVER thread AS followUps,
        max(CASE WHEN asked AND follows THEN id END) OVER thread AS lastFollowUp,
        max(CASE WHEN asked AND follows AND scoped THEN id END) OVER thread AS lastScope
      FROM asks WINDOW thread AS (PARTITION BY place)
    ), picked AS MATERIALIZED (
      SELECT place,worker,manager,reason,hold,id AS firstId,followUps+(asked AND NOT follows) AS version,
        max(ifnull(lastFollowUp,0),iif(asked,id,0)) AS latestId,
        max(ifnull(lastScope,0),iif(asked AND scoped,id,0)) AS scopeId
      FROM totals WHERE opens
    ), turns AS MATERIALIZED (
      SELECT w.firstId AS turnsOf,max(v.state='completed' AND v.turn_id IS NOT NULL) AS completed,
        max(v.state='running' AND v.turn_id IS NOT NULL) AS running,max(v.state IN ('error','failed','interrupted')) AS failed
      FROM picked w CROSS JOIN projection_thread_messages m ON m.rowid=w.latestId
      CROSS JOIN projection_turns v ON v.thread_id=w.worker AND v.pending_message_id=m.message_id
      GROUP BY w.firstId
    )
    SELECT m.created_at AS since,first.text AS originalAction,w.version AS version,
      CASE WHEN w.scopeId=w.latestId THEN json_extract(scope.source_json,'$.assignmentContext')
        ELSE json_set(json_extract(scope.source_json,'$.assignmentContext'),'$.nextAction',m.text) END AS context,
      CASE WHEN w.reason IS NOT NULL THEN w.reason
        WHEN EXISTS(SELECT 1 FROM projection_thread_activities a WHERE a.thread_id=w.worker AND a.kind='provider.turn.start.failed'
          AND json_extract(a.payload_json,'$.requestId')=m.message_id) THEN 'Provider failed to start'
        WHEN t.failed THEN 'Owner turn failed'
        END AS reason,
      ifnull(t.completed,0) AS completed,
      m.message_id AS requestId,first.message_id AS assignmentId,w.manager AS managerId,
      w.worker AS targetId,m.text AS action,json_extract(first.source_json,'$.requiredModel') AS model,
      ifnull(t.running,0) AS running,
      ifnull(t.running OR t.completed,0) AS delivered,
      w.hold AS hold,
      CASE WHEN EXISTS(SELECT 1 FROM orchestration_events e WHERE e.stream_id=w.worker AND e.aggregate_kind='thread'
        AND e.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested') AND e.occurred_at>=m.created_at)
        THEN 'Stopped' END AS stopped
    FROM picked w CROSS JOIN projection_thread_messages first ON first.rowid=w.firstId
    CROSS JOIN projection_thread_messages m ON m.rowid=w.latestId AND json_extract(m.source_json,'$.kind')='agent'
    LEFT JOIN projection_thread_messages scope ON scope.rowid=w.scopeId
    LEFT JOIN turns t ON t.turnsOf=w.firstId
    WHERE (${recovery ? 1 : 0}=0 OR json_extract(first.source_json,'$.assignmentVersion')=1 OR m.message_id<>first.message_id)
      AND NOT EXISTS(SELECT 1 FROM manager_phases q WHERE q.project_id=${project} AND q.request_id=m.message_id)
    ORDER BY w.place,first.message_id`),
      );
    }
    for (const row of local)
      if ((stops.get(row.managerId) ?? "") >= row.since) row.stopped = "Stopped";
    if (pause && batches.length > 1) yield* pause;
    const linked = records.filter(
      (r) =>
        read.has(r.threadId) ||
        (wanted(r.threadId, r.creatorThreadId) &&
          !(
            activeOnly &&
            (r.state === "settled" || r.state === "lost") &&
            known.size === records.length
          )),
    );
    let requests = [...local];
    for (const row of local)
      if (home && placed.includes(row.managerId)) journal.set(row.targetId, home.coordinator);
    for (const r of linked) {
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
    const journalOf = (q: ReceiptKey) => journal.get(q.targetId) ?? q.managerId;
    if (unneeded && requests.length > local.length) {
      const closed = yield* readClosed(
        sql,
        project,
        requests.slice(local.length),
        journalOf,
        pause,
      );
      requests = requests.filter((_, index) => {
        const item = closed.get(index - local.length);
        return !item || !unneeded(item);
      });
    }
    if (!requests.length) return [];
    // This runs on most Project reads and covers every request the Project ever made, so
    // look each one up by ID. Comparing them all with every receipt froze the server.
    // The unary plus keeps SQLite on the ID, since a coordinator's journal can hold most of a
    // Project's receipts.
    const lookups = requests.map((q) => receiptRange(q, journalOf(q)));
    const reports = yield* sql<AssignmentReceipt>`
    SELECT ${receiptColumns(sql)}
    FROM json_each(${encodeId(lookups)}) q CROSS JOIN projection_thread_activities a
      ON a.activity_id>json_extract(q.value,'$[0]') AND a.activity_id<json_extract(q.value,'$[1]')
      AND +a.thread_id=json_extract(q.value,'$[2]') AND +a.kind='agent.assignment.receipt'
    CROSS JOIN projection_threads t ON t.thread_id=a.thread_id AND t.project_id=${project}
    ORDER BY revision DESC,a.rowid`;
    const histories = Map.groupBy(reports, (a) => a.lookup);
    return requests.map((q, index) => {
      const journalId = journalOf(q);
      const history = (histories.get(index) ?? []).filter((a) => speaksFor(a, q, journalId));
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
    const rows = (yield* assignmentEvidence(
      sql,
      project,
      viewer,
      records,
      false,
      input.requestId,
    )).filter((q) => q.requestId === input.requestId);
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
