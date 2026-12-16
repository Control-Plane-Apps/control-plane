import { describe, expect, it } from "vite-plus/test";
import {
  buildTurnoverEvidence,
  type TurnoverAttempt,
  type TurnoverCompletion,
  type TurnoverStart,
} from "./turnoverEvidence.ts";

function attempt(id: string): TurnoverAttempt {
  return {
    projectId: "project",
    owner: "manager",
    assignmentId: id,
    phaseId: "build",
    attempt: 1,
    decisionId: "decision-" + id,
    destinationId: "host",
  };
}

const source = attempt("first");
const next = attempt("second");
const completion: TurnoverCompletion = {
  ...source,
  next,
  delivery: "original",
  eventId: "done",
  completedAt: "2026-12-16T20:00:00.000Z",
};
const start: TurnoverStart = {
  ...next,
  kind: "native-start",
  delivery: "original",
  eventId: "start",
  completionId: "done",
  startedAt: "2026-12-16T20:00:02.100Z",
};
const receipt = { kind: "started", attempt: 1, evidence: "private " + start.startedAt } as const;
const rows = [
  { ...source, receipts: [{ ...receipt, kind: "completed" }] },
  { ...next, receipts: [receipt] },
] as const;

describe("turnover evidence", () => {
  it("measures each completion immediately and independently of sibling order", () => {
    const other = attempt("sibling");
    const later = attempt("later");
    const backlog = [...rows, { ...other, receipts: [] }, { ...later, receipts: [] }];
    const second = {
      ...completion,
      ...other,
      eventId: "sibling-done",
      next: later,
      completedAt: "2026-12-16T20:00:05.000Z",
    };
    const laterStart = {
      ...start,
      ...later,
      eventId: "later-start",
      completionId: second.eventId,
      startedAt: "2026-12-16T20:00:09.000Z",
    };
    const first = buildTurnoverEvidence(backlog, [completion], [start]);
    expect(first).toMatchObject([
      { state: "started", elapsedMs: 2100, startedAt: start.startedAt },
    ]);
    expect(buildTurnoverEvidence(backlog, [completion, second], [laterStart, start])).toMatchObject(
      [...first, { state: "started", elapsedMs: 4000, assignmentId: "sibling" }],
    );
    expect(JSON.stringify(first)).not.toContain("private");
  });

  it("never extracts timing from legacy receipts or assumes a wait", () => {
    expect(buildTurnoverEvidence(rows, [], [])).toEqual([]);
    const { next: _next, ...unlinked } = completion;
    expect(buildTurnoverEvidence(rows, [unlinked], [start])).toMatchObject([{ state: "unknown" }]);
    expect(buildTurnoverEvidence(rows, [completion], [])).toMatchObject([{ state: "unknown" }]);
    expect(buildTurnoverEvidence(rows, [{ ...unlinked, wait: "capacity" }], [])).toMatchObject([
      { state: "waiting", reason: "capacity" },
    ]);
  });

  it("rejects stale, unverified, unrelated and impossible starts", () => {
    for (const change of [
      { projectId: "other" },
      { owner: "other" },
      { assignmentId: "other" },
      { phaseId: "other" },
      { attempt: 2 },
      { decisionId: "other" },
      { destinationId: "other" },
      { completionId: "other" },
      { startedAt: "yesterday" },
      { startedAt: "2026-12-16T19:00:00.000Z" },
      { delivery: "replay" as const },
    ]) {
      const [result] = buildTurnoverEvidence(rows, [completion], [{ ...start, ...change }]);
      expect(result?.state).toBe("unknown");
      expect(result).not.toHaveProperty("elapsedMs");
      expect(result).not.toHaveProperty("startedAt");
    }
  });

  it("counts repeats and late arrivals without timing or double reporting", () => {
    expect(buildTurnoverEvidence(rows, [completion, completion], [start, start])).toMatchObject([
      { state: "unknown", duplicateReceipts: 2 },
    ]);
    expect(
      buildTurnoverEvidence(rows, [completion], [{ ...start, delivery: "delayed" }]),
    ).toMatchObject([{ state: "unknown", delayedReceipts: 1 }]);
    expect(
      buildTurnoverEvidence(
        [rows[0], { ...next, receipts: [receipt, receipt] }],
        [completion],
        [start],
      ),
    ).toMatchObject([{ state: "unknown", duplicateReceipts: 1 }]);
    expect(
      buildTurnoverEvidence(rows, [completion], [start, { ...start, eventId: "another" }]),
    ).toMatchObject([{ state: "unknown" }]);
  });

  it("cannot reuse a successor for multiple completions", () => {
    const sibling = attempt("sibling");
    const other = { ...completion, ...sibling, eventId: "other" };
    expect(
      buildTurnoverEvidence([...rows, { ...sibling, receipts: [] }], [completion, other], [start]),
    ).toMatchObject([{ state: "unknown" }, { state: "unknown" }]);
  });
});

it("reports a delayed completion without pairing it and skips pure replay", () => {
  expect(
    buildTurnoverEvidence(rows, [{ ...completion, delivery: "delayed" }], [start]),
  ).toMatchObject([{ state: "unknown", delayedReceipts: 1 }]);
  expect(buildTurnoverEvidence(rows, [{ ...completion, delivery: "replay" }], [start])).toEqual([]);
});

it("cannot use a send or an ambiguous native attempt as a start", () => {
  const sent = { ...receipt, kind: "sent" } as const;
  expect(
    buildTurnoverEvidence([rows[0], { ...next, receipts: [sent] }], [completion], []),
  ).toMatchObject([{ state: "unknown" }]);
  const other = { ...start, completionId: "unrelated", eventId: "another" };
  expect(buildTurnoverEvidence(rows, [completion], [start, other])).toMatchObject([
    { state: "unknown" },
  ]);
});
