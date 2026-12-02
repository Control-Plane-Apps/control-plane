import {
  EventId,
  MessageId,
  ThreadId,
  TurnId,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { resolveThreadNoticeCopy } from "./threadNoticeCopy";

const turnId = TurnId.make("turn");
const messageId = MessageId.make("final");
const thread = {
  id: ThreadId.make("coordinator"),
  title: "User-renamed thread",
  latestTurn: {
    turnId,
    assistantMessageId: messageId,
    state: "completed" as const,
    requestedAt: "2026-12-02T12:00:00Z",
    startedAt: null,
    completedAt: "2026-12-02T12:01:00Z",
  },
};
const project = { title: "Design", assistant: { coordinatorThreadId: thread.id } };
const message = {
  id: messageId,
  turnId,
  role: "assistant" as const,
  streaming: false,
  text: "---\n\n- **Published** [the changes](https://example.test/path_(1)).\n- See `notes.md`.",
  createdAt: thread.latestTurn.requestedAt,
  updatedAt: thread.latestTurn.completedAt,
};

function activity(
  kind: string,
  payload: unknown,
  requestTurn = turnId,
): OrchestrationThreadActivity {
  return {
    id: EventId.make(kind),
    kind,
    turnId: requestTurn,
    payload,
    createdAt: thread.latestTurn.requestedAt,
    tone: "info",
    summary: kind,
  };
}

describe("thread notice copy", () => {
  it.each([project, { title: project.title }])(
    "preserves agent and ordinary thread titles",
    (owner) => {
      const agent = { ...thread, id: ThreadId.make("agent"), title: "Review layouts" };
      expect(resolveThreadNoticeCopy(agent, owner, "completion")).toEqual({
        title: "Review layouts",
        fullText: "Review layouts",
        projectName: "Design",
      });
      expect(resolveThreadNoticeCopy({ ...agent, title: "Design" }, owner, "input").title).toBe(
        "Design",
      );
    },
  );

  it.each([project, { ...project, assistant: { ...project.assistant, scope: "global" as const } }])(
    "uses the final reply for a renamed coordinator or Assistant",
    (owner) => {
      expect(
        resolveThreadNoticeCopy(thread, owner, "completion", () => ({
          messages: [message],
          activities: [],
        })),
      ).toEqual({
        title: "Published the changes",
        fullText: "Published the changes.\nSee notes.md.",
        projectName: "Design",
      });
    },
  );

  it.each(["completion", "approval", "input"] as const)(
    "uses the shell's %s preview without touching the detail cache",
    (kind) => {
      const getDetail = vi.fn();
      const preview = { kind, turnId, text: "Ready to review.\nAll checks passed." };
      expect(
        resolveThreadNoticeCopy({ ...thread, noticePreview: preview }, project, kind, getDetail),
      ).toEqual({
        title: "Ready to review",
        fullText: preview.text,
        projectName: "Design",
      });
      expect(getDetail).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["Ready.", "Ready"],
    ["Which day?\nFriday works.", "Which day?"],
    ["All clear!\nThe build passed.", "All clear!"],
    ["Waiting...", "Waiting..."],
  ])("keeps the full text of %s while formatting its headline", (text, headline) => {
    const noticePreview = { kind: "completion" as const, turnId, text };
    const copy = resolveThreadNoticeCopy({ ...thread, noticePreview }, project, "completion");
    expect(copy.title).toBe(headline);
    expect(copy.fullText).toBe(text);
  });

  it("rejects a shell preview for an older turn or different event", () => {
    const preview = { kind: "completion" as const, turnId: TurnId.make("old"), text: "Old result" };
    expect(
      resolveThreadNoticeCopy({ ...thread, noticePreview: preview }, project, "completion").title,
    ).toBe("New reply");
    expect(
      resolveThreadNoticeCopy(
        { ...thread, noticePreview: { ...preview, turnId } },
        project,
        "input",
      ).title,
    ).toBe("Needs your answer");
  });

  it("rejects stale turns, intermediate messages and incomplete streams", () => {
    const messages = [
      { ...message, turnId: TurnId.make("old") },
      { ...message, id: MessageId.make("commentary") },
      { ...message, streaming: true },
    ];
    expect(
      resolveThreadNoticeCopy(thread, project, "completion", () => ({ messages, activities: [] }))
        .title,
    ).toBe("New reply");
  });

  it("uses only pending requests from the triggering turn", () => {
    const activities = [
      activity("user-input.requested", {
        requestId: "ask",
        questions: [{ id: "1", header: "Design", question: "Which layout?", options: [] }],
      }),
      activity("approval.requested", { requestId: "allow", detail: "Read the design file" }),
      activity(
        "approval.requested",
        { requestId: "older", detail: "Old request" },
        TurnId.make("old"),
      ),
    ];
    const detail = { messages: [], activities };
    expect(resolveThreadNoticeCopy(thread, project, "approval", () => detail).title).toBe(
      "Read the design file",
    );
    expect(resolveThreadNoticeCopy(thread, project, "input", () => detail).title).toBe(
      "Which layout?",
    );
    expect(resolveThreadNoticeCopy(thread, project, "input").title).toBe("Needs your answer");
    activities.push(activity("approval.resolved", { requestId: "allow" }));
    expect(resolveThreadNoticeCopy(thread, project, "approval", () => detail).title).toBe(
      "Needs your approval",
    );
  });
});
