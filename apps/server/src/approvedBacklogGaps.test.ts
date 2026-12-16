// @effect-diagnostics nodeBuiltinImport:off - synthetic offline checks.
import * as NodeAssert from "node:assert/strict";
import { test } from "vite-plus/test";

import { idleGaps } from "./approvedBacklogGaps.ts";

const ready = {
  projectId: "project",
  assignmentId: "assignment",
  phaseId: "phase",
  attempt: 1,
  owner: "manager",
  status: "pending",
  reason: null,
} as const;

test("reports ready, claimed and sent handoffs immediately with their owners", () => {
  const gaps = idleGaps(
    [
      ready,
      { ...ready, phaseId: "phase2", owner: "second", status: "claimed" },
      { ...ready, phaseId: "phase3", owner: "third", status: "sent" },
    ],
    new Set(),
  );
  NodeAssert.deepEqual(
    gaps.map(({ owner, reason }) => [owner, reason]),
    [
      ["manager", "Ready to claim"],
      ["second", "Delivery unconfirmed"],
      ["third", "Start unconfirmed"],
    ],
  );
});

test("a reminder covers the entire attempt, including changes of owner and status", () => {
  const seen = new Set(idleGaps([ready], new Set()).map((gap) => gap.key));
  const sent = { ...ready, status: "sent", owner: "worker" } as const;
  const retry = { ...sent, attempt: 2 };
  const gaps = idleGaps([ready, sent, retry, retry], seen);
  NodeAssert.equal(gaps.length, 1);
  NodeAssert.deepEqual(gaps, idleGaps([retry], new Set()));
  NodeAssert.equal(seen.size, 1);
});

test("blocked, running and terminal observations suppress stale reminders in either order", () => {
  for (const row of [
    { ...ready, reason: "waiting on approval" },
    { ...ready, reason: "" },
    { ...ready, status: "started" },
    { ...ready, status: "completed" },
    { ...ready, status: "stopped" },
  ] as const) {
    NodeAssert.deepEqual(idleGaps([ready, row], new Set()), []);
    NodeAssert.deepEqual(idleGaps([row, ready], new Set()), []);
  }
});

test("distinct identifiers survive delimiters and reordered duplicate observations", () => {
  const first = { ...ready, projectId: "a:b", assignmentId: "c" };
  const second = { ...ready, projectId: "a", assignmentId: "b:c" };
  const sent = { ...first, status: "sent", owner: "worker" } as const;
  const rows = [first, sent, second, { ...first, status: "claimed" }] as const;
  const gaps = idleGaps(rows, new Set());
  NodeAssert.equal(new Set(gaps.map((gap) => gap.key)).size, 2);
  NodeAssert.deepEqual(gaps, idleGaps([second, sent], new Set()));
  NodeAssert.deepEqual(gaps, idleGaps(rows.toReversed(), new Set()));
});
