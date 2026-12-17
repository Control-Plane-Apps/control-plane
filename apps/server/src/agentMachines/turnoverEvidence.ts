import type { AgentMachineTurnover } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export interface TurnoverAttempt {
  readonly projectId: string;
  readonly owner: string;
  readonly assignmentId: string;
  readonly phaseId: string;
  readonly attempt: number;
  readonly decisionId: string;
  readonly destinationId: string;
}

export interface TurnoverRow extends Omit<TurnoverAttempt, "decisionId" | "destinationId"> {
  readonly decisionId?: string | null;
  readonly destinationId?: string | null;
  readonly receipts: readonly {
    readonly attempt: number;
    readonly kind: "sent" | "started" | "completed" | "failed" | "not-delivered";
    readonly evidence: string;
  }[];
}

// Only the event source can attest delivery and causality. Legacy evidence strings
// are opaque and inspection time is never a substitute for event time.
interface NativeEvent extends TurnoverAttempt {
  readonly eventId: string;
  readonly delivery: "original" | "delayed" | "replay" | "stale";
}

export interface TurnoverCompletion extends NativeEvent {
  readonly completedAt: string;
  readonly next?: TurnoverAttempt;
  readonly wait?: "capacity" | "hold" | "stopped" | "dependency" | "no-ready-work";
}

export interface TurnoverStart extends NativeEvent {
  readonly kind: "native-start";
  readonly completionId: string;
  readonly startedAt: string;
}

function key(row: TurnoverRow | TurnoverAttempt) {
  return JSON.stringify([
    row.projectId,
    row.owner,
    row.assignmentId,
    row.phaseId,
    row.attempt,
    row.decisionId,
    row.destinationId,
  ]);
}

function validAttempt(row: TurnoverAttempt) {
  return (
    Number.isSafeInteger(row.attempt) &&
    row.attempt >= 0 &&
    [
      row.projectId,
      row.owner,
      row.assignmentId,
      row.phaseId,
      row.decisionId,
      row.destinationId,
    ].every((value) => value?.trim())
  );
}

function time(value: string) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && DateTime.formatIso(DateTime.makeUnsafe(ms)) === value ? ms : NaN;
}

function extraReceipts(row: TurnoverRow | undefined, kind: "started" | "completed") {
  const count =
    row?.receipts.filter((r) => r.attempt === row.attempt && r.kind === kind).length ?? 0;
  return Math.max(0, count - 1);
}

/** Supply one scoped native journal with canonical UTC timestamps and journal-local event IDs.
 * Without a timestamped completion there is no reportable completedAt. */
export function buildTurnoverEvidence(
  rows: readonly TurnoverRow[],
  completions: readonly TurnoverCompletion[],
  starts: readonly TurnoverStart[],
): readonly AgentMachineTurnover[] {
  const backlog = Map.groupBy(rows, key);
  const byCompletion = Map.groupBy(starts, (start) => start.completionId);
  const byStart = Map.groupBy(starts, (start) => start.eventId);
  const byAttempt = Map.groupBy(completions, key);
  const startsByAttempt = Map.groupBy(starts, key);
  const byNext = Map.groupBy(
    completions.flatMap((c) => (c.next ? [c.next] : [])),
    key,
  );
  const results: AgentMachineTurnover[] = [];

  for (const [id, events] of Map.groupBy(completions, (c) => c.eventId)) {
    const completion =
      events.find((c) => c.delivery === "original") ?? events.find((c) => c.delivery !== "replay");
    if (!completion || !id.trim() || !Number.isFinite(time(completion.completedAt))) continue;
    const { projectId, owner, assignmentId, phaseId, attempt, completedAt, next, wait } =
      completion;
    const linked = byCompletion.get(id) ?? [];
    const source = backlog.get(key(completion));
    const target = next && backlog.get(key(next));
    const repeatedStarts = linked.length - new Set(linked.map((s) => s.eventId)).size;
    const repeatedCompletions = events.length - 1;
    const duplicateReceipts =
      repeatedCompletions +
      repeatedStarts +
      extraReceipts(source?.[0], "completed") +
      extraReceipts(target?.[0], "started");
    const delayedReceipts = [...events, ...linked].filter((e) => e.delivery === "delayed").length;
    const base = {
      projectId,
      owner,
      assignmentId,
      phaseId,
      attempt,
      completedAt,
      duplicateReceipts,
      delayedReceipts,
    };
    const clean =
      completion.delivery === "original" &&
      validAttempt(completion) &&
      source?.length === 1 &&
      byAttempt.get(key(completion))?.length === 1 &&
      events.length === 1 &&
      duplicateReceipts === 0 &&
      delayedReceipts === 0;

    if (clean && wait && wait !== "capacity" && !next && linked.length === 0) {
      results.push({ ...base, state: "waiting", reason: wait });
      continue;
    }

    const start = linked[0];
    if (
      clean &&
      !wait &&
      next &&
      validAttempt(next) &&
      next.projectId === projectId &&
      next.owner === owner &&
      (next.assignmentId !== assignmentId || next.phaseId !== phaseId || next.attempt > attempt) &&
      startsByAttempt.get(key(next))?.length === 1 &&
      target?.length === 1 &&
      byNext.get(key(next))?.length === 1 &&
      linked.length === 1 &&
      start?.kind === "native-start" &&
      start.delivery === "original" &&
      start.eventId.trim() &&
      start.eventId !== id &&
      byStart.get(start.eventId)?.length === 1 &&
      key(start) === key(next)
    ) {
      const elapsedMs = time(start.startedAt) - time(completedAt);
      if (Number.isSafeInteger(elapsedMs) && elapsedMs >= 0) {
        results.push({ ...base, state: "started", startedAt: start.startedAt, elapsedMs });
        continue;
      }
    }
    results.push({ ...base, state: "unknown" });
  }
  return results;
}
