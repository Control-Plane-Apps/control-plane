import type { ProjectStatus, ProjectStatusDecision } from "@cp/contracts";
import { describe, expect, it } from "vite-plus/test";
import { phoneBoard, phoneLine, selectedAnswers } from "./phoneStatus.logic";

const at = "2026-11-01T10:00:00.000Z";
const later = "2026-11-01T11:00:00.000Z";
function status(id: string, extra: Partial<ProjectStatus> = {}): ProjectStatus {
  return { id, title: id, summary: "Started", updatedAt: at, state: "working", ...extra };
}
const first: ProjectStatusDecision = {
  openedAt: at,
  question: "Continue?",
  answer: "Yes",
  recommendation: "Continue.",
};
const second: ProjectStatusDecision = {
  openedAt: later,
  rank: "deploy",
  question: "Stop?",
  answer: "Stop",
  recommendation: "Stop.",
};

describe("phone Status", () => {
  it("keeps shipped and scheduled rows out, ranks questions and keeps finished rows last", () => {
    const board = phoneBoard([
      status("finished", { state: "done", nextDeploy: true }),
      status("scheduled", { scheduleId: "s" }),
      status("gone", { dismissedAt: at }),
      status("new"),
      status("stuck", { kind: "waiting" }),
      status("legacy", { state: "needs-you", decision: first }),
      status("progress", {
        outcomes: [
          { label: "Ready", complete: true },
          { label: "Verified", complete: false },
        ],
      }),
      status("urgent", { state: "needs-you", questions: [first, second] }),
    ]);
    expect(board.map((l) => l.status.id)).toEqual([
      "urgent",
      "legacy",
      "stuck",
      "progress",
      "new",
      "finished",
    ]);
    expect(board[0]?.questions).toEqual([second, first]);
    expect(board[3]?.progress).toBe(0.5);
    expect(board.filter((l) => l.next).map((l) => l.status.id)).toEqual(["finished"]);
  });
  it("keeps the oldest tie first and omits stale, unpicked and blank answers", () => {
    const questions = phoneLine(
      status("x", { state: "needs-you", questions: [{ ...second, rank: "normal" }, first] }),
    ).questions;
    expect(questions[0]).toBe(first);
    expect(
      selectedAnswers(questions, {
        [at]: "recommended",
        [later]: { custom: "  " },
        old: "recommended",
      }),
    ).toEqual([{ openedAt: at, response: "Yes" }]);
    expect(
      selectedAnswers(questions, { [later]: { custom: "  Wait  " }, [at]: "recommended" }),
    ).toEqual([
      { openedAt: at, response: "Yes" },
      { openedAt: later, response: "Wait" },
    ]);
  });
  it("keeps a pick on its question across reordering and drops it on a rewrite", () => {
    const picks = { [later]: { custom: "Later" } };
    const changed = { ...second, openedAt: "2026-11-01T11:01:00.000Z", question: "Try again?" };
    expect(selectedAnswers([second, first], picks)).toEqual(
      selectedAnswers([first, second], picks),
    );
    expect(selectedAnswers([first, changed], picks)).toEqual([]);
  });
  it("separates legacy actions from questions and does not light up a held answer", () => {
    expect(phoneLine(status("action", { state: "needs-you" })).stage).toBe("stuck");
    expect(
      phoneLine(status("held", { state: "needs-you", decision: { ...first, heldAt: later } }))
        .questions,
    ).toEqual([]);
  });
  it("shows only unanswered questions and restores history after the last answer", () => {
    const answered = { ...first, answeredAt: later };
    expect(
      phoneLine(status("x", { state: "needs-you", questions: [answered, second] })).questions,
    ).toEqual([second]);
    expect(phoneLine(status("x", { state: "needs-you", decision: answered })).stage).toBe(
      "working",
    );
  });
});
