import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  latestQuietState,
  quietDraftChanged,
  quietUrgencyAt,
  quietAutoDecision,
  quietReceiptLabel,
  QuietThreadState,
  type QuietAnswerReceipt,
} from "./quietThread.ts";
const decodeState = Schema.decodeUnknownSync(QuietThreadState);
const at = "2026-12-20T10:00:00.000Z";
const now = Date.parse(at);
const first = {
  id: "p:1",
  statusId: "1",
  projectId: "p",
  version: at,
  openedAt: at,
  question: "Go?",
  recommendation: "Go",
};
const second = { ...first, id: "p:2", statusId: "2" };
const state: QuietThreadState = {
  revision: 3,
  readRevision: 0,
  updatedAt: at,
  history: [
    { revision: 1, updatedAt: at, decisions: [], items: [] },
    { revision: 2, updatedAt: at, decisions: [first, second], items: [] },
  ],
  decisions: [second, first],
  items: [],
  activity: [],
  activeCount: 0,
  alertIds: [],
};
it("pins older drafts through arrival, revision loss and reorder but ignores unrelated updates", () => {
  expect(quietDraftChanged(state, 0)).toBe(true);
  expect(quietDraftChanged(state, 1)).toBe(true);
  expect(quietDraftChanged(state, 2)).toBe(true);
  expect(quietDraftChanged(state, 3)).toBe(false);
  expect(quietDraftChanged({ ...state, decisions: [first, second] }, 2)).toBe(false);
  expect(
    quietDraftChanged({ ...state, decisions: [{ ...first, version: "new" }, second] }, 2),
  ).toBe(true);
});
it("limits Assistant opening to urgent questions and leaves newer messages alone", () => {
  expect(quietAutoDecision(state, false, now)).toBe(second);
  expect(quietAutoDecision(state, true, now)).toBeUndefined();
  expect(quietAutoDecision(state, false, now, at)).toBeUndefined();
  expect(
    quietAutoDecision({ ...state, decisions: [first, { ...second, blocking: true }] }, true, now)
      ?.id,
  ).toBe(second.id);
  const due = { ...state, decisions: [{ ...first, deadline: "2026-12-20T10:00:30.000Z" }] };
  expect(quietUrgencyAt(due.decisions, now - 1)).toBe(now);
  expect(quietUrgencyAt(due.decisions, now)).toBe(Infinity);
  expect(quietAutoDecision(due, true, now - 1)).toBeUndefined();
  expect(quietAutoDecision(due, true, now)?.id).toBe(first.id);
  expect(
    quietAutoDecision(
      {
        ...due,
        items: [
          { id: "risk", statusId: "r", kind: "risk", projectId: "p", text: "Wait", updatedAt: at },
        ],
      },
      false,
      now,
    ),
  ).toBeUndefined();
});
it("decodes old snapshots and separates partial deliveries without offering mixed replay", () => {
  const old = decodeState(state);
  expect(quietReceiptLabel(old.answerReceipts, "m")).toBeUndefined();
  const answer: QuietAnswerReceipt = {
    coordinatorThreadId: "t",
    projectId: "p",
    statusId: "1",
    messageId: "m",
    version: at,
    answeredAt: at,
    stage: "delivered",
  };
  const read = { ...state, readRevision: 3 };
  const updated = { ...state, receiptRevision: 1, answerReceipts: [answer] };
  for (const merged of [latestQuietState(read, updated), latestQuietState(updated, read)]) {
    expect(merged?.answerReceipts).toEqual([answer]);
    expect(merged?.readRevision).toBe(3);
  }
  const failed = { ...answer, statusId: "2", stage: "failed" as const, retryable: true };
  expect(quietReceiptLabel([answer, failed], "m")).toEqual({
    text: "1 answer delivered · 1 not delivered",
    failed: true,
    retryable: false,
  });
  expect(quietReceiptLabel([failed], "m")?.retryable).toBe(true);
  expect(quietReceiptLabel([{ ...answer, stage: "replaced" }], "m")?.text).toBe(
    "Replaced by your newer answer",
  );
  expect(quietReceiptLabel([{ ...answer, stage: "confirmed" }], "m")?.text).toBe("Confirmed");
});
