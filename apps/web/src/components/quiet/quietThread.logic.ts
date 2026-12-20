import { quietVisibleMessages } from "@t3tools/contracts";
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
  const automated = new Set<string>();
  if (!state) return { messages, work, hidden: [], details: [], automated };
  for (const event of state.activity) {
    if (event.action === "Agent turn" && event.turnId) automated.add(event.turnId);
  }
  const direct = new Set<string>();
  for (const message of messages) {
    if (!message.turnId) continue;
    if (message.quiet) automated.add(message.turnId);
    if (
      message.role === "user" &&
      !(
        message.source?.kind === "agent" &&
        message.source.quietOrigin &&
        !message.source.scheduleId
      )
    )
      direct.add(message.turnId);
  }
  for (const id of direct) automated.delete(id);
  const allowed = new Set(quietVisibleMessages({ quietThread: state, messages }));
  const hidden: ChatMessage[] = [];
  const details: WorkLogEntry[] = [];
  const visible = messages.filter((message) => {
    if (
      allowed.has(message) ||
      (message.role !== "user" && message.turnId && direct.has(message.turnId))
    )
      return true;
    hidden.push(message);
    return false;
  });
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
  const matches = entries.filter(({ projectId, status }) => {
    const decision = status.decision;
    return (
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
