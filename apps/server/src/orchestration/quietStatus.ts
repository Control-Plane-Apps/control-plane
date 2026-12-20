import {
  isStatusBoardVisible,
  isStatusNeedingUser,
  statusKindOf,
  type OrchestrationProjectShell,
  type QuietDecision,
  type QuietSummaryItem,
} from "@t3tools/contracts";

/** Status owns question versions. Only its owner can produce a decision or a hold. */
export function quietStatus(
  boards: readonly OrchestrationProjectShell[],
  global: boolean,
  previouslyVisible: ReadonlySet<string>,
  changed: ReadonlySet<string>,
) {
  const decisions: QuietDecision[] = [];
  const items: QuietSummaryItem[] = [];
  for (const project of boards) {
    const projectId = project.id;
    for (const row of project.assistant?.statuses ?? []) {
      if (row.scheduleId || row.dismissedAt) continue;
      const statusId = row.id;
      const id = JSON.stringify([projectId, statusId]);
      const kind = statusKindOf(row);
      const d = row.decision;
      if (d && isStatusBoardVisible(row) && isStatusNeedingUser(row)) {
        decisions.push({
          id,
          projectId,
          statusId,
          version: d.openedAt,
          openedAt: d.openedAt,
          question: d.question,
          recommendation: d.recommendation,
          ...(d.answer ? { answer: d.answer } : {}),
          ...(d.why ? { why: d.why } : {}),
          ...(d.deadline ? { deadline: d.deadline } : {}),
        });
        continue;
      }
      if (kind === "decide" || kind === "queued") continue;
      if (kind === "done" && !previouslyVisible.has(id) && !changed.has(id)) continue;
      if (global && kind !== "your-move" && kind !== "waiting") continue;
      items.push({
        id,
        projectId,
        statusId,
        kind: kind === "waiting" ? "hold" : kind,
        text: global
          ? project.title + ": " + row.title
          : [row.summary, row.action ?? row.waitingOn].filter(Boolean).join(" "),
        updatedAt: row.updatedAt,
        ...(row.url ? { url: row.url } : {}),
      });
    }
  }
  return { decisions, items, blockingIds: decisions.map((d) => d.id) };
}
