import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  buildTurnoverEvidence,
  type TurnoverCompletion,
  type TurnoverStart,
} from "./turnoverEvidence.ts";

function at(seconds: number) {
  return DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 11, 16, 12, 0, seconds)));
}

function handoff(projectId: string, assignmentId: string, seconds: number) {
  const source = {
    projectId,
    assignmentId,
    owner: "manager",
    phaseId: "compile",
    attempt: 1,
    decisionId: "compile",
    destinationId: "worker",
  };
  const target = { ...source, phaseId: "verify", decisionId: "verify" };
  const completion = {
    ...source,
    eventId: JSON.stringify([projectId, assignmentId, "done"]),
    delivery: "original",
    completedAt: at(seconds),
  } satisfies TurnoverCompletion;
  const start = {
    ...target,
    kind: "native-start",
    eventId: JSON.stringify([projectId, assignmentId, "start"]),
    delivery: "original",
    completionId: completion.eventId,
    startedAt: at(seconds + 1),
  } satisfies TurnoverStart;
  return {
    source: { ...source, receipts: [] },
    target: { ...target, receipts: [] },
    completion,
    linked: { ...completion, next: target },
    start,
  };
}

const first = handoff("alpha", "build", 0);

describe("turnover reporting contract", () => {
  it("keeps a missing start open while a later sibling starts and a third legitimately waits", () => {
    const second = handoff("alpha", "lint", 4);
    const third = handoff("alpha", "bundle", 8);
    const rows = [first.source, first.target, second.source, second.target, third.source];
    const completions = [
      first.linked,
      second.linked,
      { ...third.completion, wait: "dependency" as const },
    ];
    const before = buildTurnoverEvidence(rows, completions, [second.start]);
    expect(before).toMatchObject([
      { assignmentId: "build", state: "unknown", delayedReceipts: 0 },
      { assignmentId: "lint", state: "started", elapsedMs: 1000 },
      { assignmentId: "bundle", state: "waiting", reason: "dependency" },
    ]);
    const after = buildTurnoverEvidence(rows, completions, [
      second.start,
      { ...first.start, delivery: "delayed" },
    ]);
    expect(after).toStrictEqual([{ ...before[0], delayedReceipts: 1 }, ...before.slice(1)]);
    for (const row of after.filter((row) => row.state !== "started")) {
      expect(row).not.toHaveProperty("elapsedMs");
      expect(row).not.toHaveProperty("startedAt");
    }
  });

  it("isolates identical assignment, decision and destination IDs across Projects", () => {
    const other = handoff("beta", "build", 10);
    const rows = [first.source, first.target, other.source, other.target];
    const completions = [first.linked, other.linked];
    expect(buildTurnoverEvidence(rows, completions, [other.start])).toMatchObject([
      { projectId: "alpha", state: "unknown" },
      { projectId: "beta", state: "started", elapsedMs: 1000 },
    ]);
    const collided = buildTurnoverEvidence(rows, completions, [
      first.start,
      { ...other.start, eventId: first.start.eventId },
    ]);
    expect(collided).toMatchObject([
      { projectId: "alpha", state: "unknown" },
      { projectId: "beta", state: "unknown" },
    ]);
    for (const row of collided) expect(row).not.toHaveProperty("elapsedMs");
  });

  it.each(["hold", "stopped", "no-ready-work"] as const)(
    "requires an explicit %s wait with no contradictory start",
    (wait) => {
      const rows = [first.source, first.target];
      const completion = { ...first.completion, wait };
      expect(buildTurnoverEvidence(rows, [completion], [])).toMatchObject([
        { state: "waiting", reason: wait },
      ]);
      const [conflict] = buildTurnoverEvidence(rows, [completion], [first.start]);
      expect(conflict?.state).toBe("unknown");
      expect(conflict).not.toHaveProperty("reason");
      expect(conflict).not.toHaveProperty("startedAt");
    },
  );

  it.each([
    ["accepted command", "sent"],
    ["checked offer", "sent"],
    ["refusal", "not-delivered"],
  ] as const)("does not promote a %s to a native start or a wait", (signal, kind) => {
    const evidence = JSON.stringify({ ...first.start, kind: signal, private: "opaque" });
    const target = { ...first.target, receipts: [{ kind, attempt: 1, evidence }] };
    const report = buildTurnoverEvidence([first.source, target], [first.linked], []);
    expect(report).toStrictEqual([
      {
        projectId: "alpha",
        owner: "manager",
        assignmentId: "build",
        phaseId: "compile",
        attempt: 1,
        completedAt: at(0),
        state: "unknown",
        duplicateReceipts: 0,
        delayedReceipts: 0,
      },
    ]);
  });
});
