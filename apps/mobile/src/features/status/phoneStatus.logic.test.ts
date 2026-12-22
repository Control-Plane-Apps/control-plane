import { statusDecisionContext } from "@cp/contracts";
import {
  statusCardHeight,
  statusCardDestination,
  statusReplies,
} from "@cp/client-runtime/state/projectSummary";
import type { ProjectStatus, ProjectStatusDecision } from "@cp/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  decisionDeckAttempt,
  legacyQuestion,
  phoneLineLabel,
  phoneStatusPageKey,
  phoneBoard,
  phoneHasQuestions,
  phoneInactiveDot,
  phoneLine,
  selectedAnswers,
} from "./phoneStatus.logic";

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
      status("stuck", { kind: "waiting", signal: "risk" }),
      status("queued", { state: "queued" }),
      status("wait", { state: "queued", kind: "waiting" }),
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
      "progress",
      "new",
      "stuck",
      "wait",
      "queued",
      "finished",
    ]);
    expect(board[0]?.questions).toEqual([second, first]);
    expect(board[2]?.progress).toBe(0.5);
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
      phoneLine(
        status("batch", { state: "needs-you", questions: [{ ...first, answeredAt: later }] }),
      ).stage,
    ).toBe("working");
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

describe("Status composer ownership", () => {
  it("suppresses the automatic deck through Hide but allows a new question", () => {
    const reading = decisionDeckAttempt(null, "question-1", true);
    expect(reading.open).toBe(false);
    expect(decisionDeckAttempt(reading.attempted, "question-1", false).open).toBe(false);
    expect(decisionDeckAttempt(reading.attempted, "question-2", false).open).toBe(true);
  });
  it("keeps both draft types across a deploy move without leaking to another line", () => {
    const before = phoneLine(status("one", { state: "needs-you", questions: [first, second] }));
    const moved = phoneLine({ ...before.status, nextDeploy: true, updatedAt: later });
    const key = phoneStatusPageKey("thread", before, false);
    expect(phoneStatusPageKey("thread", moved, true)).toBe(key);
    expect(phoneStatusPageKey("thread", phoneLine({ ...moved.status, id: "two" }), true)).not.toBe(
      key,
    );
    expect(phoneStatusPageKey("other", moved, true)).not.toBe(key);
    const picks = { [at]: { custom: "Later" }, [later]: "recommended" } as const;
    expect(selectedAnswers(moved.questions, picks)).toEqual([
      { openedAt: later, response: "Stop" },
      { openedAt: at, response: "Later" },
    ]);
  });
  it("announces the stage when the same line changes state", () => {
    const line = status("build");
    expect(phoneLineLabel(phoneLine(line))).toBe("build, In progress");
    expect(phoneLineLabel(phoneLine({ ...line, kind: "waiting" }))).toBe("build, In progress");
    expect(phoneLineLabel(phoneLine({ ...line, state: "needs-you", decision: first }))).toBe(
      "build, Needs you",
    );
    expect(phoneLineLabel(phoneLine({ ...line, state: "done" }))).toBe("build, Done");
  });
});

it("routes only the current open single decision to the legacy deck", () => {
  const open = status("legacy", { state: "needs-you", decision: first });
  expect(legacyQuestion(phoneLine(open))).toEqual(first);
  expect(legacyQuestion(phoneLine({ ...open, decision: second }))).toEqual(second);
  expect(
    legacyQuestion(phoneLine({ ...open, decision: { ...first, answeredAt: later } })),
  ).toBeUndefined();
  expect(legacyQuestion(phoneLine({ ...open, questions: [second] }))).toBeUndefined();
});

it("opens exact 139 and batch versions but falls back to the list for missing, held or replaced questions", () => {
  const legacy = status("one", { state: "needs-you", decision: first });
  const batch = status("two", { state: "needs-you", questions: [first, second], nextDeploy: true });
  const rows = [legacy, batch];
  expect(statusCardDestination(rows, { statusId: "one", openedAt: first.openedAt })).toEqual({
    id: "one",
    next: false,
  });
  expect(statusCardDestination(rows, { statusId: "two", openedAt: second.openedAt })).toEqual({
    id: "two",
    next: true,
  });
  expect(statusCardDestination(rows, { statusId: "gone" })).toEqual({ next: true });
  expect(statusCardDestination(rows, { statusId: "one", openedAt: second.openedAt })).toEqual({
    next: true,
  });
  expect(
    statusCardDestination([{ ...legacy, decision: { ...first, heldAt: later } }], {
      statusId: "one",
      openedAt: first.openedAt,
    }),
  ).toEqual({ next: false });
  expect(statusCardDestination([legacy], {})).toEqual({ next: false });
  expect(statusCardDestination(rows, {})).toEqual({ next: true });
});

it("keeps independent drafts and reuses only the unchanged retry id", async () => {
  let n = 0;
  const replies = statusReplies(() => String(++n));
  replies.edit("thread:a", "Draft A");
  replies.edit("thread:b", "Draft B");
  const attempts: string[] = [];
  await replies.send("thread:a", async (_, id) => {
    attempts.push(id);
    throw new Error("lost");
  });
  expect(replies.read("thread:a").text).toBe("Draft A");
  const send = async (_: string, id: string) => {
    attempts.push(id);
    return { queued: true };
  };
  await Promise.all([replies.send("thread:a", send), replies.send("thread:a", send)]);
  expect(attempts).toEqual(["1", "1"]);
  expect(replies.read("thread:a")).toEqual({ text: "", state: "Queued" });
  expect(replies.read("thread:b").text).toBe("Draft B");
});

it("changes the same sign-in line from question to user action to progress on either tab", () => {
  for (const nextDeploy of [true, false]) {
    const steps = [
      status("signin", { nextDeploy, kind: "decide", state: "needs-you", decision: first }),
      status("signin", {
        nextDeploy,
        kind: "your-move",
        state: "needs-you",
        action: "Sign in to the test account in the agent's browser.",
        detail: "This lets the team check the export.",
      }),
      status("signin", { nextDeploy, kind: "in-progress", state: "working" }),
    ];
    expect(steps.map((item) => phoneLine(item).stage)).toEqual(["question", "stuck", "working"]);
  }
});

it("shows the same outcome progress for release and unslated work", () => {
  for (const nextDeploy of [true, false]) {
    const labels = nextDeploy
      ? ["Ready", "Tested", "In the build"]
      : ["Planned", "Reviewed", "Shared"];
    const item = status("guide", {
      nextDeploy,
      kind: "in-progress",
      state: "working",
      outcomes: labels.map((label, i) => ({ label, complete: i < 2 })),
    });
    expect(phoneLine(item).progress).toBeCloseTo(2 / 3);
  }
});

it("measures each opening once and only shrinks when space is lost", () => {
  expect(statusCardHeight(undefined, 800, 150, 700)).toBe(400);
  expect(statusCardHeight(undefined, 800, 950, 700)).toBe(700);
  const first = statusCardHeight(undefined, 800, 563, 700);
  expect(first).toBe(563);
  for (const content of [120, 720, 300, 950, 750])
    expect(statusCardHeight(first, 800, content, 700)).toBe(563);
  const small = statusCardHeight(first, 600, 750, 280);
  expect(small).toBe(280);
  expect(statusCardHeight(small, 800, 750, 700)).toBe(280);
  expect(statusCardHeight(undefined, 800, 750, 700)).toBe(700);
});

it("lights the composer stack for a decision in the other tab until answered", () => {
  const slated = status("export", { nextDeploy: true });
  const other = status("choice", { kind: "decide", questions: [first] });
  expect(phoneHasQuestions(phoneBoard([slated, other]))).toBe(true);
  expect(
    phoneHasQuestions(
      phoneBoard([slated, { ...other, questions: [{ ...first, answeredAt: later }] }]),
    ),
  ).toBe(false);
  expect(phoneHasQuestions(phoneBoard([slated, status("login", { kind: "your-move" })]))).toBe(
    false,
  );
});

it.each([true, false])(
  "updates the inactive phone indicator when Next deploy is selected=%s",
  (next) => {
    const question = status("q", { nextDeploy: !next, kind: "decide", questions: [first] });
    const action = status("a", { nextDeploy: !next, kind: "your-move" });
    const dot = (...rows: ProjectStatus[]) =>
      phoneInactiveDot(phoneBoard([{ ...action, id: "active", nextDeploy: next }, ...rows]), next);
    expect(dot(question, action)).toEqual({ color: "stuck", label: "action required" });
    expect(dot(question, { ...action, dismissedAt: later })).toEqual({
      color: "question",
      label: "question waiting",
    });
    expect(
      dot(
        { ...action, scheduleId: "daily" },
        { ...question, questions: [{ ...first, answeredAt: later }] },
        status("waiting", { nextDeploy: !next, kind: "waiting", signal: "hold" }),
        status("failure", { nextDeploy: !next, kind: "in-progress", signal: "risk" }),
      ),
    ).toBeUndefined();
    expect(dot()).toBeUndefined();
  },
);

it("keeps readable phone decision context without legacy assignment and receipt details", () => {
  expect(statusDecisionContext("Assignment ID: old-code", "Receipt abcdef123")).toBe("");
  expect(statusDecisionContext("The report is ready.", "Receipt abcdef123")).toBe(
    "The report is ready.",
  );
  expect(statusDecisionContext(undefined, "This lets the team publish.")).toBe(
    "This lets the team publish.",
  );
});
