import {
  ASSISTANT_TASK_CHANGE_ACTIVITY_KIND,
  ASSISTANT_TASK_UNDO_ACTIVITY_KIND,
  EventId,
  MessageId,
  TaskId,
  ThreadId,
  TurnId,
  assistantTaskAskText,
  parseAssistantTaskAsk,
  type AssistantTaskChangeKind,
  type OrchestrationMessage,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
  type Task,
  type TaskHandoff,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeAssistantTaskChanges,
  selectAssistantLatestReply,
  sendAskAssistant,
} from "./assistantAsk.ts";

const AT = "2026-12-19T12:00:00.000Z";
const TURN = TurnId.make("turn-1");
const NEXT = TurnId.make("turn-2");

let seq = 0;
function message(
  role: "user" | "assistant",
  text: string,
  turnId: TurnId | null,
  extra: Partial<OrchestrationMessage> = {},
): OrchestrationMessage {
  return {
    id: MessageId.make(`m-${(seq += 1)}`),
    role,
    text,
    turnId,
    streaming: false,
    createdAt: AT,
    updatedAt: AT,
    ...extra,
  };
}

function change(
  turnId: TurnId,
  changes: ReadonlyArray<{ id: string; change: AssistantTaskChangeKind }>,
): OrchestrationThreadActivity {
  return {
    id: EventId.make(`a-${(seq += 1)}`),
    tone: "info",
    kind: ASSISTANT_TASK_CHANGE_ACTIVITY_KIND,
    summary: "Task changed",
    turnId,
    createdAt: AT,
    payload: {
      changes: changes.map((entry) => ({
        taskId: entry.id,
        title: `Task ${entry.id}`,
        change: entry.change,
        before: null,
        afterUpdatedAt: entry.change === "deleted" ? null : AT,
      })),
    },
  };
}

function thread(
  input: Partial<Pick<OrchestrationThread, "messages" | "activities" | "latestTurn" | "session">>,
) {
  return {
    messages: [],
    activities: [],
    latestTurn: null,
    session: null,
    ...input,
  } satisfies Pick<OrchestrationThread, "messages" | "activities" | "latestTurn" | "session">;
}

const done = (turnId: TurnId) => ({
  turnId,
  state: "completed" as const,
  requestedAt: AT,
  startedAt: AT,
  completedAt: AT,
  assistantMessageId: null,
});
const running = (turnId: TurnId) => ({
  ...done(turnId),
  state: "running" as const,
  completedAt: null,
});

describe("task tag", () => {
  it("round-trips the user's words and the task", () => {
    const text = assistantTaskAskText("Can this wait until Monday?", {
      id: TaskId.make("t-1"),
      title: "Reply to Chris [AU]",
    });
    expect(parseAssistantTaskAsk(text)).toEqual({
      text: "Can this wait until Monday?",
      task: { id: "t-1", title: "Reply to Chris AU" },
    });
    expect(parseAssistantTaskAsk("Plain message")).toEqual({ text: "Plain message", task: null });
  });
});

describe("selectAssistantLatestReply", () => {
  it("shows the latest reply with the prompt it answers and its Undo", () => {
    const reply = selectAssistantLatestReply(
      thread({
        messages: [
          message("user", "Earlier", TurnId.make("turn-0")),
          message("assistant", "Earlier reply", TurnId.make("turn-0")),
          message(
            "user",
            assistantTaskAskText("Yes", { id: TaskId.make("a"), title: "Task a" }),
            TURN,
          ),
          message("assistant", "Moved to Monday.", TURN),
          message("user", "Result from a coordinator", null, {
            source: { kind: "agent", threadId: ThreadId.make("c") } as never,
          }),
        ],
        activities: [
          change(TURN, [{ id: "a", change: "moved" }]),
          change(TURN, [
            { id: "b", change: "added" },
            { id: "b", change: "edited" },
            { id: "c", change: "added" },
            { id: "c", change: "deleted" },
          ]),
          change(NEXT, [{ id: "z", change: "completed" }]),
        ],
        latestTurn: done(TURN),
      }),
    );
    expect(reply).toMatchObject({
      prompt: "Yes",
      promptTask: { id: "a", title: "Task a" },
      text: "Moved to Monday.",
      turnId: TURN,
      working: false,
      undone: false,
      canUndo: true,
      changes: [
        { taskId: "a", change: "moved" },
        { taskId: "b", change: "added" },
      ],
    });
  });

  it("shows a new prompt as working before any reply text, with no Undo", () => {
    const reply = selectAssistantLatestReply(
      thread({
        messages: [message("assistant", "Old", TURN), message("user", "Move it", null)],
        latestTurn: running(NEXT),
      }),
    );
    expect(reply).toMatchObject({
      prompt: "Move it",
      messageId: null,
      text: "",
      turnId: NEXT,
      working: true,
      canUndo: false,
    });
  });

  it("hides Undo while the reply streams and after it was undone", () => {
    const base = {
      messages: [
        message("user", "Go", TURN),
        message("assistant", "Doing", TURN, { streaming: true }),
      ],
      activities: [change(TURN, [{ id: "a", change: "completed" }])],
    };
    expect(
      selectAssistantLatestReply(thread({ ...base, latestTurn: running(TURN) })),
    ).toMatchObject({ streaming: true, working: true, canUndo: false });
    const undone = selectAssistantLatestReply(
      thread({
        ...base,
        latestTurn: done(TURN),
        activities: [
          ...base.activities,
          {
            id: EventId.make("undo"),
            tone: "info",
            kind: ASSISTANT_TASK_UNDO_ACTIVITY_KIND,
            summary: "Undid 1 task change",
            turnId: TURN,
            createdAt: AT,
            payload: { turnId: TURN, reverted: ["a"], skipped: [] },
          },
        ],
      }),
    );
    expect(undone).toMatchObject({ undone: true, canUndo: false });
  });

  it("is null for an empty thread", () => {
    expect(selectAssistantLatestReply(thread({}))).toBeNull();
    expect(selectAssistantLatestReply(null)).toBeNull();
  });
});

describe("describeAssistantTaskChanges", () => {
  it("names one task, counts several", () => {
    const entry = (id: string, kind: AssistantTaskChangeKind) => ({
      taskId: TaskId.make(id),
      title: `Task ${id}`,
      change: kind,
    });
    expect(describeAssistantTaskChanges([entry("a", "moved")])).toBe("Moved “Task a”");
    expect(
      describeAssistantTaskChanges([entry("a", "moved"), entry("b", "moved"), entry("c", "added")]),
    ).toBe("Moved 2 tasks, added 1");
  });
});

describe("sendAskAssistant", () => {
  const task = { id: TaskId.make("t-1"), title: "Shave" } as Pick<Task, "id" | "title">;
  const threadId = ThreadId.make("assistant");

  it("hands a task over when there are no words, as Hand to Assistant does", async () => {
    const handoffs: Array<{ handoff: TaskHandoff; delivered: boolean }> = [];
    const texts: string[] = [];
    const sent = await sendAskAssistant({
      text: "  ",
      task,
      threadId,
      at: AT,
      uuid: "u-1",
      sendText: async (text) => (texts.push(text), true),
      handOff: async (_task, handoff, delivery) => (
        handoffs.push({ handoff, delivered: delivery !== undefined }),
        true
      ),
    });
    expect(sent).toBe(true);
    expect(texts).toEqual([]);
    expect(handoffs).toEqual([
      { handoff: { kind: "coordinator", threadId, at: AT }, delivered: true },
    ]);
  });

  it("sends words, tagged with the task when there is one", async () => {
    const texts: string[] = [];
    const base = {
      threadId,
      at: AT,
      uuid: "u-2",
      sendText: async (text: string) => (texts.push(text), true),
      handOff: async () => false,
    };
    await sendAskAssistant({ ...base, text: "Push it to Monday", task });
    await sendAskAssistant({ ...base, text: "What's next?", task: null });
    expect(parseAssistantTaskAsk(texts[0]!)).toEqual({
      text: "Push it to Monday",
      task: { id: "t-1", title: "Shave" },
    });
    expect(texts[1]).toBe("What's next?");
    expect(await sendAskAssistant({ ...base, text: "", task: null })).toBe(false);
  });
});
