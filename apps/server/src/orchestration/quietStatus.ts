import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { AssistantNeedsYouShape } from "../reach/AssistantNeedsYou.ts";
import {
  quietRevisionText,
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
  statusKindSince,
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
  now = DateTime.toEpochMillis(DateTime.nowUnsafe()),
) {
  const decisions: QuietDecision[] = [];
  const blockingIds: string[] = [];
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
          ...(project.mark ? { projectMark: project.mark } : {}),
        }
      : {};
    for (const row of (scoped ? project.statuses : project.assistant?.statuses) ?? []) {
      if (row.scheduleId || row.dismissedAt) continue;
      const statusId = row.id;
      const id = JSON.stringify(
        scoped
          ? [project.environmentId, projectId, project.coordinatorThreadId, statusId]
          : [projectId, statusId],
      );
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
            disconnected: due <= now,
          });
          break;
        }
      }
      const d = row.decision;
      if (d && isStatusBoardVisible(row) && isStatusNeedingUser(row)) {
        if (d.blocking) blockingIds.push(id);
        decisions.push({
          ...route,
          id,
          projectId,
          statusId,
          version: d.openedAt,
          ...(d.blocking ? { blocking: true } : {}),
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
      if (kind === "decide" || (global && kind === "queued")) continue;
      if (kind === "done" && !previouslyVisible.has(id) && !changed.has(id)) continue;
      if (global && kind !== "your-move" && kind !== "waiting") continue;
      const itemKind = kind === "waiting" ? (row.signal ?? kind) : kind;
      items.push({
        ...route,
        id,
        projectId,
        statusId,
        kind: itemKind,
        title: row.title,
        ...(global ? { since: statusKindSince(row) } : {}),
        ...(row.waitingOn ? { waitingOn: row.waitingOn } : {}),
        text: quietRevisionText({
          kind: itemKind,
          text: global
            ? (scoped ? project.projectTitle : project.title) + ": " + row.title
            : [row.summary, row.action ?? row.waitingOn].filter(Boolean).join(" "),
        }),
        updatedAt: row.updatedAt,
        ...(row.url ? { url: row.url } : {}),
      });
    }
  }
  return { checkpoints, decisions, items, blockingIds };
}

export function parseNumberedAnswers(text: string) {
  const normalized = text.trim().toLowerCase().replace(/[.!]$/, "");
  if (!/^(?:yes|no)(?: to)? #?\d+(?:\s*(?:,|\band\b)|$)/.test(normalized)) return;
  const choices = new Map<number, boolean>();
  let yes = false;
  for (const part of normalized.split(/\s*(?:,\s*(?:and\s+)?|\band\b)\s*/)) {
    const match = /^(?:(yes|no)(?: to)? )?#?([1-9]\d*)$/.exec(part);
    if (!match) return { error: "Please give the answer for each numbered question." };
    if (match[1]) yes = match[1] === "yes";
    const n = Number(match[2]);
    if (!Number.isSafeInteger(n)) return { error: "Review the current question numbers." };
    if (choices.has(n)) return { error: "Please give one answer for question " + n + "." };
    choices.set(n, yes);
  }
  return { choices };
}

/** Interpret only an explicit numbered answer attached to the draft's revision.
 * A negative has no implied alternative, so leave it for clarification. */
export function numberedChoices(
  text: string,
  revision: number | undefined,
  state: QuietThreadState | undefined,
  project: OrchestrationProject | undefined,
) {
  if (revision === undefined || (state?.revision === revision && !state.decisions.length)) return;
  const parsed = parseNumberedAnswers(text);
  if (!parsed) return;
  if (!parsed.choices) return { error: parsed.error };
  if (
    !state ||
    !project?.assistant ||
    project.assistant.archivedAt ||
    project.assistant.retiredAt
  ) {
    return { error: "That decision list changed. Review the current questions." };
  }

  const seen =
    state.revision === revision ? state : state.history.find((h) => h.revision === revision);
  if (!seen) return { error: "That decision list changed. Review the current questions." };
  if (!seen.decisions.length) return;
  if (project.assistant.scope === "global") {
    return { error: "Answer each question on its current Project card." };
  }
  const { choices } = parsed;
  const replies: string[] = [];
  const receipt: string[] = [];
  for (const [n, accept] of choices) {
    const d = seen.decisions[n - 1];
    const rows = project.assistant.statuses?.filter((s) => s.id === d?.statusId);
    const row = rows?.[0];
    const live = row?.decision;
    if (
      !d ||
      d.version !== d.openedAt ||
      d.projectId !== project.id ||
      d.id !== JSON.stringify([project.id, d.statusId]) ||
      rows?.length !== 1 ||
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
    )
      conflicts.add(key);
    boards.set(key, board);
  }
  for (const key of conflicts) boards.delete(key);
  return [...boards.values()];
}

// Reach has a single-question compare-and-set, not a transaction across servers.
function assistantAnswer(
  d: QuietDecision | undefined,
  state: QuietThreadState,
  boards: readonly AssistantStatusBoard[],
): AssistantNeedsYouReplyInput | undefined {
  if (
    !d ||
    d.version !== d.openedAt ||
    d.id !== JSON.stringify([d.environmentId, d.projectId, d.coordinatorThreadId, d.statusId])
  )
    return;
  const current = state.decisions.filter((live) => live.id === d.id);
  const now = current[0];
  if (
    current.length !== 1 ||
    !now ||
    now.version !== d.version ||
    now.openedAt !== d.openedAt ||
    now.statusId !== d.statusId ||
    now.projectId !== d.projectId ||
    now.environmentId !== d.environmentId ||
    now.coordinatorThreadId !== d.coordinatorThreadId ||
    now.question !== d.question ||
    now.recommendation !== d.recommendation ||
    now.answer !== d.answer ||
    now.deadline !== d.deadline ||
    now.why !== d.why
  )
    return;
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
  )
    return;
  return {
    environmentId: board.environmentId,
    projectId: board.projectId,
    coordinatorThreadId: board.coordinatorThreadId,
    statusId: row.id,
    openedAt: live.openedAt,
    text: recommendedAnswerLabel(live),
  };
}

// Validate the entire syntax before any delivery. Each Project still owns
// its own compare-and-set, so report partial delivery without retrying it.
export function assistantAnswers(
  text: string,
  revision: number,
  state: QuietThreadState,
  boards: readonly AssistantStatusBoard[],
) {
  const parsed = parseNumberedAnswers(text);
  if (!parsed || !parsed.choices) return;
  const seen =
    state.revision === revision ? state : state.history.find((h) => h.revision === revision);
  if (!seen) return;
  const ids = new Set<string>();
  const answers = [];
  for (const [n, accept] of parsed.choices) {
    const d = seen.decisions[n - 1];
    if (d && ids.has(d.id)) return;
    if (d) ids.add(d.id);
    const input = accept ? assistantAnswer(d, state, boards) : undefined;
    answers.push({ n, input, accept });
  }
  return answers;
}

export const deliverAssistantAnswers = Effect.fn("deliverAssistantAnswers")(function* (
  answers: NonNullable<ReturnType<typeof assistantAnswers>>,
  reply: AssistantNeedsYouShape["reply"],
) {
  const receipt: string[] = [];
  for (const { n, input, accept } of answers) {
    if (!input) {
      receipt.push(
        n +
          (accept
            ? ". Review the current question."
            : ". No alternative authorized. Choose Other to clarify."),
      );
      continue;
    }
    const result = yield* reply(input).pipe(Effect.option);
    if (Option.isNone(result)) {
      receipt.push(n + ". Delivery unconfirmed. Check Status before retrying.");
      continue;
    }
    const delivery = result.value.queued ? "Queued for the coordinator." : "Received by Status.";
    receipt.push(n + ". " + input.text + ". " + delivery);
  }
  return receipt.join("\n") + "\nVerification pending.";
});

export function isDecisionCorrection(text: string) {
  const body = (parseStatusReply(text)?.body ?? text).trim();
  return /^(?:correction\b|stop\b|cancel\b|hold off\b|(?:actually|wait|no)[,.! ]+.*(?:don['’]t|do not|keep|cancel|stop|meant|instead|wrong)\b|do not\b|don['’]t\b|i (?:meant|said|changed my mind|didn['’]t (?:mean|say|approve|authorize))\b)/i.test(
    body,
  );
}

function correctionRows(text: string, statuses: readonly ProjectStatus[]) {
  if (!isDecisionCorrection(text)) return [];
  const reply = parseStatusReply(text);
  const body = (reply?.body ?? text).trim().toLowerCase();
  const candidates = statuses.filter((s) => isStatusBoardVisible(s) && s.decision?.answerMessageId);
  if (!reply?.statusId && /^(?:stop|cancel)(?: all)?[.!]?$/.test(body)) return candidates;
  const named = candidates.filter((s) =>
    reply?.statusId
      ? s.id === reply.statusId &&
        (reply.revision === undefined || reply.revision === Date.parse(s.decision!.openedAt))
      : [s.title, s.id, s.id.replaceAll("-", " ")].some(
          (name) => name.length >= 4 && body.includes(name.toLowerCase()),
        ),
  );
  // An unqualified withdrawal holds pending answers. It never selects a replacement.
  const withdrawal =
    /^(?:correction\b|(?:stop|cancel|wait)(?: all)?[.!]?$|i (?:meant|said|changed my mind)\b)|\b(?:decision|recommendation|answer|approval|split|instead|wrong)\b/i;
  const affected = named.length || reply?.statusId || !withdrawal.test(body) ? named : candidates;
  return affected;
}

export function correctedAnswers(text: string, statuses: readonly ProjectStatus[]) {
  return [...new Set(correctionRows(text, statuses).map((s) => s.decision!.answerMessageId!))];
}

export function assistantCorrections(text: string, boards: readonly AssistantStatusBoard[]) {
  const candidates = boards
    .filter((b) => !b.stale)
    .flatMap((board) =>
      board.statuses
        .filter((row) => isStatusBoardVisible(row) && row.decision?.answerMessageId)
        .map((row) => ({ board, row })),
    );
  // Message IDs are local to a machine. Never match a similarly named answer
  // on a different route just because the two message IDs happen to agree.
  const affected = correctionRows(
    text,
    candidates.map(({ row }) => row),
  );
  return candidates
    .filter(({ row }) => affected.includes(row))
    .map(({ board, row }) => ({
      environmentId: board.environmentId,
      projectId: board.projectId,
      coordinatorThreadId: board.coordinatorThreadId,
      statusId: row.id,
      openedAt: row.decision!.openedAt,
    }));
}

export const holdAssistantAnswers = Effect.fn("holdAssistantAnswers")(function* (
  text: string,
  boards: readonly AssistantStatusBoard[],
  hold: AssistantNeedsYouShape["hold"],
) {
  const targets = assistantCorrections(text, boards);
  const stop = /^(?:stop|cancel)(?: all)?[.!]?$/i.test(text.trim());
  if (
    !targets.length &&
    !stop &&
    !/\b(?:question|decision|approval|answer|correction|recommendation)\b/i.test(text)
  )
    return;
  const results = yield* Effect.forEach(
    targets,
    (target) =>
      hold ? hold(target).pipe(Effect.orElseSucceed(() => false)) : Effect.succeed(false),
    { concurrency: 4 },
  );
  const recorded = results.filter(Boolean).length;
  const guidance = [
    recorded
      ? "Holds recorded for " + recorded + " of " + targets.length + " matching answers."
      : "No decision hold confirmed.",
  ];
  if (targets.length > 1 && !stop)
    guidance.push("Clarify which Project and question you meant before proceeding.");
  if (!recorded || recorded < targets.length)
    guidance.push("Check unconfirmed deliveries with the owning coordinators.");
  guidance.push("Verify whether work already started. No replacement authorized.");
  return guidance.join(" ");
});
