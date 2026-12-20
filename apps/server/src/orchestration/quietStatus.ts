import {
  recommendationReplyText,
  type OrchestrationProject,
  type QuietThreadState,
  isStatusBoardVisible,
  isStatusNeedingUser,
  statusKindOf,
  statusRemoteAgentOfflineAt,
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
  delivery: ReadonlyMap<string, string> = new Map(),
) {
  const decisions: QuietDecision[] = [];
  const checkpoints = [];
  const items: QuietSummaryItem[] = [];
  for (const project of boards) {
    const projectId = project.id;
    for (const row of project.assistant?.statuses ?? []) {
      if (row.scheduleId || row.dismissedAt) continue;
      const statusId = row.id;
      const id = JSON.stringify([projectId, statusId]);
      const kind = statusKindOf(row);
      if (!global && kind === "in-progress") {
        for (const agent of row.remoteAgents ?? []) {
          const due = statusRemoteAgentOfflineAt(agent);
          if (due === null || !agent.lastActivityAt) continue;
          checkpoints.push({
            projectId,
            statusId,
            owner: agent.title || row.title,
            due,
            nextCheck: "when the linked machine reconnects",
            lastConfirmed: agent.lastActivityAt,
            disconnected: due <= Date.now(),
          });
          break;
        }
      }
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
      if (kind === "decide" && d?.answeredAt && d.answerMessageId && !global) {
        const state = delivery.get(d.answerMessageId);
        const failed = state === "error" || state === "interrupted";
        const delivered = state === "running" || state === "completed";
        const label = failed
          ? "Delivery interrupted. Check the coordinator before retrying."
          : delivered
            ? "Delivered to the coordinator. Verification pending."
            : state === "pending"
              ? "Queued for the coordinator."
              : "Answer received.";
        items.push({
          id: "handoff:" + id,
          projectId,
          statusId,
          kind: failed
            ? "failed"
            : delivered
              ? "delivered"
              : state === "pending"
                ? "queued"
                : "received",
          text: row.title + ": " + label,
          updatedAt: d.answeredAt,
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
  return { checkpoints, decisions, items, blockingIds: decisions.map((d) => d.id) };
}

/** Interpret only an explicit numbered answer attached to the draft's revision.
 * A negative has no implied alternative, so leave it for clarification. */
export function numberedChoices(
  text: string,
  revision: number | undefined,
  state: QuietThreadState | undefined,
  project: OrchestrationProject | undefined,
) {
  const normalized = text.trim().toLowerCase().replace(/[.!]$/, "");
  if (!/^(yes|no)(?: to)? #?\d/.test(normalized)) return;
  if (!state || revision === undefined || !project?.assistant || project.assistant.archivedAt) {
    return { error: "That decision list changed. Review the current questions." };
  }
  if (project.assistant.scope === "global") {
    return { error: "Answer each question on its current Project card." };
  }
  const seen =
    state.revision === revision ? state : state.history.find((h) => h.revision === revision);
  if (!seen) return { error: "That decision list changed. Review the current questions." };
  const choices = new Map<number, boolean>();
  let yes = false;
  for (const part of normalized.split(/\s*(?:,\s*(?:and\s+)?|\band\b)\s*/)) {
    const match = /^(?:(yes|no)(?: to)? )?#?([1-9]\d*)$/.exec(part);
    if (!match) return { error: "Please give the answer for each numbered question." };
    if (match[1]) yes = match[1] === "yes";
    const n = Number(match[2]);
    if (choices.has(n)) return { error: "Please give one answer for question " + n + "." };
    choices.set(n, yes);
  }
  const replies: string[] = [];
  const receipt: string[] = [];
  for (const [n, accept] of choices) {
    const d = seen.decisions[n - 1];
    const row = project.assistant.statuses?.find((s) => s.id === d?.statusId);
    const live = row?.decision;
    if (
      !d ||
      d.projectId !== project.id ||
      !row ||
      !live ||
      !isStatusBoardVisible(row) ||
      !isStatusNeedingUser(row) ||
      live.openedAt !== d.openedAt ||
      live.question !== d.question ||
      live.answer !== d.answer ||
      live.recommendation !== d.recommendation ||
      live.deadline !== d.deadline ||
      live.why !== d.why
    ) {
      return { error: "Review question " + n + " on its current Project card before answering." };
    }
    if (!accept) {
      receipt.push(n + ". " + d.question + " No alternative authorized. Ask for clarification.");
      continue;
    }
    replies.push(recommendationReplyText(row, live));
    receipt.push(n + ". " + d.question + " Use the recommendation: " + d.recommendation);
  }
  return { replies, text: text + "\n\n" + receipt.join("\n") };
}
