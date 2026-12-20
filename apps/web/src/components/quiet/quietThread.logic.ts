import {
  quietActivityLabel,
  quietMessageGroups,
  TurnId,
  quietAssistantState,
  quietLine,
  quietFold,
  quietIntervals,
} from "@t3tools/contracts";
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
  assistant = false,
) {
  const { visible, hidden, automated } = quietMessageGroups({ quietThread: state, messages });
  if (!state) return { messages, work, hidden, automated, tail: [], lastSend: undefined };
  const normal = work.filter(
    (e) =>
      !e.turnId ||
      !automated.has(e.turnId) ||
      (!assistant && (e.tone === "error" || e.sourceActivityKind?.startsWith("approval."))),
  );
  if (assistant)
    return {
      messages: visible,
      work: normal,
      hidden: [],
      automated,
      tail: [],
      lastSend: undefined,
    };

  // Provider commands already carry their own lifecycle and call identity. Never
  // attach another command's output by label, time proximity or shared turn.
  const receipts: WorkLogEntry[] = [];
  const remaining = new Map<string, ChatMessage>(hidden.map((m) => [m.id, m]));
  const seen = new Set<string>();
  for (const event of state.activity) {
    if (event.action === "Direct steer" || seen.has(event.id)) continue;
    seen.add(event.id);
    // Scoped reports retain the original message id as the event id.
    const messageId = event.messageId ?? (event.action === "Reported" ? event.id : undefined);
    const message = messageId ? remaining.get(messageId) : undefined;
    if (message) remaining.delete(message.id);
    const threadId =
      event.threadId ?? (message?.source?.kind === "agent" ? message.source.threadId : undefined);
    const result = message?.text || event.result;
    receipts.push({
      id: "quiet:event:" + event.id,
      createdAt: message?.createdAt ?? event.at,
      turnId: message?.turnId ?? (event.turnId ? TurnId.make(event.turnId) : null),
      tone: "tool",
      label: quietActivityLabel(event, result),
      ...(result ? { detail: result } : {}),
      quietReceipt: threadId ? { threadId } : {},
    });
  }
  for (const message of remaining.values()) {
    const source = message.source?.kind === "agent" ? message.source : undefined;
    receipts.push({
      id: "quiet:message:" + message.id,
      createdAt: message.createdAt,
      turnId: message.turnId ?? null,
      tone: "tool",
      label: quietActivityLabel(
        {
          source: source ? (source.threadTitle ?? "Agent") : "",
          action: source
            ? "Reported"
            : message.role === "reasoning"
              ? "Thought"
              : "Assistant update",
          at: message.createdAt,
        },
        message.text,
      ),
      detail: message.text,
      quietReceipt: source?.threadId ? { threadId: source.threadId } : {},
    });
  }
  const rows = [
    ...work.filter(
      (e) =>
        e.turnId &&
        automated.has(e.turnId) &&
        e.tone !== "error" &&
        !e.sourceActivityKind?.startsWith("approval."),
    ),
    ...receipts,
  ]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(-200);
  const { before, tail, lastSend } = quietIntervals(
    visible,
    rows,
    (e) => e.toolLifecycleStatus === "inProgress",
  );
  const folded: WorkLogEntry[] = [];
  for (const [id, entries] of before) {
    const events = state.activity.filter(
      (e) =>
        e.action !== "Direct steer" &&
        e.at >= entries[0]!.createdAt &&
        e.at <= entries.at(-1)!.createdAt,
    );
    folded.push({
      id: "quiet:before:" + id,
      createdAt: entries[0]!.createdAt,
      turnId: null,
      tone: "tool",
      label: events.length ? quietFold(events) : "Coordinated work",
      quietReceipt: { entries },
    });
  }
  return {
    messages: visible,
    work: folded.length
      ? [...normal, ...folded].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      : normal,
    hidden,
    automated,
    tail,
    lastSend,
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
  return quietLine(assistant ? quietAssistantState(state) : state, assistant)?.text;
}
