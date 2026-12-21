import {
  recommendationReplyText,
  sentRecommendationKeys,
  isRecommendationPending,
} from "./projectStatus.logic";
import { applyStatusReplyTag, statusReplyTagFor } from "./statusReplyStore";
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
    row("stuck", { signal: "hold" }),
    row("daily", { scheduleId: "daily" }),
    row("shipped", { dismissedAt: first.openedAt, state: "done" }),
  ]);
  expect(lines.map((l) => l.row.id)).toEqual(["stuck", "ready", "part", "empty", "done"]);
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
    ["waiting", "stuck"],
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
