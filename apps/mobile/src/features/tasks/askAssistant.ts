import type { OrchestrationThread, Task, TaskHome, TaskId, TaskPatch } from "@t3tools/contracts";

// Fork-owned. Talk to the Assistant from Tasks (boards Ask-Phone*): what the
// message says, what the Assistant changed in the list while it answered, and
// how to read its reply from the one Assistant thread. Pure, so it is tested
// on its own; the screens send through the normal thread outbox.

/** The chip in the ask composer: the Tasks view you are on, or one task. */
export type AskContext =
  | { readonly kind: "view"; readonly label: string }
  | { readonly kind: "task"; readonly taskId: TaskId; readonly title: string };

/** The Assistant reads the chip as a first line, so it knows which tasks you mean. */
export function askAssistantMessageText(text: string, context: AskContext | null): string {
  const body = text.trim();
  if (context === null) return body;
  const lead =
    context.kind === "view"
      ? `From Tasks, ${context.label} view:`
      : `About the task "${context.title}" (task ${context.taskId}), from Tasks:`;
  return `${lead}\n\n${body}`;
}

/** The reply sheet's ask pill: "Ask about today", "Ask about this task". */
export function askPillPlaceholder(context: AskContext | null): string {
  if (context === null) return "Ask anything";
  if (context.kind === "task") return "Ask about this task";
  return `Ask about ${context.label.toLowerCase()}`;
}

// ── What the Assistant changed ─────────────────────────────────────

type TaskFields = Pick<Task, "id" | "title" | "notes" | "status" | "home" | "recurrence" | "links">;

export type TaskChange =
  | { readonly kind: "added"; readonly task: TaskFields }
  | { readonly kind: "removed"; readonly task: TaskFields }
  | {
      readonly kind: "changed";
      readonly task: TaskFields;
      /** The fields as they were before, the ones Undo writes back. */
      readonly before: TaskPatch;
      readonly moved: boolean;
      readonly finished: boolean;
    };

function sameHome(a: TaskHome, b: TaskHome): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The tasks the list gained, lost or changed between two snapshots: the list
 * when you sent and the list once the Assistant's turn settled. Only what a
 * user sees and Undo can write back: title, notes, status and home.
 */
export function diffTaskChanges(
  before: ReadonlyArray<TaskFields>,
  after: ReadonlyArray<TaskFields>,
): ReadonlyArray<TaskChange> {
  const was = new Map(before.map((task) => [task.id, task]));
  const now = new Map(after.map((task) => [task.id, task]));
  const changes: TaskChange[] = [];
  for (const task of after) {
    const old = was.get(task.id);
    if (old === undefined) {
      changes.push({ kind: "added", task });
      continue;
    }
    const patch: { -readonly [K in keyof TaskPatch]: TaskPatch[K] } = {};
    if (old.title !== task.title) patch.title = old.title;
    if (old.notes !== task.notes) patch.notes = old.notes ?? "";
    if (old.status !== task.status) patch.status = old.status;
    const moved = !sameHome(old.home, task.home);
    if (moved) patch.home = old.home;
    if (Object.keys(patch).length === 0) continue;
    changes.push({
      kind: "changed",
      task,
      before: patch,
      moved,
      finished: old.status === "todo" && task.status !== "todo",
    });
  }
  for (const task of before) {
    if (!now.has(task.id)) changes.push({ kind: "removed", task });
  }
  return changes;
}

function count(n: number, verb: string): string {
  return `${verb} ${n} ${n === 1 ? "task" : "tasks"}`;
}

/** One line under the reply, beside Undo: "Moved 4 tasks", "Added 1 task, finished 2 tasks". */
export function taskChangeSummary(changes: ReadonlyArray<TaskChange>): string {
  let added = 0;
  let removed = 0;
  let moved = 0;
  let finished = 0;
  let edited = 0;
  for (const change of changes) {
    if (change.kind === "added") added++;
    else if (change.kind === "removed") removed++;
    else if (change.finished) finished++;
    else if (change.moved) moved++;
    else edited++;
  }
  const parts = [
    moved > 0 ? count(moved, "moved") : null,
    added > 0 ? count(added, "added") : null,
    finished > 0 ? count(finished, "finished") : null,
    removed > 0 ? count(removed, "deleted") : null,
    edited > 0 ? count(edited, "changed") : null,
  ].filter((part): part is string => part !== null);
  const line = parts.join(", ");
  return line.charAt(0).toUpperCase() + line.slice(1);
}

/** The writes Undo needs, kept free of the task store so they are easy to check. */
export interface TaskUndoWriter {
  readonly create: (input: {
    readonly title: string;
    readonly home: TaskHome;
    readonly notes?: string;
    readonly recurrence?: Task["recurrence"];
    readonly links?: Task["links"];
  }) => Promise<unknown>;
  readonly patch: (task: Pick<Task, "id" | "title">, patch: TaskPatch) => Promise<boolean>;
  readonly delete: (task: Pick<Task, "id" | "title">) => Promise<boolean>;
}

/** Puts every change back: added tasks go, deleted ones come back, the rest return to how they were. */
export async function undoTaskChanges(
  changes: ReadonlyArray<TaskChange>,
  writer: TaskUndoWriter,
): Promise<void> {
  await Promise.all(
    changes.map((change) => {
      switch (change.kind) {
        case "added":
          return writer.delete(change.task);
        case "removed": {
          const { title, home, notes, recurrence, links } = change.task;
          return writer.create({
            title,
            home,
            ...(notes !== undefined ? { notes } : {}),
            ...(recurrence !== undefined ? { recurrence } : {}),
            ...(links !== undefined ? { links } : {}),
          });
        }
        case "changed":
          return writer.patch(change.task, change.before);
      }
    }),
  );
}

// ── Reading the reply ──────────────────────────────────────────────

type ReplyThread = Pick<OrchestrationThread, "messages" | "session" | "latestTurn">;

export interface AskReplyState {
  /** The server has the message (it is in the thread, not only in the outbox). */
  readonly delivered: boolean;
  /** The Assistant's words after your message, so far. */
  readonly reply: string;
  /** Still answering: the turn runs, or the message waits its turn. */
  readonly working: boolean;
}

/** Your message in the thread and the Assistant's reply after it. */
export function askReplyState(thread: ReplyThread | null, messageId: string): AskReplyState {
  const messages = thread?.messages ?? [];
  const at = messages.findIndex((message) => message.id === messageId);
  if (at < 0) return { delivered: false, reply: "", working: true };
  const replies: string[] = [];
  let streaming = false;
  for (let index = at + 1; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "user") break;
    if (message.role !== "assistant") continue;
    if (message.streaming) streaming = true;
    const text = message.text.trim();
    if (text.length > 0) replies.push(text);
  }
  const status = thread?.session?.status;
  const running =
    status === "running" || status === "starting" || thread?.latestTurn?.state === "running";
  return {
    delivered: true,
    reply: replies.join("\n\n"),
    working: streaming || running || replies.length === 0,
  };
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
