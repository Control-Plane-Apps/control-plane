import {
  recommendationReplyText,
  recommendedAnswerLabel,
  type AssistantStatusBoard,
  type AssistantNeedsYouResult,
  type AssistantNeedsYouReplyInput,
  type ProjectStatus,
  parseStatusReply,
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
  boards: readonly (OrchestrationProjectShell | AssistantStatusBoard)[],
  global: boolean,
  previouslyVisible: ReadonlySet<string>,
  changed: ReadonlySet<string>,
  delivery: ReadonlyMap<string, string> = new Map(),
) {
  const decisions: QuietDecision[] = [];
  const checkpoints = [];
  const items: QuietSummaryItem[] = [];
  for (const project of boards) {
    const scoped = "environmentId" in project;
    const projectId = scoped ? project.projectId : project.id;
    const route = scoped
      ? {
          environmentId: project.environmentId,
          coordinatorThreadId: project.coordinatorThreadId,
          projectTitle: project.projectTitle,
        }
      : {};
    for (const row of (scoped ? project.statuses : project.assistant?.statuses) ?? []) {
      if (row.scheduleId || row.dismissedAt) continue;
      const statusId = row.id;
      const id = JSON.stringify(scoped
        ? [project.environmentId, projectId, project.coordinatorThreadId, statusId]
        : [projectId, statusId]);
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
          ...route,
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
      if (kind === "decide" && d?.answeredAt && d.answerMessageId) {
        if (global && (!scoped || !project.failedAnswerIds?.includes(d.answerMessageId))) continue;
        const state = global ? "error" : delivery.get(d.answerMessageId);
        const failed = state === "corrected" || state === "error" || state === "interrupted";
        const delivered = state === "running" || state === "completed";
        const label =
          state === "corrected"
            ? "Correction received. Confirm the current instruction with the coordinator before retrying."
            : failed
              ? "Delivery interrupted. Check the coordinator before retrying."
              : delivered
                ? "Delivered to the coordinator. Verification pending."
                : state === "pending"
                  ? "Queued for the coordinator."
                  : "Answer received.";
        items.push({
          ...route,
          id: "handoff:" + id,
          answerMessageId: d.answerMessageId,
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
        ...route,
        id,
        projectId,
        statusId,
        kind: kind === "waiting" ? "hold" : kind,
        text: global
          ? (scoped ? project.projectTitle : project.title) + ": " + row.title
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
  if (!state || revision === undefined || !project?.assistant || project.assistant.archivedAt || project.assistant.retiredAt) {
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
      d.version !== d.openedAt ||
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

export function assistantBoards(result: AssistantNeedsYouResult) {
  const online = new Set(
    result.machines.filter((m) => m.state === "online").map((m) => m.environmentId),
  );
  const boards = new Map<string, AssistantStatusBoard>();
  const conflicts = new Set<string>();
  for (const board of result.boards ?? []) {
    if (board.stale || !online.has(board.environmentId)) continue;
    const key = JSON.stringify([board.environmentId, board.projectId]);
    const prior = boards.get(key);
    if (
      prior &&
      (prior.coordinatorThreadId !== board.coordinatorThreadId ||
        JSON.stringify(prior.statuses) !== JSON.stringify(board.statuses))
    ) conflicts.add(key);
    boards.set(key, board);
  }
  for (const key of conflicts) boards.delete(key);
  return [...boards.values()];
}

// Reach has a single-question compare-and-set, not a transaction across servers.
export function assistantAnswer(
  text: string,
  revision: number,
  state: QuietThreadState,
  boards: readonly AssistantStatusBoard[],
): AssistantNeedsYouReplyInput | undefined {
  const match = /^yes(?: to)? #?([1-9]\d*)[.!]?$/i.exec(text.trim());
  const seen = state.revision === revision ? state : state.history.find((h) => h.revision === revision);
  if (!match || !seen) return;
  const d = seen.decisions[Number(match[1]) - 1];
  if (!d || d.version !== d.openedAt) return;
  const current = state.decisions.filter((live) => live.id === d.id);
  if (current.length !== 1 || current[0]?.version !== d.version) return;
  const matches = boards.filter(
    (b) =>
      !b.stale &&
      b.projectId === d.projectId &&
      b.environmentId === d.environmentId &&
      b.coordinatorThreadId === d.coordinatorThreadId,
  );
  const board = matches[0];
  if (!board || matches.length !== 1) return;
  const rows = board.statuses.filter((row) => row.id === d.statusId);
  const row = rows[0];
  const live = row?.decision;
  if (
    !row ||
    rows.length !== 1 ||
    !live ||
    !isStatusNeedingUser(row) ||
    live.openedAt !== d.openedAt ||
    live.question !== d.question ||
    live.recommendation !== d.recommendation ||
    live.answer !== d.answer ||
    live.why !== d.why ||
    live.deadline !== d.deadline
  ) return;
  return {
    environmentId: board.environmentId,
    projectId: board.projectId,
    coordinatorThreadId: board.coordinatorThreadId,
    statusId: row.id,
    openedAt: live.openedAt,
    text: recommendedAnswerLabel(live),
  };
}

export function isDecisionCorrection(text: string) {
  const body = (parseStatusReply(text)?.body ?? text).trim();
  return /^(?:correction\b|stop\b|cancel\b|hold off\b|(?:actually|wait|no)[,.! ]+.*(?:don['’]t|do not|keep|cancel|stop|meant|instead|wrong)\b|do not\b|don['’]t\b|i (?:meant|said|changed my mind|didn['’]t (?:mean|say|approve|authorize))\b)/i.test(body);
}

export function correctedAnswers(text: string, statuses: readonly ProjectStatus[]) {
  if (!isDecisionCorrection(text)) return [];
  const reply = parseStatusReply(text);
  const body = (reply?.body ?? text).trim().toLowerCase();
  const candidates = statuses.filter((s) => isStatusBoardVisible(s) && s.decision?.answerMessageId);
  const named = candidates.filter((s) =>
    reply?.statusId
      ? s.id === reply.statusId && (reply.revision === undefined ||
          reply.revision === Date.parse(s.decision!.openedAt))
      : [s.title, s.id, s.id.replaceAll("-", " ")].some((name) =>
          name.length >= 4 && body.includes(name.toLowerCase())),
  );
  // An unqualified withdrawal holds pending answers. It never selects a replacement.
  const withdrawal = /^(?:correction\b|(?:stop|cancel|wait)[.!]?$|i (?:meant|said|changed my mind)\b)|\b(?:decision|recommendation|answer|approval|split|instead|wrong)\b/i;
  const affected = named.length || reply?.statusId || !withdrawal.test(body) ? named : candidates;
  return [...new Set(affected.map((s) => s.decision!.answerMessageId!))];
}

export function assistantCorrection(text: string, boards: readonly AssistantStatusBoard[]) {
  const candidates = boards.filter((b) => !b.stale).flatMap((board) =>
    board.statuses.filter((row) => row.decision?.answerMessageId).map((row) => ({ board, row })),
  );
  const affected = correctedAnswers(text, candidates.map((entry) => entry.row));
  const matches = candidates.filter(({ row }) => affected.includes(row.decision!.answerMessageId!));
  const match = matches[0];
  if (!match || matches.length !== 1) return;
  const { board, row } = match;
  return {
    environmentId: board.environmentId,
    projectId: board.projectId,
    coordinatorThreadId: board.coordinatorThreadId,
    statusId: row.id,
    openedAt: row.decision!.openedAt,
  };
}
