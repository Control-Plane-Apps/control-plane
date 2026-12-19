import {
  ASSISTANT_TASK_CHANGE_ACTIVITY_KIND,
  ASSISTANT_TASK_UNDO_ACTIVITY_KIND,
  EventId,
  MessageId,
  TaskId,
  TurnId,
  assistantTaskAskText,
  type OrchestrationMessage,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { askPillPlaceholder, askSheetState, askUndoLine, replyParagraphs } from "./askAssistant";

const AT = "2026-12-19T12:00:00.000Z";
const TURN = TurnId.make("turn-1");

function message(
  id: string,
  role: "user" | "assistant",
  text: string,
  extra: Partial<OrchestrationMessage> = {},
): OrchestrationMessage {
  return {
    id: MessageId.make(id),
    role,
    text,
    turnId: role === "assistant" ? TURN : null,
    streaming: false,
    createdAt: AT,
    updatedAt: AT,
    ...extra,
  };
}

function moved(ids: ReadonlyArray<string>): OrchestrationThreadActivity {
  return {
    id: EventId.make(`change-${ids.join("-")}`),
    tone: "info",
    kind: ASSISTANT_TASK_CHANGE_ACTIVITY_KIND,
    summary: "Moved tasks",
    turnId: TURN,
    createdAt: AT,
    payload: {
      changes: ids.map((id) => ({
        taskId: TaskId.make(id),
        title: `Task ${id}`,
        change: "moved",
        before: null,
        afterUpdatedAt: AT,
      })),
    },
  };
}

const undone: OrchestrationThreadActivity = {
  id: EventId.make("undo-1"),
  tone: "info",
  kind: ASSISTANT_TASK_UNDO_ACTIVITY_KIND,
  summary: "Undid 4 task changes",
  turnId: TURN,
  createdAt: AT,
  payload: { turnId: TURN, reverted: [], skipped: [] },
};

const turn = (state: "running" | "completed") => ({
  turnId: TURN,
  state,
  requestedAt: AT,
  startedAt: AT,
  completedAt: state === "completed" ? AT : null,
  assistantMessageId: null,
});

type SheetThread = Pick<OrchestrationThread, "messages" | "latestTurn" | "session" | "activities">;
const thread = (input: Partial<SheetThread>): SheetThread => ({
  messages: [],
  activities: [],
  latestTurn: null,
  session: null,
  ...input,
});

describe("the reply sheet", () => {
  it("waits while your message is only in the outbox, even with an older reply in the thread", () => {
    const state = askSheetState(
      thread({ messages: [message("q0", "user", "Earlier"), message("r0", "assistant", "Old")] }),
      "q1",
    );
    expect(state).toEqual({ delivered: false, reply: null, working: true });
    expect(askSheetState(null, "q1").delivered).toBe(false);
  });

  it("is thinking once delivered, before the turn starts or writes", () => {
    const state = askSheetState(
      thread({
        messages: [message("r0", "assistant", "Old"), message("q1", "user", "What can wait?")],
      }),
      "q1",
    );
    expect(state.delivered).toBe(true);
    expect(state.working).toBe(true);
    expect(state.reply?.prompt).toBe("What can wait?");
    expect(state.reply?.text).toBe("");
  });

  it("shows your words without the task tag, and the reply while it streams", () => {
    const tagged = assistantTaskAskText("Draft it", {
      id: TaskId.make("t1"),
      title: "Give Joe feedback",
    });
    const state = askSheetState(
      thread({
        messages: [
          message("q1", "user", tagged),
          message("r1", "assistant", "Here is a draft", { streaming: true }),
        ],
        latestTurn: turn("running"),
      }),
      "q1",
    );
    expect(state.reply?.prompt).toBe("Draft it");
    expect(state.reply?.promptTask?.title).toBe("Give Joe feedback");
    expect(state.reply?.text).toBe("Here is a draft");
    expect(state.working).toBe(true);
  });

  it("offers Undo for the turn's logged changes once the turn is done", () => {
    const done = thread({
      messages: [message("q1", "user", "Move what can wait"), message("r1", "assistant", "Done")],
      latestTurn: turn("completed"),
      activities: [moved(["a", "b"]), moved(["c", "d"])],
    });
    const state = askSheetState(done, "q1");
    expect(state.working).toBe(false);
    expect(state.reply?.canUndo).toBe(true);
    expect(askUndoLine(state.reply)).toBe("Moved 4 tasks");
  });

  it("hides Undo while the turn runs and says Undone after it", () => {
    const base = {
      messages: [message("q1", "user", "Move it"), message("r1", "assistant", "Moving")],
      activities: [moved(["a"])],
    };
    const running = askSheetState(thread({ ...base, latestTurn: turn("running") }), "q1");
    expect(running.reply?.canUndo).toBe(false);
    expect(askUndoLine(running.reply)).toBeNull();

    const after = askSheetState(
      thread({ ...base, latestTurn: turn("completed"), activities: [moved(["a"]), undone] }),
      "q1",
    );
    expect(after.reply?.canUndo).toBe(false);
    expect(askUndoLine(after.reply)).toBe("Undone");
  });

  it("has no Undo line when nothing changed", () => {
    const state = askSheetState(
      thread({
        messages: [message("q1", "user", "Hi"), message("r1", "assistant", "Hello")],
        latestTurn: turn("completed"),
      }),
      "q1",
    );
    expect(askUndoLine(state.reply)).toBeNull();
  });

  it("asks a follow-up about the task or anything", () => {
    expect(askPillPlaceholder(null)).toBe("Ask anything");
    expect(askPillPlaceholder({ taskId: TaskId.make("t1"), title: "x" })).toBe(
      "Ask about this task",
    );
  });

  it("shows plain paragraphs", () => {
    expect(replyParagraphs("**Four** of [these](https://x) can.\n\n\n## Next\n`code`")).toEqual([
      "Four of these can.",
      "Next\ncode",
    ]);
  });
});
