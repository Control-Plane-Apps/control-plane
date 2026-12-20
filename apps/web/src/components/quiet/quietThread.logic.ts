import { quietMessageGroups, quietStopList, quietItemLabel } from "@t3tools/contracts";
import type { AssistantNeedsYouEntry, QuietDecision, QuietThreadState } from "@t3tools/contracts";
import type { ChatMessage } from "../../types";
import type { WorkLogEntry } from "../../session-logic";

export function quietState(
  role: string | null,
  shell?: QuietThreadState,
  detail?: QuietThreadState,
) {
  if (role !== "coordinator") return;
  if (!detail || !shell) return shell ?? detail;
  return shell.revision > detail.revision ||
    (shell.revision === detail.revision && shell.readRevision > detail.readRevision)
    ? shell
    : detail;
}

// Never infer authorship from prose. A remote user and a user steering an
// automated turn both keep the entire conversation visible.
export function quietTimeline(
  state: QuietThreadState | undefined,
  messages: readonly ChatMessage[],
  work: readonly WorkLogEntry[],
) {
  const { visible, hidden, automated } = quietMessageGroups({ quietThread: state, messages });
  const details: WorkLogEntry[] = [];
  if (!state) return { messages, work, hidden, details, automated };
  const entries = work.filter((entry) => {
    if (
      !entry.turnId ||
      !automated.has(entry.turnId) ||
      entry.tone === "error" ||
      !/^(tool|task)\.(started|updated|completed|progress)$/.test(entry.sourceActivityKind ?? "") ||
      entry.requestKind ||
      entry.questionAnswer ||
      entry.assistantCard ||
      entry.sourceActivityKind?.endsWith(".requested")
    )
      return true;
    details.push(entry);
    return false;
  });
  return {
    messages: hidden.length ? visible : messages,
    work: details.length ? entries : work,
    hidden,
    details,
    automated,
  };
}

export function matchDecision(entries: readonly AssistantNeedsYouEntry[], target: QuietDecision) {
  const matches = entries.filter(({ projectId, status, environmentId, coordinatorThreadId, stale }) => {
    const decision = status.decision;
    return (
      !stale &&
      (target.environmentId === undefined || target.environmentId === environmentId) &&
      (target.coordinatorThreadId === undefined || target.coordinatorThreadId === coordinatorThreadId) &&
      projectId === target.projectId &&
      status.id === target.statusId &&
      decision.answeredAt === undefined &&
      decision.openedAt === target.openedAt &&
      decision.openedAt === target.version &&
      decision.question === target.question &&
      decision.recommendation === target.recommendation &&
      decision.answer === target.answer &&
      decision.deadline === target.deadline &&
      decision.why === target.why
    );
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export function quietPreview(state: QuietThreadState) {
  const stop = quietStopList(state).stops[0];
  if (stop) return quietItemLabel(stop);
  const previous = state.history.at(-1);
  const question = state.decisions.find(
    (d) => !previous?.decisions.some((old) => old.id === d.id && old.version === d.version),
  );
  const changed = state.items.find(
    (item) =>
      !previous?.items.some(
        (old) => old.id === item.id && old.text === item.text && old.kind === item.kind,
      ),
  );
  return (
    question?.question ?? changed?.text ?? state.decisions[0]?.question ?? state.items[0]?.text
  );
}
