import {
  latestQuietState,
  quietPageState,
  foldedAnswers,
  quietAssignmentState,
  quietActivityLabel,
  quietMessageGroups,
  TurnId,
  quietAssistantState,
  quietLine,
  quietFold,
  quietIntervals,
} from "@cp/contracts";
import type { AssistantNeedsYouEntry, QuietDecision, QuietThreadState } from "@cp/contracts";
import type { ChatMessage } from "../../types";
import type { WorkLogEntry } from "../../session-logic";
import { isCoordinatorWork, isCoordinationReceipt } from "@cp/client-runtime/work-log/presentation";

const foldable = (e: WorkLogEntry) =>
  !e.taskProposal &&
  !e.questionAnswer &&
  !e.assistantCard &&
  !e.sourceActivityKind?.startsWith("approval.") &&
  !e.sourceActivityKind?.startsWith("user-input.") &&
  (isCoordinatorWork(e.sourceActivityKind, e.tone) ||
    e.tone === "thinking" ||
    !!e.agentSpawn ||
    (!e.sourceActivityKind && (e.tone === "tool" || !!e.toolTitle || !!e.toolData)));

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

  // Provider commands already carry their own lifecycle and call identity. Never
  // attach another command's output by label, time proximity or shared turn.
  const receipts: WorkLogEntry[] = [];
  const remaining = new Map<string, ChatMessage>(hidden.map((m) => [m.id, m]));
  const seen = new Set<string>();
  for (const event of [...state.activity, ...foldedAnswers(state)]) {
    // Pulse details already have a disclosure on the published line.
    if (event.action === "Direct steer" || event.id.startsWith("pulse:") || seen.has(event.id))
      continue;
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
  const normal: WorkLogEntry[] = [];
  const folded: WorkLogEntry[] = [];
  for (const entry of work) {
    if (!foldable(entry)) {
      normal.push(entry);
      continue;
    }
    if (isCoordinationReceipt(entry.sourceActivityKind, entry.tone)) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
    }
    folded.push(entry);
  }
  const rows = [...folded, ...receipts].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const { before, tail } = quietIntervals(
    [...visible, ...normal.map((e) => ({ id: e.id, role: "system", createdAt: e.createdAt }))].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt),
    ),
    rows,
    undefined,
    true,
  );
  const fold = (id: string, entries: readonly WorkLogEntry[], active: boolean): WorkLogEntry => {
    // Count each agent only within the stretch containing its activity.
    const own = new Set(entries.map((e) => e.id));
    const events = state.activity.filter((e) => own.has("quiet:event:" + e.id));
    return {
      id,
      createdAt: entries[0]!.createdAt,
      turnId: null,
      tone: "tool",
      label: active ? "Coordinating agents" : quietFold(events),
      quietReceipt: { entries, active },
    };
  };
  const inline: WorkLogEntry[] = [];
  for (const [id, entries] of before) inline.push(fold("quiet:before:" + id, entries, false));
  // Work since the last direct message sits inline too, never in a footer above the composer.
  const active = state.activeCount > 0 || tail.some((e) => e.toolLifecycleStatus === "inProgress");
  if (tail.length) inline.push(fold("quiet:tail", tail, active));
  else if (state.activeCount > 0)
    inline.push({
      id: "quiet:tail",
      createdAt: [state.updatedAt, visible.at(-1)?.createdAt ?? "", normal.at(-1)?.createdAt ?? ""]
        .sort()
        .at(-1)!,
      turnId: null,
      tone: "tool",
      label: "Coordinating agents",
      quietReceipt: { entries: [], active: true },
    });
  return {
    messages: visible,
    work: [...normal, ...inline].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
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
