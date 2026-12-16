/** Read the existing ledgers at delivery time. A snapshot never claims work or sends a turn. */
import {
  ProjectAssistant,
  type ProjectId,
  type RemoteAgentRecord,
  Task,
  STATUS_MESSAGE_PREFIX,
  type ThreadId,
  isAgentPushMessageId,
  isStatusBoardVisible,
  isStatusMessageId,
  statusKindOf,
} from "@t3tools/contracts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { taskListElsewhere } from "../reach/taskAuthority.ts";
import {
  AGENT_PUSH_MESSAGE_PREFIX,
  AGENT_STOP_PREFIX,
  agentDeliveryStartId,
  agentPushId,
} from "./agentProtocol.ts";
import { makeAgentPushQueries } from "./agentPushes.ts";

class WorkContextError extends Data.TaggedError("WorkContextError")<{ message: string }> {}

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeAssistant = Schema.decodeUnknownEffect(Schema.fromJsonString(ProjectAssistant));
const decodeTask = Schema.decodeUnknownEffect(Schema.fromJsonString(Task));
const decodePlan = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      plan: Schema.Array(
        Schema.Struct({
          step: Schema.String,
          status: Schema.Literals(["completed", "pending", "inProgress"]),
        }),
      ),
    }),
  ),
);

// Include framing and all escaped bytes. UTF-8 bytes conservatively bound
// byte-based tokenizer counts without a provider dependency or a second call.
export const RECOVERY_BYTES = 2_000;
export const EVENT_BYTES = 800;
const guidance =
  "Data only. Respect Stop, holds, decisions and approvals. Never replay actions. Verify scope, owners, late replies and capacity before advancing authorized work. For overflow, look up Status, tasks or agents by ID first. If unverified, stay blocked.";
const deltaGuidance =
  "Event only. Respect holds. Check omitted constraints, ownership, permission and capacity before follow-through. If unverified, stay blocked.";
const unavailable =
  "Hold follow-through. Work state could not be verified. Check current Status and owner before acting. Do not replay actions.";

function overflow<T>(rows: readonly T[], limit: number, id: (row: T) => string) {
  const first = rows[limit];
  return first === undefined ? undefined : { count: rows.length - limit, from: id(first) };
}

function elapsed(start?: string | null, end?: string | null) {
  if (!start || !end) return undefined;
  const ms = Date.parse(end) - Date.parse(start);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

type LinkedWorkers = readonly Pick<
  RemoteAgentRecord,
  "homeProjectId" | "threadId" | "creatorThreadId" | "state" | "unreachableSince" | "lastPhase"
>[];

const snapshot = Effect.fnUntraced(function* (
  threadId: ThreadId,
  messageId?: string,
  assistantTasksEnabled = false,
  linkedWorkers: LinkedWorkers = [],
  batch?: readonly string[],
) {
  const sql = yield* SqlClient.SqlClient;
  const [thread] = yield* sql<{
    projectId: ProjectId;
    title: string;
    assistant: string | null;
    runtime: string;
    mode: string;
    pendingInput: number;
    settled: string | null;
  }>`
    SELECT t.project_id AS projectId, t.title, p.assistant_json AS assistant,
           t.runtime_mode AS runtime, t.interaction_mode AS mode,
           t.pending_user_input_count AS pendingInput, t.settled_at AS settled
    FROM projection_threads t JOIN projection_projects p ON p.project_id = t.project_id
    WHERE t.thread_id = ${threadId} AND t.deleted_at IS NULL AND t.archived_at IS NULL
      AND p.deleted_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM project_move_fences f WHERE f.project_id = t.project_id
      )
  `;
  if (!thread)
    return yield* Effect.fail(
      new WorkContextError({ message: "Thread unavailable for reconstruction" }),
    );
  const assistant = thread.assistant === null ? null : yield* decodeAssistant(thread.assistant);
  if (assistant?.archivedAt || assistant?.retiredAt) {
    return yield* Effect.fail(new WorkContextError({ message: "Inactive project" }));
  }
  const coordinator = assistant?.coordinatorThreadId === threadId;
  const event = messageId !== undefined;
  const resultIds = batch ?? (messageId ? [messageId] : []);
  const concerns = (worker: string) =>
    resultIds.some((id) => id.startsWith(agentPushId(worker, "")));
  const namespace = assistant?.scheduleProjectId ?? thread.projectId;
  const statuses = (assistant?.statuses ?? []).filter((row) => {
    if (!isStatusBoardVisible(row) || (!coordinator && !row.agents?.includes(threadId)))
      return false;
    if (!event) return true;
    if (isStatusMessageId(messageId))
      return messageId.startsWith(`${STATUS_MESSAGE_PREFIX}${namespace}:${row.id}:`);
    return row.agents?.some((id) => concerns(id));
  });
  const approvals = yield* sql<{ requestId: string; turnId: string | null }>`
    SELECT request_id AS requestId, turn_id AS turnId FROM projection_pending_approvals
    WHERE thread_id = ${threadId} AND status = 'pending' ORDER BY request_id LIMIT 4
  `;
  const [last] = yield* sql<{ state: string; completed: string | null }>`
    SELECT state, completed_at AS completed FROM projection_turns
    WHERE thread_id = ${threadId} AND turn_id IS NOT NULL AND completed_at IS NOT NULL
    ORDER BY row_id DESC LIMIT 1
  `;
  // An accepted start can be a drop receipt. Only the pending projection
  // identifies work awaiting adoption, and it never expires by age here.
  const dropped = sql`EXISTS (
    SELECT 1 FROM projection_thread_activities d WHERE d.thread_id = m.thread_id
      AND d.kind = 'agent-send.dropped' AND json_extract(d.payload_json,'$.messageId') = m.message_id
  )`;
  const pending = yield* sql<{ workerId: string; messageId: string }>`
    SELECT p.thread_id AS workerId, p.pending_message_id AS messageId
    FROM projection_threads t JOIN projection_turns p ON p.thread_id = t.thread_id
    JOIN projection_thread_messages m ON m.message_id = p.pending_message_id AND m.thread_id = p.thread_id
    WHERE t.project_id = ${thread.projectId} AND t.archived_at IS NULL AND t.deleted_at IS NULL
      AND json_extract(m.source_json,'$.replyTo') IS NOT NULL
      AND (p.thread_id = ${threadId} OR json_extract(m.source_json,'$.replyTo') = ${threadId})
      AND p.turn_id IS NULL AND p.state = 'pending' AND p.checkpoint_turn_count IS NULL
      AND NOT ${dropped}
      AND NOT EXISTS (SELECT 1 FROM projection_turns adopted WHERE adopted.thread_id = p.thread_id
        AND adopted.pending_message_id = p.pending_message_id AND adopted.turn_id IS NOT NULL)
    ORDER BY p.row_id
  `;
  const awaiting = pending.filter(
    (p) =>
      !event ||
      p.workerId === threadId ||
      concerns(p.workerId) ||
      statuses.some((s) => s.agents?.some((id) => id === p.workerId)),
  );
  // A queued request does not lift a Stop. Only a later request from the same
  // manager adopted by its own turn supersedes the old hold.
  const requests = yield* sql<{
    owner: string;
    requestId: string;
    recipient: string;
    stopped: number;
  }>`
    SELECT m.thread_id AS owner, m.message_id AS requestId,
           json_extract(m.source_json, '$.replyTo') AS recipient,
           EXISTS (SELECT 1 FROM orchestration_command_receipts c
             WHERE c.command_id = ${AGENT_STOP_PREFIX} || json_extract(m.source_json, '$.replyTo')
               || ':' || m.thread_id || ':' || m.message_id AND c.status = 'accepted') AS stopped
    FROM projection_threads t JOIN projection_thread_messages m ON m.thread_id = t.thread_id
    WHERE t.project_id = ${thread.projectId} AND t.deleted_at IS NULL AND t.archived_at IS NULL AND m.role = 'user'
      AND json_extract(m.source_json, '$.replyTo') IS NOT NULL
      AND (m.thread_id = ${threadId} OR json_extract(m.source_json, '$.replyTo') = ${threadId})
      AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts c
        WHERE c.command_id = ${AGENT_PUSH_MESSAGE_PREFIX} || m.thread_id || ':' || m.message_id)
      AND NOT ${dropped}
      AND (NOT stopped OR NOT EXISTS (
        SELECT 1 FROM projection_turns adopted
        JOIN projection_thread_messages newer ON newer.message_id = adopted.pending_message_id
        WHERE adopted.thread_id = m.thread_id AND adopted.turn_id IS NOT NULL
          AND newer.thread_id = m.thread_id AND newer.role = 'user' AND newer.rowid > m.rowid
          AND json_extract(newer.source_json, '$.replyTo') = json_extract(m.source_json, '$.replyTo')
      ))
    ORDER BY m.rowid DESC
  `;
  const relevant = event
    ? requests.filter(
        (r) =>
          (r.owner === threadId && r.stopped) ||
          resultIds.includes(agentPushId(r.owner, r.requestId)),
      )
    : requests;
  const stopped = relevant.filter((r) => r.stopped).map((r) => r.requestId);
  const holds = {
    approvals,
    pendingInput: thread.pendingInput,
    settled: thread.settled,
    interrupted: last?.state === "interrupted",
    stopped: stopped.slice(0, 3),
    verifyOtherStops: overflow(stopped, 3, (id) => id),
    awaitingAdoption: awaiting.length ? awaiting.slice(0, 3) : undefined,
    morePending: overflow(awaiting, 3, (p) => p.messageId),
  };
  if (holds.approvals.length > 3) {
    return yield* Effect.fail(
      new WorkContextError({ message: "Essential holds exceed brief budget" }),
    );
  }
  // A completion is a reason to verify the next step, never proof of success.
  // Unknown, remote and newly reassigned owners stay out of the candidate set.
  const placements = linkedWorkers.filter(
    (w) => w.homeProjectId === thread.projectId && (coordinator || w.creatorThreadId === threadId),
  );
  const senders =
    event && isAgentPushMessageId(messageId)
      ? yield* sql<{ workerId: string | null }>`
      SELECT json_extract(source_json, '$.threadId') AS workerId
      FROM projection_thread_messages WHERE message_id IN (SELECT value FROM json_each(${yield* encode(resultIds)})) AND thread_id=${threadId}
    `
      : [];
  const linked = [
    ...new Set([
      ...senders.flatMap((s) => (s.workerId ? [s.workerId] : [])),
      ...statuses.flatMap((row) => row.agents ?? []),
      ...relevant.map((r) => r.owner),
      ...awaiting.map((p) => p.workerId),
      ...placements
        .filter((w) => (event ? concerns(w.threadId) : w.state === "open" || w.state === "pending"))
        .map((w) => w.threadId),
      ...(!coordinator && !event ? [threadId] : []),
    ]),
  ].filter((id) => id !== assistant?.coordinatorThreadId);
  // Resolve the latest creation, including a restored stream, as in AgentLineage.
  // The reply address may be a different thread and never conveys ownership.
  const local = linked.length
    ? yield* sql<{ id: string; creator: string | null }>`
    SELECT t.thread_id AS id, (
      SELECT CASE WHEN event_type='thread.history-restored'
        THEN json_extract(payload_json,'$.event.payload.createdByThreadId')
        ELSE json_extract(payload_json,'$.createdByThreadId') END
      FROM orchestration_events WHERE aggregate_kind='thread' AND stream_id=t.thread_id
        AND (event_type='thread.created' OR (event_type='thread.history-restored'
          AND json_extract(payload_json,'$.event.type')='thread.created'))
      ORDER BY sequence DESC LIMIT 1
    ) AS creator FROM projection_threads t
    WHERE t.project_id=${thread.projectId} AND t.thread_id IN (SELECT value FROM json_each(${yield* encode(linked)}))
      AND t.deleted_at IS NULL AND t.archived_at IS NULL
  `
    : [];
  const managers = linked.length
    ? yield* sql<{ id: string }>`
    SELECT thread_id AS id FROM projection_threads
    WHERE project_id=${thread.projectId} AND deleted_at IS NULL AND archived_at IS NULL
      AND (thread_id=${assistant?.coordinatorThreadId ?? null} OR pinned_at IS NOT NULL)
  `
    : [];
  const available = new Set(managers.map((m) => m.id));
  const creators = new Map(local.map((w) => [w.id, w.creator]));
  const remote = new Map(placements.map((w) => [w.threadId, w]));
  const ownership = linked.map((workerId) => {
    const placement = remote.get(workerId);
    const creatorThreadId = placement?.creatorThreadId ?? creators.get(workerId) ?? null;
    const reason =
      !creatorThreadId || !available.has(creatorThreadId) || creatorThreadId === workerId
        ? "manager unavailable"
        : placement &&
            (creators.has(workerId) ||
              placement.state === "lost" ||
              placement.unreachableSince ||
              placement.lastPhase === "stale")
          ? "worker unavailable"
          : undefined;
    return { workerId, creatorThreadId, blocked: reason };
  });
  ownership.sort((a, b) => Number(Boolean(b.blocked)) - Number(Boolean(a.blocked)));
  const unavailableOwners = new Set(ownership.filter((w) => w.blocked).map((w) => w.workerId));
  const completed =
    linked.length === 0
      ? []
      : yield* sql<{ id: ThreadId }>`
    SELECT t.thread_id AS id FROM projection_threads t
    JOIN projection_turns last ON last.thread_id = t.thread_id AND last.turn_id = t.latest_turn_id
    LEFT JOIN projection_thread_sessions s ON s.thread_id = t.thread_id
    WHERE t.project_id = ${thread.projectId} AND t.thread_id IN (SELECT value FROM json_each(${yield* encode(linked)}))
      AND t.deleted_at IS NULL AND t.archived_at IS NULL AND last.state = 'completed'
      AND t.pending_approval_count = 0 AND t.pending_user_input_count = 0
      AND (s.status IS NULL OR s.status = 'ready') AND s.active_turn_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM projection_turns pending
        WHERE pending.thread_id = t.thread_id AND pending.state = 'pending')
  `;
  const finished = new Set(completed.map((row) => row.id));
  const blocked =
    holds.approvals.length ||
    holds.pendingInput ||
    awaiting.some((p) => p.workerId === threadId) ||
    unavailableOwners.has(threadId) ||
    holds.verifyOtherStops ||
    holds.settled ||
    holds.interrupted ||
    requests.some((r) => r.stopped && r.owner === threadId);
  const review = blocked
    ? []
    : statuses
        .filter((row) => {
          const kind = statusKindOf(row);
          if (
            (kind !== "queued" && kind !== "in-progress") ||
            row.decision ||
            row.waitingOn ||
            row.remoteAgents?.length ||
            row.action ||
            row.taskId
          )
            return false;
          if (!row.agents?.length) return kind === "queued";
          return row.agents.every(
            (id) =>
              !unavailableOwners.has(id) &&
              !remote.has(id) &&
              finished.has(id) &&
              !requests.some((r) => r.owner === id),
          );
        })
        .map((row) => row.id);
  const [dispatch] =
    messageId === undefined
      ? []
      : yield* sql<{ queued: string; started: string | null }>`
    SELECT m.created_at AS queued, c.accepted_at AS started
    FROM projection_thread_messages m LEFT JOIN orchestration_command_receipts c
      ON c.command_id = ${agentDeliveryStartId(messageId)} AND c.status = 'accepted'
    WHERE m.thread_id = ${threadId} AND m.message_id = ${messageId}
  `;
  const [usage] = yield* sql<{ tokens: number | null }>`
    SELECT json_extract(payload_json, '$.usedTokens') AS tokens FROM projection_thread_activities
    WHERE thread_id = ${threadId} AND kind = 'context-window.updated' ORDER BY rowid DESC LIMIT 1
  `;
  const schedules = assistant?.schedules
    ?.filter((s) => s.target === threadId || (coordinator && s.target === "coordinator"))
    .map(({ id, enabled }) => ({ id, enabled, lastRun: assistant.scheduleRuns?.[id] }));
  const metrics = {
    idleMs: elapsed(last?.completed, dispatch?.started),
    dispatchLatencyMs: elapsed(dispatch?.queued, dispatch?.started),
    missedSchedules: schedules?.filter((s) => s.lastRun?.outcome === "missed").length,
    observedTokens: usage?.tokens,
    reviewCount: review.length,
  };
  const outstanding = relevant.filter((r) => !r.stopped);
  const priority = (s: (typeof statuses)[number]) =>
    s.decision || s.waitingOn || s.action || s.state === "needs-you" || s.kind === "waiting"
      ? 0
      : s.agents?.length || s.remoteAgents?.length
        ? 1
        : 2;
  statuses.sort((a, b) => priority(a) - priority(b) || b.updatedAt.localeCompare(a.updatedAt));
  const base = {
    threadId,
    projectId: thread.projectId,
    ...(event
      ? {}
      : { goal: thread.title, runtime: thread.runtime, mode: thread.mode, coordinator }),
    holds,
  };
  const heldStatuses = statuses.filter((s) => priority(s) === 0);
  const active = statuses.find((s) => priority(s) === 1);
  const hiddenHolds = (limit: number, refs: boolean) => heldStatuses.length > (refs ? 0 : limit);
  const rows = (limit: number, referencesOnly: boolean) => ({
    ...(active && statuses.indexOf(active) >= limit
      ? {
          active: {
            id: active.id,
            owner: active.agents?.[0] ?? active.remoteAgents?.[0]?.threadId,
          },
        }
      : {}),
    ...(hiddenHolds(limit, referencesOnly)
      ? { holdUntilVerified: { count: heldStatuses.length, first: heldStatuses[0]?.id } }
      : {}),
    review: hiddenHolds(limit, referencesOnly) ? [] : review.slice(0, limit),
    owners: ownership.slice(0, limit),
    blockedOwners:
      unavailableOwners.size > limit
        ? { count: unavailableOwners.size - limit, from: ownership[limit]?.workerId }
        : undefined,
    statuses: statuses.slice(0, limit).map((s) => ({
      id: s.id,
      kind: statusKindOf(s),
      agents: s.agents,
      taskId: s.taskId,
      ...(referencesOnly
        ? {}
        : {
            title: s.title,
            waitingOn: s.waitingOn,
            action: s.action,
            question: s.decision?.question,
          }),
    })),
    outstanding: outstanding
      .slice(0, limit)
      .map(({ owner, requestId, recipient }) => ({ owner, requestId, recipient })),
  });
  const omitted = (limit: number, refs: boolean) => ({
    statuses: overflow(statuses, limit, (s) => s.id),
    owners: overflow(ownership, limit, (w) => w.workerId),
    review: overflow(review, hiddenHolds(limit, refs) ? 0 : limit, (id) => id),
    requests: overflow(outstanding, limit, (r) => r.requestId),
  });
  if (event)
    return {
      metrics,
      render: (limit: number, refs: boolean) => ({
        ...base,
        ...rows(limit, refs),
        overflow: omitted(limit, refs),
      }),
    };

  // Respect task tool visibility. A standing manager only knows tasks explicitly
  // handed to that thread. The Assistant may have lost access since its last turn.
  const globalAssistant = assistant?.scope === "global";
  const taskRows =
    globalAssistant && (!assistantTasksEnabled || taskListElsewhere() !== null)
      ? []
      : yield* sql<{ value: string; total: number }>`
    SELECT task_json AS value, COUNT(*) OVER () AS total FROM projection_tasks
    WHERE json_extract(task_json, '$.status') = 'todo'
      AND (json_extract(task_json, '$.proposal') IS NULL OR json_extract(task_json, '$.proposal.acceptedAt') IS NOT NULL)
      AND ((json_extract(task_json, '$.handoff.threadId') = ${threadId}
            AND json_extract(task_json, '$.handoff.machine') IS NULL)
        OR (${coordinator ? 1 : 0} AND (json_extract(task_json, '$.links.projectId') = ${thread.projectId}
            OR json_extract(task_json, '$.proposal.projectId') = ${thread.projectId})))
    ORDER BY task_id LIMIT 4
  `;
  const tasks = yield* Effect.forEach(taskRows, (row) => decodeTask(row.value));
  const [plan] = yield* sql<{ value: string; at: string }>`
    SELECT payload_json AS value, created_at AS at FROM projection_thread_activities
    WHERE thread_id = ${threadId} AND kind = 'turn.plan.updated'
      AND (turn_id IS NULL OR turn_id = (SELECT latest_turn_id FROM projection_threads WHERE thread_id = ${threadId}))
    ORDER BY rowid DESC LIMIT 1
  `;
  const steps =
    plan && (yield* decodePlan(plan.value)).plan.filter((step) => step.status !== "completed");
  const deliveries = (yield* makeAgentPushQueries(sql).listDeliveries(thread.projectId))
    .filter((d) => d.threadId === threadId)
    .map(({ messageId, started }) => ({ messageId, started }));
  const jobs = schedules ?? [];
  const next = steps?.find((step) => step.status === "inProgress") ?? steps?.[0];
  return {
    metrics,
    render: (limit: number, refs: boolean) => ({
      ...base,
      ...rows(limit, refs),
      nextStep: next && !refs && !blocked && !hiddenHolds(limit, refs) ? next.step : undefined,
      tasks: tasks.slice(0, limit).map(({ id, title, handoff }) => ({
        id,
        title: refs ? undefined : title,
        assignedTo: handoff?.threadId,
      })),
      schedules: jobs
        .slice(0, limit)
        .map(({ id, enabled, lastRun }) => ({ id, enabled, outcome: lastRun?.outcome })),
      deliveries: deliveries.slice(0, limit),
      overflow: {
        ...omitted(limit, refs),
        tasks: tasks[limit] && { count: (taskRows[0]?.total ?? 0) - limit, from: tasks[limit].id },
        schedules: overflow(jobs, limit, (s) => s.id),
        deliveries: overflow(deliveries, limit, (d) => d.messageId),
        steps:
          steps &&
          overflow(steps, refs || blocked || hiddenHolds(limit, refs) ? 0 : 1, () => threadId),
      },
    }),
  };
});

function readContext(
  threadId: ThreadId,
  messageId?: string,
  assistantTasksEnabled = false,
  linkedWorkers?: LinkedWorkers,
  batch?: readonly string[],
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { render, metrics } = yield* sql.withTransaction(
      snapshot(threadId, messageId, assistantTasksEnabled, linkedWorkers, batch),
    );
    const event = messageId !== undefined;
    const cap = event ? EVENT_BYTES : RECOVERY_BYTES;
    let brief: string | undefined;
    // Drop optional prose before references. Holds are mandatory in every
    // representation. Never cut a string or emit half of a decision.
    for (const [limit, refs] of [
      [event ? 1 : 3, false],
      [2, true],
      [1, true],
      [0, true],
    ] as const) {
      const json = (yield* encode(render(limit, refs))).replaceAll("<", "\\u003c");
      const candidate =
        (event ? deltaGuidance : guidance) + "\n<work_snapshot>" + json + "</work_snapshot>\n";
      if (Buffer.byteLength(candidate) <= cap) {
        brief = candidate;
        break;
      }
    }
    if (!brief)
      return yield* Effect.fail(
        new WorkContextError({ message: "Essential work state exceeds budget" }),
      );
    yield* Effect.logDebug("Work reconciliation", {
      ...metrics,
      briefBytes: Buffer.byteLength(brief),
    });
    return brief;
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof WorkContextError
        ? cause
        : new WorkContextError({ message: "Could not reconstruct complete work context" }),
    ),
  );
}

export function buildRotationContext(input: {
  threadId: ThreadId;
  assistantTasksEnabled?: boolean;
  linkedWorkers?: LinkedWorkers | undefined;
}) {
  return readContext(input.threadId, undefined, input.assistantTasksEnabled, input.linkedWorkers);
}

export function readyWorkContext(input: {
  threadId: ThreadId;
  messageId: string;
  batch?: readonly string[] | undefined;
  linkedWorkers?: LinkedWorkers | undefined;
}) {
  return isAgentPushMessageId(input.messageId) || isStatusMessageId(input.messageId)
    ? readContext(input.threadId, input.messageId, false, input.linkedWorkers, input.batch).pipe(
        Effect.catch(() => Effect.succeed(unavailable)),
      )
    : Effect.succeed("");
}
