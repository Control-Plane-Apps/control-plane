import type { OrchestrationThread, Task, TaskId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  askAssistantMessageText,
  askReplyState,
  diffTaskChanges,
  replyParagraphs,
  taskChangeSummary,
  undoTaskChanges,
  type TaskUndoWriter,
} from "./askAssistant";

const today = { kind: "date", date: "2026-12-19" } as const;
const monday = { kind: "date", date: "2026-12-21" } as const;
const task = (id: string, extra: Partial<Task> = {}) =>
  ({ id: id as TaskId, title: id, status: "todo", home: today, ...extra }) as Task;

describe("the ask message", () => {
  it("leads with the view or the task so the Assistant knows what you mean", () => {
    expect(askAssistantMessageText("  What can wait? ", { kind: "view", label: "Today" })).toBe(
      "From Tasks, Today view:\n\nWhat can wait?",
    );
    expect(
      askAssistantMessageText("Draft it", {
        kind: "task",
        taskId: "t1" as TaskId,
        title: "Give Joe feedback",
      }),
    ).toBe('About the task "Give Joe feedback" (task t1), from Tasks:\n\nDraft it');
    // The chip removed: a plain message.
    expect(askAssistantMessageText("Hi", null)).toBe("Hi");
  });
});

describe("what the Assistant changed", () => {
  it("finds moved, finished, added and deleted tasks and ignores the rest", () => {
    const before = [task("a"), task("b"), task("c"), task("d")];
    const after = [
      task("a"),
      task("b", { home: monday }),
      task("c", { status: "completed" }),
      task("e"),
    ];
    const changes = diffTaskChanges(before, after);
    expect(changes.map((change) => [change.kind, change.task.id])).toEqual([
      ["changed", "b"],
      ["changed", "c"],
      ["added", "e"],
      ["removed", "d"],
    ]);
    expect(taskChangeSummary(changes)).toBe(
      "Moved 1 task, added 1 task, finished 1 task, deleted 1 task",
    );
    expect(diffTaskChanges(before, before)).toEqual([]);
  });

  it("says moved 4 tasks for the board's case", () => {
    const ids = ["a", "b", "c", "d"];
    const changes = diffTaskChanges(
      ids.map((id) => task(id)),
      ids.map((id) => task(id, { home: monday })),
    );
    expect(taskChangeSummary(changes)).toBe("Moved 4 tasks");
  });

  it("Undo writes every change back", async () => {
    const calls: string[] = [];
    const writer: TaskUndoWriter = {
      create: async (input) =>
        void calls.push(`create ${input.title} ${JSON.stringify(input.home)}`),
      patch: async (target, patch) => {
        calls.push(`patch ${target.id} ${JSON.stringify(patch)}`);
        return true;
      },
      delete: async (target) => {
        calls.push(`delete ${target.id}`);
        return true;
      },
    };
    const before = [task("b", { notes: "n" }), task("c"), task("d")];
    const after = [
      task("b", { home: monday, title: "B!" }),
      task("c", { status: "completed" }),
      task("e"),
    ];
    await undoTaskChanges(diffTaskChanges(before, after), writer);
    expect(calls.sort()).toEqual(
      [
        `patch b ${JSON.stringify({ title: "b", notes: "n", home: today })}`,
        `patch c ${JSON.stringify({ status: "todo" })}`,
        "delete e",
        `create d ${JSON.stringify(today)}`,
      ].sort(),
    );
  });
});

describe("reading the reply", () => {
  const message = (id: string, role: string, text: string, streaming = false) => ({
    id,
    role,
    text,
    streaming,
  });
  const thread = (messages: ReadonlyArray<unknown>, status: string | null = "ready") =>
    ({
      messages,
      session: status === null ? null : { status },
      latestTurn: null,
    }) as unknown as OrchestrationThread;

  it("waits while the message is only in the outbox", () => {
    expect(askReplyState(thread([]), "m1")).toEqual({ delivered: false, reply: "", working: true });
  });

  it("collects the Assistant's words after your message, up to the next one of yours", () => {
    const state = askReplyState(
      thread([
        message("old", "assistant", "Earlier"),
        message("m1", "user", "What can wait?"),
        message("r1", "reasoning", "hmm"),
        message("r2", "assistant", "Four of these can."),
        message("r3", "assistant", "Want me to move them?"),
        message("m2", "user", "Later question"),
        message("r4", "assistant", "Not this"),
      ]),
      "m1",
    );
    expect(state).toEqual({
      delivered: true,
      reply: "Four of these can.\n\nWant me to move them?",
      working: false,
    });
  });

  it("is still working while it streams or the turn runs", () => {
    expect(
      askReplyState(
        thread([message("m1", "user", "q"), message("r", "assistant", "Fo", true)]),
        "m1",
      ).working,
    ).toBe(true);
    expect(
      askReplyState(
        thread([message("m1", "user", "q"), message("r", "assistant", "Four")], "running"),
        "m1",
      ).working,
    ).toBe(true);
  });

  it("shows plain paragraphs", () => {
    expect(replyParagraphs("**Four** of [these](https://x) can.\n\n\n## Next\n`code`")).toEqual([
      "Four of these can.",
      "Next\ncode",
    ]);
  });
});
