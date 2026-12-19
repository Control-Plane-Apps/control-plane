import {
  ASSISTANT_TASK_CHANGE_ACTIVITY_KIND,
  ASSISTANT_TASK_UNDO_ACTIVITY_KIND,
  AssistantTaskChangePayload,
  assistantTaskAskText,
  isAgentOriginatedUserMessage,
  parseAssistantTaskAsk,
  type AssistantTaskChangeKind,
  type MessageId,
  type OrchestrationThread,
  type Task,
  type TaskHandoff,
  type TaskId,
  type TurnId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { sendDeliveredHandoff, type HandoffDelivery } from "./taskViews.ts";

// Fork-owned. Talk to the Assistant from Tasks, shared by the desktop Tasks
// box and the phone sheet: sending (optionally about one task), the latest
// reply the box shows, and the task changes that reply's Undo reverts.

/** One task the Assistant changed in a reply, collapsed to what the user sees. */
export interface AssistantTaskChange {
  readonly taskId: TaskId;
  readonly title: string;
  readonly change: AssistantTaskChangeKind;
}

/** What the small Assistant box shows. */
export interface AssistantLatestReply {
  readonly promptId: MessageId | null;
  /** The user's message this reply answers, task tag removed; null if none is in the thread. */
  readonly prompt: string | null;
  /** The task the prompt was about, if it was tagged. */
  readonly promptTask: { readonly id: TaskId; readonly title: string } | null;
  /** The reply message, or null while the Assistant has not written yet. */
  readonly messageId: MessageId | null;
  readonly turnId: TurnId | null;
  readonly text: string;
  /** The reply text is still arriving. */
  readonly streaming: boolean;
  /** The Assistant is working on this turn (true before any reply text too). */
  readonly working: boolean;
  /** Tasks the Assistant changed in this turn. */
  readonly changes: ReadonlyArray<AssistantTaskChange>;
  /** The user already undid this turn's task changes. */
  readonly undone: boolean;
  /** Show Undo: the turn is done, changed tasks and was not undone. */
  readonly canUndo: boolean;
}

type ReplyThread = Pick<OrchestrationThread, "messages" | "latestTurn" | "session" | "activities">;

const isChangePayload = Schema.is(AssistantTaskChangePayload);

/**
 * The tasks the Assistant changed in one turn, one entry per task in the
 * order first touched. A task added then deleted in the same turn is left
 * out; otherwise an add or restore stays an add or restore, and anything
 * else shows its last change.
 */
export function collectTurnTaskChanges(
  activities: OrchestrationThread["activities"],
  turnId: TurnId,
): ReadonlyArray<AssistantTaskChange> {
  const byTask = new Map<string, { first: AssistantTaskChange; last: AssistantTaskChange }>();
  for (const activity of activities) {
    if (activity.turnId !== turnId || activity.kind !== ASSISTANT_TASK_CHANGE_ACTIVITY_KIND) {
      continue;
    }
    if (!isChangePayload(activity.payload)) continue;
    for (const entry of activity.payload.changes) {
      const change = { taskId: entry.taskId, title: entry.title, change: entry.change };
      const seen = byTask.get(entry.taskId);
      byTask.set(entry.taskId, { first: seen?.first ?? change, last: change });
    }
  }
  const result: AssistantTaskChange[] = [];
  for (const { first, last } of byTask.values()) {
    const created = first.change === "added" || first.change === "restored";
    if (created && last.change === "deleted") continue;
    result.push(created ? { ...last, change: first.change } : last);
  }
  return result;
}

/** Whether the user already undid a turn's task changes. */
export function isTurnTaskChangesUndone(
  activities: OrchestrationThread["activities"],
  turnId: TurnId,
): boolean {
  return activities.some(
    (activity) => activity.kind === ASSISTANT_TASK_UNDO_ACTIVITY_KIND && activity.turnId === turnId,
  );
}

/**
 * The Assistant's latest reply in its thread, with the message it answers,
 * whether it is still working, and the task changes its Undo reverts. Null
 * for a thread with nothing to show yet.
 */
export function selectAssistantLatestReply(
  thread: ReplyThread | null | undefined,
): AssistantLatestReply | null {
  if (thread == null) return null;
  const messages = thread.messages;
  const running =
    thread.latestTurn?.state === "running" ||
    thread.session?.status === "running" ||
    thread.session?.status === "starting";
  const lastReplyIndex = messages.findLastIndex((message) => message.role === "assistant");
  const lastPromptIndex = messages.findLastIndex(
    (message) => message.role === "user" && !isAgentOriginatedUserMessage(message),
  );
  const reply = lastReplyIndex >= 0 ? messages[lastReplyIndex]! : null;
  // A prompt after the last reply is still being answered: the box shows it, working.
  const pending = lastPromptIndex > lastReplyIndex;
  const current = pending ? null : reply;
  const promptIndex = pending
    ? lastPromptIndex
    : messages.findLastIndex(
        (message, index) =>
          index < lastReplyIndex &&
          message.role === "user" &&
          !isAgentOriginatedUserMessage(message),
      );
  if (current === null && promptIndex < 0) return null;
  const parsed = promptIndex >= 0 ? parseAssistantTaskAsk(messages[promptIndex]!.text) : null;
  const turnId =
    current?.turnId ?? (pending && running ? (thread.latestTurn?.turnId ?? null) : null);
  const working = running && (pending || (turnId !== null && thread.latestTurn?.turnId === turnId));
  const changes = turnId === null ? [] : collectTurnTaskChanges(thread.activities, turnId);
  const undone = turnId !== null && isTurnTaskChangesUndone(thread.activities, turnId);
  return {
    promptId: messages[promptIndex]?.id ?? null,
    prompt: parsed === null ? null : parsed.text,
    promptTask: parsed?.task ?? null,
    messageId: current?.id ?? null,
    turnId,
    text: current?.text ?? "",
    streaming: current?.streaming ?? false,
    working,
    changes,
    undone,
    canUndo: !working && !undone && changes.length > 0,
  };
}

const CHANGE_VERBS: Record<AssistantTaskChangeKind, string> = {
  added: "Added",
  edited: "Edited",
  moved: "Moved",
  completed: "Completed",
  reopened: "Reopened",
  cancelled: "Cancelled",
  deleted: "Deleted",
  restored: "Restored",
};

/** A short line for the changes: "Moved “Call Dana”" or "Moved 2 tasks, added 1". */
export function describeAssistantTaskChanges(changes: ReadonlyArray<AssistantTaskChange>): string {
  if (changes.length === 0) return "";
  if (changes.length === 1) {
    const only = changes[0]!;
    return `${CHANGE_VERBS[only.change]} “${only.title}”`;
  }
  const counts = new Map<AssistantTaskChangeKind, number>();
  for (const change of changes) counts.set(change.change, (counts.get(change.change) ?? 0) + 1);
  return [...counts]
    .map(([kind, count], index) => {
      const verb = index === 0 ? CHANGE_VERBS[kind] : CHANGE_VERBS[kind].toLowerCase();
      return index === 0
        ? `${verb} ${count} ${count === 1 ? "task" : "tasks"}`
        : `${verb} ${count}`;
    })
    .join(", ");
}

/**
 * Sends the user's words to the Assistant, optionally about one task. A task
 * with no words is handed over exactly as Hand to Assistant does; words with
 * a task carry a task tag line the Assistant reads (and chat views hide with
 * `parseAssistantTaskAsk`). Resolves to whether it was sent.
 */
export async function sendAskAssistant<T extends Pick<Task, "id" | "title">>(input: {
  readonly text: string;
  readonly task: T | null;
  readonly threadId: TaskHandoff["threadId"];
  readonly at: string;
  readonly uuid: string;
  readonly sendText: (text: string) => Promise<boolean>;
  readonly handOff: (task: T, handoff: TaskHandoff, delivery?: HandoffDelivery) => Promise<boolean>;
}): Promise<boolean> {
  const text = input.text.trim();
  if (text.length === 0) {
    if (input.task === null) return false;
    return sendDeliveredHandoff([input.task], input.threadId, input.at, input.uuid, input.handOff);
  }
  return input.sendText(input.task === null ? text : assistantTaskAskText(text, input.task));
}
