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

export function statusHeaderItems<T>(input: {
  compactCoordinator: boolean;
  compactMenu: boolean;
  split: boolean;
  assistant: readonly T[];
  compact: readonly T[];
  center: readonly T[];
  status: T | null;
}) {
  const items = input.compactCoordinator
    ? []
    : input.compactMenu
      ? [...input.compact, ...input.assistant]
      : [...input.assistant, ...(input.split ? input.center : input.compact)];
  if (input.status) items.push(input.status);
  return items;
}

export function statusOpening(input: {
  approval: boolean;
  userInput: boolean;
  syncing: boolean;
  focused: boolean;
  composerReplaced: boolean;
}) {
  const blocked =
    input.approval || input.userInput || input.composerReplaced || input.syncing || !input.focused;
  return { tap: blocked ? "decline" : "open", notification: blocked ? "defer" : "open" } as const;
}

// Keep answers locked across modal dismissal until the command settles. Accepted
// versions may still be visible while the project snapshot catches up.
export function phoneAnswerStore() {
  type Draft = { picks: Picks; pending: readonly string[]; confirmed: readonly string[] };
  const empty: Draft = { picks: {}, pending: [], confirmed: [] };
  const drafts = new Map<string, Draft>();
  const listeners = new Set<() => void>();
  const read = (key: string) => drafts.get(key) ?? empty;
  function write(key: string, draft: Draft) {
    drafts.set(key, draft);
    for (const notify of listeners) notify();
  }
  return {
    read,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    change(key: string, picks: Picks) {
      write(key, { ...read(key), picks });
    },
    async submit(
      key: string,
      answers: ReturnType<typeof selectedAnswers>,
      send: () => Promise<void>,
    ) {
      const draft = read(key);
      const versions = answers.map((a) => a.openedAt);
      if (
        !versions.length ||
        versions.some((v) => draft.pending.includes(v) || draft.confirmed.includes(v))
      )
        return;
      write(key, { ...draft, pending: [...draft.pending, ...versions] });
      let accepted = false;
      try {
        await send();
        accepted = true;
      } finally {
        const latest = read(key);
        const picks = { ...latest.picks };
        if (accepted) for (const version of versions) delete picks[version];
        write(key, {
          picks,
          pending: latest.pending.filter((v) => !versions.includes(v)),
          confirmed: accepted ? [...latest.confirmed, ...versions] : latest.confirmed,
        });
      }
    },
  };
}
