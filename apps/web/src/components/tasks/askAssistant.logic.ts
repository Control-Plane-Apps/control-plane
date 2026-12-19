import type { AssistantLatestReply } from "@t3tools/client-runtime/state/assistant-ask";
import { parseAssistantTaskAsk, type OrchestrationSession } from "@t3tools/contracts";

import type { TasksView } from "./tasksRange";

// Fork-owned. Small helpers for the Tasks ask box. Sending, the latest reply
// and its task changes are shared with the phone in client-runtime's
// state/assistant-ask.

/** The ask box's placeholder for each range, before anything is asked. */
export function askPlaceholder(view: TasksView): string {
  switch (view) {
    case "today":
      return "Ask about today";
    case "week":
      return "Ask about this week";
    case "month":
      return "Ask about this month";
    case "year":
      return "Ask about this year";
    case "upcoming":
      return "Ask about what's coming up";
    default:
      return "Ask about your tasks";
  }
}

/** What the user typed, without the task tag line; the task's title when they typed nothing. */
export function askQuestionLabel(text: string): string {
  const parsed = parseAssistantTaskAsk(text);
  return parsed.text.trim() || parsed.task?.title || text.trim();
}

/**
 * The Assistant's turn ended in an error before it replied, such as when its
 * provider could not start. Without this the box would say Thinking forever.
 */
export function replyFailed(
  reply: Pick<AssistantLatestReply, "messageId" | "working"> | null,
  session: Pick<OrchestrationSession, "status"> | null | undefined,
): boolean {
  return (
    reply !== null && reply.messageId === null && !reply.working && session?.status === "error"
  );
}

/**
 * Identifies the reply the box shows, so closing it hides that reply until
 * the next one. A reply still on its way is keyed by its question.
 */
export function replyKey(reply: Pick<AssistantLatestReply, "messageId" | "prompt">): string {
  return reply.messageId ?? `asking:${reply.prompt ?? ""}`;
}
