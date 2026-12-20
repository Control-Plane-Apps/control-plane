import { quietConversation } from "../threads/quietThread";
import {
  describeAssistantTaskChanges,
  selectAssistantLatestReply,
  type AssistantLatestReply,
} from "@t3tools/client-runtime/state/assistant-ask";
import type { OrchestrationThread, TaskId } from "@t3tools/contracts";

// Fork-owned. Talk to the Assistant from Tasks (boards Ask-Phone*), the phone
// side of the shared `assistant-ask` model the desktop Tasks box uses: what
// the reply sheet shows for the ask you sent, and its Undo line. Pure, so it
// is tested on its own.

/** The task chip in the ask composer, when you ask about one task. */
export interface AskTask {
  readonly taskId: TaskId;
  readonly title: string;
}

/** The reply sheet's ask pill: "Ask about this task" or "Ask anything". */
export function askPillPlaceholder(task: AskTask | null): string {
  return task === null ? "Ask anything" : "Ask about this task";
}

type ReplyThread = Pick<
  OrchestrationThread,
  "messages" | "latestTurn" | "session" | "activities" | "quietThread"
>;

export interface AskSheetState {
  /** The server has your message (it is in the thread, not only in the outbox). */
  readonly delivered: boolean;
  /** The Assistant's latest reply, once your message is in the thread. */
  readonly reply: AssistantLatestReply | null;
  /** Still answering: not delivered, the turn runs, or nothing written yet. */
  readonly working: boolean;
}

/**
 * The sheet for one ask: until your message reaches the thread the latest
 * reply is an older one, so the sheet waits; after that it shows the
 * Assistant's latest reply, as the desktop box does.
 */
export function askSheetState(thread: ReplyThread | null, messageId: string): AskSheetState {
  if (thread === null || !thread.messages.some((message) => message.id === messageId)) {
    return { delivered: false, reply: null, working: true };
  }
  const reply = selectAssistantLatestReply({
    ...thread,
    ...quietConversation(thread, thread.quietThread, true),
  });
  return {
    delivered: true,
    reply,
    working: reply === null || reply.working || reply.messageId === null || reply.streaming,
  };
}

/**
 * The line under the reply, beside Undo: what the Assistant changed in this
 * turn ("Moved 4 tasks"), "Undone" once undone, or null with nothing to show.
 */
export function askUndoLine(reply: AssistantLatestReply | null): string | null {
  if (reply === null || reply.changes.length === 0) return null;
  if (reply.undone) return "Undone";
  if (!reply.canUndo) return null;
  return describeAssistantTaskChanges(reply.changes);
}

/**
 * The sheet shows the reply as plain paragraphs; the full Assistant chat
 * renders the rest. Markdown marks that would read as noise are dropped.
 */
export function replyParagraphs(text: string): ReadonlyArray<string> {
  return text
    .split(/\n{2,}/)
    .map((paragraph) =>
      paragraph
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/(\*\*|__|`)/g, "")
        .replace(/^#{1,6}\s+/gm, "")
        .trim(),
    )
    .filter((paragraph) => paragraph.length > 0);
}
