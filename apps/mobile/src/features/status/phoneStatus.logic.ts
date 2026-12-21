import {
  type ProjectStatus,
  type ProjectStatusDecision,
  recommendedAnswerLabel,
  statusKindOf,
} from "@cp/contracts";

const rank = { deploy: 0, irreversible: 1, normal: 2 };

function compareQuestions(a: ProjectStatusDecision, b: ProjectStatusDecision) {
  return (
    rank[a.rank ?? "normal"] - rank[b.rank ?? "normal"] ||
    Date.parse(a.openedAt) - Date.parse(b.openedAt)
  );
}

export function phoneLine(status: ProjectStatus) {
  const questions =
    status.state === "needs-you"
      ? (status.questions ?? (status.decision ? [status.decision] : []))
          .filter((q) => !q.answeredAt && !q.heldAt)
          .sort(compareQuestions)
      : [];
  const outcomes = status.outcomes ?? [];
  const progress = outcomes.length
    ? outcomes.filter((o) => o.complete).length / outcomes.length
    : 0;
  const kind = statusKindOf(status);
  const stage = questions.length
    ? "question"
    : kind === "done"
      ? "done"
      : kind === "waiting" || kind === "your-move" || status.signal
        ? "stuck"
        : "working";
  return { status, questions, progress, stage, next: status.nextDeploy === true } as const;
}
export type PhoneLine = ReturnType<typeof phoneLine>;

const order = { question: 0, stuck: 1, working: 2, done: 3 };
export function phoneBoard(statuses: readonly ProjectStatus[]) {
  return statuses
    .filter((s) => !s.dismissedAt && !s.scheduleId)
    .map(phoneLine)
    .sort(
      (a, b) =>
        order[a.stage] - order[b.stage] ||
        (a.questions[0] && b.questions[0]
          ? compareQuestions(a.questions[0], b.questions[0])
          : b.progress - a.progress),
    );
}

export type Picks = Readonly<Record<string, { custom: string } | "recommended" | undefined>>;

// A live rewrite restamps openedAt. Never submit an old draft for the replacement.
export function selectedAnswers(questions: readonly ProjectStatusDecision[], picks: Picks) {
  return questions.flatMap((q) => {
    const pick = picks[q.openedAt];
    const response = pick === "recommended" ? recommendedAnswerLabel(q) : pick?.custom.trim();
    return response ? [{ openedAt: q.openedAt, response }] : [];
  });
}
