import type { Task } from "@t3tools/contracts";

import { todayTasks } from "./taskViews.ts";

// Fork-owned. Summary on the Assistant, shared by web and phone: which
// sections show and in what order, today's tasks, the Your move rows and the
// line shown while a machine can't be reached.

/** Today's tasks shown before "View all". */
export const ASSISTANT_SUMMARY_TODAY_LIMIT = 5;

export type AssistantSummarySectionId = "decisions" | "today" | "your-move" | "projects";

/**
 * Sections in display order (Make decisions, Today, Your move, Projects),
 * leaving out any with nothing in it, heading and all.
 */
export function assistantSummarySections(counts: {
  readonly decisions: number;
  readonly today: number;
  readonly yourMove: number;
  readonly projects: number;
}): ReadonlyArray<AssistantSummarySectionId> {
  const sections: Array<[AssistantSummarySectionId, number]> = [
    ["decisions", counts.decisions],
    ["today", counts.today],
    ["your-move", counts.yourMove],
    ["projects", counts.projects],
  ];
  return sections.filter(([, count]) => count > 0).map(([id]) => id);
}

/**
 * Open tasks due today or earlier, late ones first, each part in the user's
 * own order. `total` counts all of them; "View all" shows when some are cut.
 */
export function assistantSummaryTodayTasks(
  tasks: ReadonlyArray<Task>,
  today: string,
  limit: number = ASSISTANT_SUMMARY_TODAY_LIMIT,
): { readonly shown: ReadonlyArray<Task>; readonly total: number; readonly viewAll: boolean } {
  const due = todayTasks(tasks, today);
  const isLate = (task: Task) => task.home.kind === "date" && task.home.date < today;
  const ordered = [...due.filter(isLate), ...due.filter((task) => !isLate(task))];
  return {
    shown: ordered.slice(0, limit),
    total: ordered.length,
    viewAll: ordered.length > limit,
  };
}

export type AssistantSummaryYourMoveRow<M> =
  | { readonly kind: "move"; readonly move: M }
  | { readonly kind: "memories"; readonly count: number };

/** Your move rows: each move in the given order, then "Review N memories" last. */
export function assistantSummaryYourMove<M>(
  moves: ReadonlyArray<M>,
  memoryCount: number,
): ReadonlyArray<AssistantSummaryYourMoveRow<M>> {
  const rows: Array<AssistantSummaryYourMoveRow<M>> = moves.map((move) => ({
    kind: "move",
    move,
  }));
  if (memoryCount > 0) rows.push({ kind: "memories", count: memoryCount });
  return rows;
}

/** "Review 1 memory" or "Review N memories". */
export function assistantSummaryMemoriesLabel(count: number): string {
  return `Review ${count} ${count === 1 ? "memory" : "memories"}`;
}

/**
 * One short line naming the machines that can't be reached, or null when all
 * of them answer. Shown so a short or empty Summary never reads as "nothing
 * is waiting" when part of it is missing.
 */
export function assistantSummaryUnreachableLine(labels: ReadonlyArray<string>): string | null {
  const names = [...new Set(labels.map((label) => label.trim()).filter((label) => label !== ""))];
  if (names.length === 0) return labels.length > 0 ? "Can’t reach a machine right now." : null;
  const list =
    names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `Can’t reach ${list} right now.`;
}
