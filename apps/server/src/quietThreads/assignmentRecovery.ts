import {
  statusKindOf,
  type ProjectStatus,
  type ProjectId,
  type ThreadId,
  type TurnId,
  type RemoteAgentRecord,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeAgentPushQueries } from "../orchestration/agentPushes.ts";
import { currentHandoffs, type Handoff } from "../orchestration/handoffRecovery.ts";
import { managerPhases } from "../orchestration/managerPhases.ts";
import type { AgentProgressRow } from "./agentProgress.ts";

export const INVESTIGATION_MS = 5 * 60_000;

// A plan belongs to a request only through the adopted turn. Neither a
// placement heartbeat nor another turn on the same thread moves this clock.
export function dueAssignments(
  rows: readonly Handoff[],
  runs: readonly AgentProgressRow[],
  now: number,
) {
  const byTarget = new Map(runs.map((r) => [r.threadId, r]));
  return rows.flatMap((row) => {
    if (row.held || row.state === "verified") return [];
    const run = byTarget.get(row.target);
    const progress = [Date.parse(row.since)];
    if (run?.requestId === row.request) {
      if (run.turnAt) progress.push(Date.parse(run.turnAt));
      if (run.plan?.length && run.planAt) progress.push(Date.parse(run.planAt));
    }
    const since = Math.max(...progress.filter((at) => Number.isFinite(at) && at <= now));
    if (!Number.isFinite(since) || now - since < INVESTIGATION_MS) return [];
    return [{ row, since }];
  });
}

export function canReconcile(row: Handoff, statuses: readonly ProjectStatus[]) {
  return (
    !row.held &&
    !row.reason &&
    !row.machine &&
    (row.state === "queued" ||
      (!!row.completed &&
        (row.state === "working" || row.state === "accepted" || row.state === "delivered"))) &&
    boardAllows(row, statuses)
  );
}

function boardAllows(row: Handoff, statuses: readonly ProjectStatus[]) {
  return !statuses.some(
    (s) =>
      !s.dismissedAt &&
      !s.scheduleId &&
      statusKindOf(s) !== "done" &&
      (s.id === row.assignment ||
        s.agents?.includes(row.manager) ||
        s.agents?.includes(row.target)) &&
      (s.decision || s.signal || ["decide", "waiting", "your-move"].includes(statusKindOf(s))),
  );
}

// The engine owns the final claim. Never even propose a linked continuation
// based on local projection data or a cached placement.
export function interruptedCandidate(
  row: Handoff,
  runs: readonly (AgentProgressRow & { turnId: TurnId | null; coordinator: ThreadId })[],
  statuses: readonly ProjectStatus[],
  records: readonly RemoteAgentRecord[] | undefined,
) {
  if (
    !records ||
    row.machine ||
    row.held ||
    row.completed ||
    (row.reason &&
      row.reason !== "Owner turn ended without verification" &&
      row.reason !== "Owner turn failed") ||
    (row.state !== "accepted" && row.state !== "working") ||
    !boardAllows(row, statuses) ||
    records.some(
      (r) =>
        r.threadId === row.target ||
        r.threadId === row.manager ||
        (r.creatorThreadId === row.target && (r.state === "pending" || r.state === "open")),
    )
  )
    return;
  const run = runs.find((r) => r.projectId === row.project && r.threadId === row.target);
  if (
    !run?.turnId ||
    run.requestId !== row.request ||
    run.turnState !== "interrupted" ||
    run.pendingInput ||
    !["ready", "idle", "interrupted"].includes(run.session ?? "") ||
    run.lastError !== null ||
    run.coordinator !== (row.target === row.manager ? row.coordinator : row.manager)
  )
    return;
  return run.turnId;
}

// Wake only the queue owner. No action, sender, or permission travels with
// this wake. The completion reactor rediscovers outstanding results and
// rechecks bound phase claims under the engine's writer lock and admission.
export const reconcileAssignments = (
  sql: SqlClient.SqlClient,
  project: ProjectId,
  due: ReturnType<typeof dueAssignments>,
  statuses: readonly ProjectStatus[],
  enqueue: (id: ProjectId) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const candidates = due
      .map(({ row }) => row)
      .filter((r) => r.project === project && canReconcile(r, statuses));
    if (!candidates.length) return;
    const phases = managerPhases(sql);
    const pushes = makeAgentPushQueries(sql);
    const ready = yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* currentHandoffs(sql, [], project, {
          agents: new Set(candidates.map((row) => row.target)),
        });
        const owed = yield* pushes.listOwedResults(project);
        for (const row of candidates) {
          if (
            !current.some(
              (r) =>
                r.request === row.request &&
                r.version === row.version &&
                r.revision === row.revision &&
                r.manager === row.manager &&
                r.target === row.target &&
                r.coordinator === row.coordinator &&
                r.state === row.state &&
                r.completed === row.completed &&
                canReconcile(r, statuses),
            )
          )
            continue;
          if (row.completed) {
            if (
              owed.some(
                (r) =>
                  r.requestId === row.request &&
                  r.agentThreadId === row.target &&
                  r.replyTo === (row.target === row.manager ? row.coordinator : row.manager),
              )
            )
              return true;
            continue;
          }
          const [bound] = yield* sql`SELECT 1 FROM manager_phases
            WHERE project_id=${project} AND coordinator_id=${row.coordinator}
              AND manager_id=${row.manager} AND coalesce(next_worker_id,manager_id)=${row.target}
              AND request_id=${row.request} AND scope_version=${row.version}
              AND receipt_revision=${row.revision} AND receipt_state='queued'
              AND linked_grant IS NULL AND linked_sent=0 AND linked_completed IS NULL
              AND accepted=0 AND stopped IS NULL AND hold IS NULL AND source_json IS NOT NULL`;
          if (bound && (yield* phases.reason(row.request)) === null) return true;
        }
        return false;
      }),
    );
    if (ready) yield* enqueue(project);
  });
