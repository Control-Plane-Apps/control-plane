import { isRecommendationPending } from "./projectStatus.logic";
import {
  AuthOrchestrationOperateScope,
  recommendedAnswerLabel,
  showsYourMoveAsStuck,
  type AuthSessionState,
  type ProjectStatus,
  type ProjectStatusDecision,
} from "@cp/contracts";

const ranks = { deploy: 0, irreversible: 1, normal: 2 };
function compareQuestions(a: ProjectStatusDecision, b: ProjectStatusDecision) {
  return (
    ranks[a.rank ?? "normal"] - ranks[b.rank ?? "normal"] ||
    Date.parse(a.openedAt) - Date.parse(b.openedAt)
  );
}
export function openQuestions(row: ProjectStatus) {
  if (row.kind === "your-move") return [];
  return (row.questions ?? (row.decision ? [row.decision] : []))
    .filter((q) => !q.answeredAt && !q.heldAt && q.response === undefined)
    .sort(compareQuestions);
}
export function cardLine(row: ProjectStatus) {
  const questions = openQuestions(row);
  const yourMove = !questions.length && showsYourMoveAsStuck(row);
  const progress = row.outcomes?.length
    ? row.outcomes.filter((o) => o.complete).length / row.outcomes.length
    : 0;
  const state = questions.length
    ? "question"
    : row.state === "done"
      ? "done"
      : row.signal || row.kind === "waiting" || yourMove
        ? "stuck"
        : row.state === "queued"
          ? "queued"
          : "working";
  return { row, questions, progress, state, yourMove } as const;
}
export type CardLine = ReturnType<typeof cardLine>;
const order = { question: 0, stuck: 1, working: 2, queued: 3, done: 4 };
export function cardLines(rows: readonly ProjectStatus[]) {
  return rows
    .filter((row) => !row.scheduleId && !row.dismissedAt)
    .map(cardLine)
    .sort((a, b) => {
      const left = a.questions[0],
        right = b.questions[0];
      if (left && right) return compareQuestions(left, right);
      return (
        order[a.state] - order[b.state] ||
        Number(b.yourMove) - Number(a.yourMove) ||
        b.progress - a.progress
      );
    });
}
export type Choices = Readonly<Record<string, { custom: boolean; text: string }>>;
export function selectedAnswers(questions: readonly ProjectStatusDecision[], choices: Choices) {
  return questions.flatMap((q) => {
    const choice = choices[q.openedAt];
    const response = choice?.custom ? choice.text.trim() : choice ? recommendedAnswerLabel(q) : "";
    return response ? [{ openedAt: q.openedAt, response }] : [];
  });
}

export function canWriteStatusCard(
  supported: boolean,
  desktopPrimary: boolean,
  session: Pick<AuthSessionState, "authenticated" | "scopes"> | null,
) {
  return (
    supported &&
    (desktopPrimary ||
      (session?.authenticated === true &&
        session.scopes?.includes(AuthOrchestrationOperateScope) === true))
  );
}

// A 0.0.139 board has exactly one decision per line. Never reinterpret a
// multi-question row or a stale click as permission to send its first answer.
export function currentLegacyDecision(shown: ProjectStatus, current: ProjectStatus | undefined) {
  return (
    current?.id === shown.id &&
    current.decision?.openedAt === shown.decision?.openedAt &&
    isOpenDecision(current)
  );
}

function isOpenDecision(current: ProjectStatus) {
  const decision = current.decision;
  if (
    !decision ||
    current.dismissedAt ||
    current.scheduleId ||
    decision.answeredAt ||
    decision.heldAt ||
    decision.response !== undefined
  )
    return false;
  const questions = openQuestions(current);
  return questions.length === 1 && questions[0]?.openedAt === decision.openedAt;
}

// Queue retries may deliver their own entry. No other reply may own that version.
export function canDeliverDecision(
  reply: { statusId: string; revision: number },
  current: ProjectStatus | undefined,
  queue: readonly { id: string; prompt: string }[],
  sentKeys: ReadonlySet<string>,
  ownId?: string,
) {
  if (
    !current?.decision ||
    current.id !== reply.statusId ||
    Date.parse(current.decision.openedAt) !== reply.revision ||
    !isOpenDecision(current)
  )
    return false;
  return !isRecommendationPending({
    status: current,
    queue: ownId === undefined ? queue : queue.filter((entry) => entry.id !== ownId),
    sentKeys,
  });
}
