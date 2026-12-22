import { inactiveStatusDot } from "@cp/client-runtime/state/projectSummary";
import {
  type ProjectStatus,
  type ProjectStatusDecision,
  recommendedAnswerLabel,
  statusMark,
  statusMarkOrder as order,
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
    status.kind !== "your-move"
      ? (status.questions ?? (status.decision ? [status.decision] : []))
          .filter((q) => !q.answeredAt && !q.heldAt && q.response === undefined)
          .sort(compareQuestions)
      : [];
  const outcomes = status.outcomes ?? [];
  const progress = outcomes.length
    ? outcomes.filter((o) => o.complete).length / outcomes.length
    : 0;
  const stage = statusMark(status, questions.length > 0);
  return { status, questions, progress, stage, next: status.nextDeploy === true } as const;
}
export type PhoneLine = ReturnType<typeof phoneLine>;

const stageLabels = {
  question: "Needs you",
  stuck: "Action needed",

  queued: "Queued",
  working: "On track",
  done: "Done",
};

export function phoneLineLabel(line: PhoneLine) {
  return `${line.status.title}, ${stageLabels[line.stage]}`;
}

// Only the list changes identity on a tab switch. A move must keep the line's
// local drafts, which are already scoped to question versions by openedAt.
export function phoneStatusPageKey(thread: string, line: PhoneLine | undefined, next: boolean) {
  return JSON.stringify([thread, line?.status.id ?? next]);
}

// Consume the automatic opening once, including when the user is already
// reading Status. Hiding the card must not launch the same question.
export function decisionDeckAttempt(previous: string | null, key: string, statusOpen: boolean) {
  return { attempted: key, open: previous !== key && !statusOpen };
}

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

// Older owners only understand a single, versioned coordinator reply.
export function legacyQuestion(line: PhoneLine | undefined) {
  return line?.status.questions === undefined && line?.questions.length === 1
    ? line.status.decision
    : undefined;
}

export function phoneHeaderTarget(lines: readonly PhoneLine[]) {
  const waiting = lines.find((line) => line.questions.length);
  return waiting ? { statusId: waiting.status.id, openedAt: waiting.questions[0]?.openedAt } : {};
}

export function phoneInactiveDot(lines: readonly PhoneLine[], next: boolean) {
  return inactiveStatusDot(lines, (l) => (l.next !== next ? l.stage : undefined));
}
