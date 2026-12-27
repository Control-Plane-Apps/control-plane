import { statusDecisionContext } from "@cp/contracts";
import {
  statusAttention,
  targetedQuestions,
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
  phoneHeaderTarget,
  statusHeaderItems,
  statusOpening,
  phoneAnswerStore,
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

it.each([true, false])(
  "opens one visible line or the priority list, nextDeploy=%s",
  (nextDeploy) => {
    const action = status("login", { nextDeploy, kind: "your-move" });
    const other = status("choice", {
      nextDeploy: !nextDeploy,
      kind: "decide",
      questions: [first, second],
    });
    const target = (...rows: ProjectStatus[]) => phoneHeaderTarget(phoneBoard(rows));
    expect(target(action, other)).toEqual({ next: nextDeploy });
    expect(target(action, { ...other, questions: [{ ...first, answeredAt: later }] })).toEqual({
      statusId: "login",
    });
    expect(
      target(other, { ...action, dismissedAt: later }, { ...action, scheduleId: "a" }),
    ).toEqual({ statusId: "choice", openedAt: second.openedAt });
    expect(target(other, { ...other, id: "two" })).toEqual({ next: !nextDeploy });
    expect(target(action, { ...action, id: "two" })).toEqual({ next: nextDeploy });
    expect(statusCardDestination([action, other], target(action, other))).toEqual({
      next: nextDeploy,
    });
    expect(phoneBoard([action, { ...other, nextDeploy }]).map((l) => l.stage)).toEqual([
      "stuck",
      "question",
    ]);
  },
);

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

it("prioritizes action over question across tabs and highlights the requested version", () => {
  const attention = (...statuses: ProjectStatus[]) =>
    statusAttention(phoneBoard(statuses).map((line) => line.stage))?.symbol;
  const choice = status("choice", { questions: [first, second], kind: "decide" });
  expect(attention(choice)).toBe("?");
  expect(attention(choice, status("login", { nextDeploy: true, kind: "your-move" }))).toBe("!");
  expect(attention({ ...choice, questions: [] })).toBeUndefined();
  const board = phoneBoard([
    choice,
    status("work"),
    status("login", { kind: "your-move" }),
    status("deploy choice", { nextDeploy: true, kind: "decide", questions: [second] }),
  ]);
  expect(phoneHeaderTarget(board)).toEqual({ next: false });
  expect(board.filter((line) => !line.next).map((line) => line.status.id)).toEqual([
    "login",
    "choice",
    "work",
  ]);
  expect(targetedQuestions([first, second], second.openedAt)).toEqual([second, first]);
});

it("keeps Status reachable with only ordinary progress and preserves existing tablet actions", () => {
  const progress = phoneBoard([status("work", { kind: "in-progress" })]);
  expect(phoneHeaderTarget(progress)).toEqual({});
  const header = {
    compactCoordinator: false,
    compactMenu: false,
    split: true,
    assistant: ["Memory", "Schedules"],
    center: ["Git"],
    compact: ["More"],
    status: "Status",
  };
  expect(statusHeaderItems(header)).toEqual(["Memory", "Schedules", "Git", "Status"]);
  expect(statusHeaderItems({ ...header, split: false, compactMenu: true })).toEqual([
    "More",
    "Memory",
    "Schedules",
    "Status",
  ]);
  expect(statusHeaderItems({ ...header, split: false, compactCoordinator: true })).toEqual([
    "Status",
  ]);
  expect(statusHeaderItems({ ...header, status: null })).toEqual(["Memory", "Schedules", "Git"]);
});

it.each(["approval", "userInput", "syncing", "composerReplaced"] as const)(
  "does not queue taps during %s but keeps notification targets for later",
  (gate) => {
    const ready = {
      approval: false,
      userInput: false,
      syncing: false,
      composerReplaced: false,
      focused: true,
    };
    expect(statusOpening({ ...ready, [gate]: true })).toEqual({
      tap: "decline",
      notification: "defer",
    });
    expect(statusOpening(ready)).toEqual({ tap: "open", notification: "open" });
  },
);

it.each([true, false])(
  "guards the same answer across dismissal, retaining rejected drafts (accepted=%s)",
  async (accepted) => {
    const store = phoneAnswerStore();
    const key = "project:line";
    const picks = { [first.openedAt]: { custom: "Only today" } };
    const batch = selectedAnswers([first], picks);
    store.change(key, picks);
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sends = 0;
    const submit = () =>
      store.submit(key, batch, async () => {
        sends++;
        await wait;
        if (!accepted) throw new Error("offline");
      });
    const unsubscribe = store.subscribe(() => {});
    const pending = submit();
    unsubscribe();
    expect(store.read(key).pending).toEqual([first.openedAt]);
    await submit();
    expect(sends).toBe(1);
    let otherSends = 0;
    await store.submit("project:other", batch, async () => {
      otherSends++;
    });
    expect(otherSends).toBe(1);
    release();
    if (accepted) await pending;
    else await expect(pending).rejects.toThrow("offline");
    expect(store.read(key).picks).toEqual(accepted ? {} : picks);
    expect(store.read(key).pending).toEqual([]);
    await store.submit(key, batch, async () => {
      sends++;
    });
    expect(sends).toBe(accepted ? 1 : 2);
    const replacement = selectedAnswers([second], { [second.openedAt]: "recommended" });
    await store.submit(key, replacement, async () => {
      sends++;
    });
    expect(sends).toBe(accepted ? 2 : 3);
  },
);
