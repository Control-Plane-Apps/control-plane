import { statusCardHeight } from "@cp/client-runtime/state/projectSummary";
import {
  recommendationReplyText,
  sentRecommendationKeys,
  isRecommendationPending,
} from "./projectStatus.logic";
import {
  applyStatusReplyTag,
  restoreStatusReplyPrompts,
  splitStatusDrafts,
  statusReplyTagFor,
} from "./statusReplyStore";
import {
  AuthOrchestrationOperateScope,
  type ProjectStatus,
  type ProjectStatusDecision,
} from "@cp/contracts";
import { expect, it } from "vite-plus/test";
import {
  canWriteStatusCard,
  currentLegacyDecision,
  canDeliverDecision,
  cardLines,
  openQuestions,
  selectedAnswers,
} from "./statusCard.logic";

const first = {
  question: "Ship?",
  recommendation: "Ship now.",
  answer: "Ship",
  openedAt: "2026-12-21T00:00:00Z",
} satisfies ProjectStatusDecision;
const second = {
  ...first,
  question: "Keep?",
  answer: "Keep",
  openedAt: "2026-12-21T00:01:00Z",
  rank: "deploy",
} satisfies ProjectStatusDecision;
function row(id: string, props: Partial<ProjectStatus> = {}): ProjectStatus {
  return {
    id,
    title: id,
    summary: "Working",
    updatedAt: first.openedAt,
    state: "working",
    ...props,
  };
}
it("orders decisions by the highest unanswered rank and then oldest opening", () => {
  const lines = cardLines([
    row("normal", { decision: first }),
    row("later", { decision: second }),
    row("earlier", { questions: [first, { ...second, openedAt: first.openedAt }] }),
    row("answered", { questions: [{ ...second, answeredAt: second.openedAt }], decision: second }),
  ]);
  expect(lines.map((l) => l.row.id)).toEqual(["earlier", "later", "normal", "answered"]);
});
it("keeps finished work through deployment and excludes scheduled and dismissed rows", () => {
  const completed = { label: "Ready", complete: true };
  const waiting = { label: "Tested", complete: false };
  const lines = cardLines([
    row("done", { state: "done", nextDeploy: true }),
    row("empty"),
    row("part", { outcomes: [completed, waiting] }),
    row("ready", { outcomes: [completed] }),
    row("stuck", { kind: "waiting", signal: "hold" }),
    row("daily", { scheduleId: "daily" }),
    row("shipped", { dismissedAt: first.openedAt, state: "done" }),
  ]);
  expect(lines.map((l) => l.row.id)).toEqual(["ready", "part", "empty", "stuck", "done"]);
  expect(lines.find((l) => l.row.id === "empty")?.progress).toBe(0);
});
it("submits only selected current versions together and leaves blank replies open", () => {
  const questions = openQuestions(row("line", { questions: [first, second] }));
  const choices = {
    [first.openedAt]: { custom: true, text: " Later " },
    [second.openedAt]: { custom: false, text: "" },
    stale: { custom: true, text: "Previous" },
  };
  expect(selectedAnswers(questions, choices)).toEqual([
    { openedAt: second.openedAt, response: "Keep" },
    { openedAt: first.openedAt, response: "Later" },
  ]);
  expect(
    selectedAnswers(questions, { ...choices, [first.openedAt]: { custom: true, text: " " } }),
  ).toEqual([{ openedAt: second.openedAt, response: "Keep" }]);
});

it("does not offer a held answer for a second submission", () => {
  expect(openQuestions(row("held", { decision: { ...first, heldAt: second.openedAt } }))).toEqual(
    [],
  );
});

it("recognizes an older user action without an explicit kind as stuck", () => {
  expect(cardLines([row("handoff", { state: "needs-you" })])[0]?.state).toBe("stuck");
});

it("places user actions after questions and before other blocked lines", () => {
  const lines = cardLines([
    row("waiting", { kind: "waiting", signal: "hold" }),
    row("review", {
      kind: "your-move",
      state: "needs-you",
      action: "Read the notes",
      questions: [first],
    }),
    row("decide", { kind: "decide", decision: second }),
  ]);
  expect(lines.map((l) => [l.row.id, l.state])).toEqual([
    ["decide", "question"],
    ["review", "stuck"],
    ["waiting", "working"],
  ]);
  expect(lines[1]?.questions).toEqual([]);
});

it("requires Status support and an operating session on the owning environment", () => {
  const operator = { authenticated: true, scopes: [AuthOrchestrationOperateScope] };
  expect(canWriteStatusCard(false, false, operator)).toBe(false);
  expect(canWriteStatusCard(false, true, null)).toBe(false);
  expect(canWriteStatusCard(true, false, null)).toBe(false);
  expect(canWriteStatusCard(true, false, { authenticated: true })).toBe(false);
  expect(canWriteStatusCard(true, false, { authenticated: true, scopes: [] })).toBe(false);
  expect(canWriteStatusCard(true, false, { ...operator, authenticated: false })).toBe(false);
  expect(canWriteStatusCard(true, false, operator)).toBe(true);
  expect(canWriteStatusCard(true, true, null)).toBe(true);
});
it("submits the shared legacy button label instead of the recommendation text", () => {
  const legacy = {
    question: first.question,
    recommendation: first.recommendation,
    openedAt: first.openedAt,
  };
  expect(selectedAnswers([legacy], { [legacy.openedAt]: { custom: false, text: "" } })).toEqual([
    { openedAt: legacy.openedAt, response: "Go with recommendation" },
  ]);
});

it("only accepts the single open legacy decision shown at click time", () => {
  const shown = row("one", { state: "needs-you", decision: first });
  expect(currentLegacyDecision(shown, { ...shown })).toBe(true);
  for (const changed of [
    undefined,
    { ...shown, id: "other" },
    { ...shown, decision: second },
    { ...shown, decision: { ...first, answeredAt: second.openedAt } },
    { ...shown, dismissedAt: second.openedAt },
    { ...shown, questions: [first, second] },
    { ...shown, questions: [second] },
    { ...shown, questions: [] },
  ]) {
    expect(currentLegacyDecision(shown, changed)).toBe(false);
  }
});

it.each(["custom", "recommended"])(
  "blocks either competing answer while a %s reply is pending and rechecks its own drain",
  (kind) => {
    const status = row("release", { state: "needs-you", decision: first });
    const replacement = { ...status, decision: second };
    const reply = { statusId: status.id, revision: Date.parse(first.openedAt) };
    const updated = { statusId: status.id, revision: Date.parse(second.openedAt) };
    const prompt =
      kind === "custom"
        ? applyStatusReplyTag("Only after review", statusReplyTagFor(status))
        : recommendationReplyText(status, first);
    const entry = { id: "pending", prompt };
    const none = new Set<string>();
    expect(canDeliverDecision(reply, status, [], none)).toBe(true);
    expect(canDeliverDecision(reply, replacement, [], none)).toBe(false);
    expect(isRecommendationPending({ status, queue: [entry], sentKeys: none })).toBe(true);
    expect(canDeliverDecision(reply, status, [entry], none)).toBe(false);
    expect(canDeliverDecision(reply, status, [entry], none, entry.id)).toBe(true);
    expect(canDeliverDecision(reply, replacement, [entry], none, entry.id)).toBe(false);
    expect(canDeliverDecision(reply, undefined, [], none, entry.id)).toBe(false);
    expect(canDeliverDecision(reply, replacement, [], none, entry.id)).toBe(false);
    expect(canDeliverDecision(updated, replacement, [entry], none)).toBe(true);
    const sent = sentRecommendationKeys([{ role: "user", text: prompt }], [status]);
    expect(isRecommendationPending({ status, queue: [], sentKeys: sent })).toBe(true);
    expect(canDeliverDecision(reply, status, [], sent, entry.id)).toBe(false);
    expect(canDeliverDecision(updated, replacement, [], sent)).toBe(true);
  },
);

it.each([true, false])(
  "keeps stopped answers versioned on 139 with prose first: %s",
  (proseFirst) => {
    const status = row("release", { state: "needs-you", decision: first });
    const other = row("other", { state: "needs-you", decision: second });
    const prose = { prompt: "Ordinary message" };
    const answer = { prompt: applyStatusReplyTag("Only after review", statusReplyTagFor(status)) };
    const another = { prompt: recommendationReplyText(other, second) };
    const queued = proseFirst ? [prose, answer, another] : [answer, another, prose];
    const stopped = splitStatusDrafts(queued, null, true);
    expect(stopped.messages).toEqual([prose]);
    expect(stopped.held).toEqual([answer, another]);
    expect(splitStatusDrafts(stopped.held, null, false).messages).toEqual([]);
    const editing = splitStatusDrafts(stopped.held, null, true);
    expect(editing.held).toEqual([another]);
    const restored = restoreStatusReplyPrompts(
      editing.messages.map((m) => m.prompt),
      null,
      true,
    );
    expect(restored.prompts).toEqual(["Only after review"]);
    expect(applyStatusReplyTag(restored.prompts[0]!, restored.tag)).toBe(answer.prompt);
    expect(splitStatusDrafts([prose, another], restored.tag, false).held).toEqual([prose, another]);
    const reply = {
      statusId: restored.tag!.statusId!,
      revision: Date.parse(restored.tag!.openedAt!),
    };
    const sent = sentRecommendationKeys([{ role: "user", text: answer.prompt }], [status]);
    expect(canDeliverDecision(reply, { ...status, decision: second }, [], new Set())).toBe(false);
    expect(canDeliverDecision(reply, status, [], new Set())).toBe(true);
    expect(canDeliverDecision(reply, status, [], sent)).toBe(false);
    expect(canDeliverDecision(reply, status, [{ id: "duplicate", ...answer }], new Set())).toBe(
      false,
    );
    expect(splitStatusDrafts([prose, prose], null, true).messages).toEqual([prose, prose]);
  },
);

it("distinguishes routine waits and ignores stray signals on other kinds", () => {
  expect(
    cardLines([
      row("queue", { state: "queued" }),
      row("wait", { state: "queued", kind: "waiting" }),
      row("active", { signal: "risk" }),
      row("risk", { kind: "waiting", signal: "risk" }),
    ]).map((l) => l.state),
  ).toEqual(["working", "working", "working", "queued"]);
});

it("changes the same sign-in line from question to user action to progress on either tab", () => {
  for (const nextDeploy of [true, false]) {
    const steps = [
      row("signin", { nextDeploy, kind: "decide", state: "needs-you", decision: first }),
      row("signin", {
        nextDeploy,
        kind: "your-move",
        state: "needs-you",
        action: "Sign in to the test account in the agent's browser.",
        detail: "This lets the team check the export.",
      }),
      row("signin", { nextDeploy, kind: "in-progress", state: "working" }),
    ];
    expect(steps.map((item) => cardLines([item])[0]?.state)).toEqual([
      "question",
      "stuck",
      "working",
    ]);
  }
});

it("shows the same outcome progress for release and unslated work", () => {
  for (const nextDeploy of [true, false]) {
    const labels = nextDeploy
      ? ["Ready", "Tested", "In the build"]
      : ["Planned", "Reviewed", "Shared"];
    const item = row("guide", {
      nextDeploy,
      kind: "in-progress",
      state: "working",
      outcomes: labels.map((label, i) => ({ label, complete: i < 2 })),
    });
    expect(cardLines([item])[0]?.progress).toBeCloseTo(2 / 3);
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
