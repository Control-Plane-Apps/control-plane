import {
  latestQuietState,
  quietPageState,
  quietAssignmentState,
  quietMessageGroups,
  quietAssistantState,
  quietLine,
} from "@cp/contracts";
import type { AssistantNeedsYouEntry, QuietDecision, QuietThreadState } from "@cp/contracts";
import type { ChatMessage } from "../../types";
import type { WorkLogEntry } from "../../session-logic";
import { coordinatorActivityVisible } from "@cp/client-runtime/work-log/presentation";

export function quietState(
  role: string | null,
  shell?: QuietThreadState,
  detail?: QuietThreadState,
  messages?: readonly ChatMessage[],
) {
  if (role !== "coordinator") return;
  const state = latestQuietState(shell, detail);
  return state && quietAssignmentState(messages ? quietPageState(state, messages) : state);
}

// Never infer authorship from prose. A remote user and a user steering an
// automated turn both keep the entire conversation visible.
export function quietTimeline(
  state: QuietThreadState | undefined,
  messages: readonly ChatMessage[],
  work: readonly WorkLogEntry[],
  assistant = false,
) {
  const { visible, hidden, automated } = quietMessageGroups({
    quietThread: state,
    messages,
    coordinator: !assistant,
  });
  if (!state) return { messages, work, hidden, automated };
  if (assistant)
    return {
      messages: visible,
      work: work.filter(
        (e) =>
          e.sourceActivityKind === "context-compaction" || !e.turnId || !automated.has(e.turnId),
      ),
      hidden: [],
      automated,
    };

  return {
    messages: visible,
    work: work.filter(
      (e) =>
        e.taskProposal ||
        e.questionAnswer ||
        e.assistantCard ||
        (!e.toolData &&
          !e.toolTitle &&
          !e.agentSpawn &&
          coordinatorActivityVisible(e.sourceActivityKind, e.tone)) ||
        e.sourceActivityKind?.startsWith("approval.") ||
        e.sourceActivityKind?.startsWith("user-input."),
    ),
    hidden,
    automated,
  };
}

export function matchDecision(entries: readonly AssistantNeedsYouEntry[], target: QuietDecision) {
  const matches = entries.filter(
    ({ projectId, status, environmentId, coordinatorThreadId, stale }) => {
      const decision = status.decision;
      return (
        !stale &&
        (target.environmentId === undefined || target.environmentId === environmentId) &&
        (target.coordinatorThreadId === undefined ||
          target.coordinatorThreadId === coordinatorThreadId) &&
        projectId === target.projectId &&
        status.id === target.statusId &&
        decision.answeredAt === undefined &&
        decision.openedAt === target.openedAt &&
        decision.openedAt === target.version &&
        decision.question === target.question &&
        decision.recommendation === target.recommendation &&
        decision.answer === target.answer &&
        decision.secondAnswer === target.secondAnswer &&
        decision.deadline === target.deadline &&
        decision.why === target.why
      );
    },
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function quietPreview(state: QuietThreadState, assistant = false) {
  return quietLine(assistant ? quietAssistantState(state) : state, assistant, Date.now())?.text;
}
