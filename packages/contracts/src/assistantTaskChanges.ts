import * as Schema from "effect/Schema";

import { IsoDateTime, TurnId } from "./baseSchemas.ts";
import { TaskId } from "./taskId.ts";
import { Task } from "./tasks.ts";

// Fork-owned. Talk to the Assistant from Tasks: a message can carry one task,
// and every task write the Assistant makes is logged on its thread under the
// turn that made it, so a reply can offer one Undo for all of them.

// ── Asking about a task ─────────────────────────────────────────────

const TASK_TAG = /\n*\[Task: (.+) \(task ([^\s()]+)\)\]\s*$/;

/** The text sent when the user asks the Assistant about one task: their words, then a task tag line. */
export function assistantTaskAskText(text: string, task: Pick<Task, "id" | "title">): string {
  const title = task.title.replace(/\s+/g, " ").replace(/[[\]]/g, "").trim();
  const tag = `[Task: ${title} (task ${task.id})]`;
  const body = text.trim();
  return body.length === 0 ? tag : `${body}\n\n${tag}`;
}

/** Splits a sent message into the user's words and the task it was tagged with, if any. */
export function parseAssistantTaskAsk(text: string): {
  readonly text: string;
  readonly task: { readonly id: TaskId; readonly title: string } | null;
} {
  const match = TASK_TAG.exec(text);
  if (match === null) return { text, task: null };
  return {
    text: text.slice(0, match.index).trimEnd(),
    task: { id: TaskId.make(match[2]!), title: match[1]! },
  };
}

// ── The Assistant's task changes, per turn ──────────────────────────

/** A thread activity listing the tasks one Assistant tool call wrote. */
export const ASSISTANT_TASK_CHANGE_ACTIVITY_KIND = "assistant.task-change";
/** A thread activity recording that the user undid a turn's task changes. */
export const ASSISTANT_TASK_UNDO_ACTIVITY_KIND = "assistant.task-undo";

export const AssistantTaskChangeKind = Schema.Literals([
  "added",
  "edited",
  "moved",
  "completed",
  "reopened",
  "cancelled",
  "deleted",
  "restored",
]);
export type AssistantTaskChangeKind = typeof AssistantTaskChangeKind.Type;

export const AssistantTaskChangeEntry = Schema.Struct({
  taskId: TaskId,
  title: Schema.String,
  change: AssistantTaskChangeKind,
  /** The record before this write, or null when the write created it. */
  before: Schema.NullOr(Task),
  /** `updatedAt` of the record this write left, or null when it removed it. */
  afterUpdatedAt: Schema.NullOr(IsoDateTime),
});
export type AssistantTaskChangeEntry = typeof AssistantTaskChangeEntry.Type;

/** Payload of the `assistant.task-change` activity. */
export const AssistantTaskChangePayload = Schema.Struct({
  changes: Schema.Array(AssistantTaskChangeEntry),
});
export type AssistantTaskChangePayload = typeof AssistantTaskChangePayload.Type;

/** Payload of the `assistant.task-undo` activity. */
export const AssistantTaskUndoPayload = Schema.Struct({
  turnId: TurnId,
  /** Tasks put back as they were. */
  reverted: Schema.Array(TaskId),
  /** Tasks left alone because they changed again after the Assistant's write. */
  skipped: Schema.Array(TaskId),
});
export type AssistantTaskUndoPayload = typeof AssistantTaskUndoPayload.Type;

type ChangeRecord = Pick<Task, "status" | "home" | "orderKey" | "proposal">;

/** What one write did to a task, from its record before and after. */
export function assistantTaskChangeKind(
  before: ChangeRecord | null,
  after: ChangeRecord | null,
  restoring: boolean,
): AssistantTaskChangeKind {
  if (after === null) return "deleted";
  if (before === null) return restoring ? "restored" : "added";
  const waiting = (task: ChangeRecord) =>
    task.proposal !== undefined && task.proposal.acceptedAt === undefined;
  if (waiting(before) && !waiting(after)) return "added";
  if (before.status !== after.status) {
    if (after.status === "completed") return "completed";
    if (after.status === "cancelled") return "cancelled";
    return "reopened";
  }
  if (
    JSON.stringify(before.home) !== JSON.stringify(after.home) ||
    (before.orderKey ?? null) !== (after.orderKey ?? null)
  ) {
    return "moved";
  }
  return "edited";
}
