import { describe, expect, it } from "vite-plus/test";
import type { AgentProgressRow } from "./agentProgress.ts";
import {
  investigationEvidence,
  nextInvestigation,
  type InvestigationPhase,
  isNudgeMessageId,
  NUDGE_INTERVAL_MS,
  nudgeDue,
  type CoordinatorTurnState,
} from "./coordinatorNudge.ts";

const row = (threadId: string, session: string, pendingInput = 0): AgentProgressRow => ({
  threadId,
  projectId: "p",
  title: threadId,
  session,
  lastError: null,
  pendingInput,
  turnState: null,
  turnAt: null,
  plan: null,
  planAt: null,
  updatedAt: "2026-12-21T00:00:00.000Z",
});

const idle: CoordinatorTurnState = {
  session: "ready",
  activeTurn: false,
  pendingInput: 0,
  latestTurn: "completed",
  queued: false,
  snoozed: false,
  stopped: false,
  lastNudgeAt: null,
  lastUpdateAt: null,
};

const phase: InvestigationPhase = {
  owner: "m",
  target: "w",
  request: "original",
  revision: 3,
  scopeVersion: 1,
  receipt: "working",
  queued: 0,
  held: 0,
  stopped: 0,
  adopted: 1,
  result: 0,
  uncertain: 0,
};

it("does not investigate its own turn, other projects or a stopped assignment alone", () => {
  expect(
    investigationEvidence(
      "c",
      "p",
      [row("c", "running"), { ...row("w", "running"), projectId: "other" }],
      [],
      true,
      [],
      [{ ...phase, stopped: 1 }],
    ),
  ).toBeUndefined();
});

it("reconciles the original receipt before considering a guarded continuation", () => {
  const run = { ...row("w", "ready"), coordinator: "m", turnState: "interrupted" };
  const inspect = (patch: Partial<InvestigationPhase>, agent = run, verified = true) =>
    investigationEvidence("c", "p", [agent], [], verified, [], [{ ...phase, ...patch }])?.phases[0]
      ?.check;
  expect(inspect({})).toContain("confirm idle with owner");
  expect(inspect({ result: 1, revision: 4 })).toBe("verify result with owner");
  expect(inspect({ receipt: "blocked" })).toBe("check blocker with owner");
  expect(inspect({ queued: 1 })).toBe("reconcile queue only");
  expect(inspect({ uncertain: 1 })).toBe("inspect only");
  expect(inspect({}, run, false)).toBe("inspect only");
  expect(inspect({}, { ...run, session: "running" })).toBe("leave running");
  expect(inspect({}, { ...run, pendingInput: 1 })).toBe("preserve hold");
  expect(inspect({ held: 1 })).toBeUndefined();
});

it("keeps linked capacity waits and stale reads distinct from idle evidence", () => {
  const linked = {
    threadId: "w",
    homeProjectId: "p",
    creatorThreadId: "m",
    machineId: "office",
    machineLabel: "Office",
    peerProjectId: "peer",
    title: "PRIVATE TITLE",
    createdAt: "2026-12-21T00:00:00.000Z",
    runtimeMode: "auto",
    state: "open",
    lastPhase: "idle",
    lastActivityAt: null,
    endedAt: null,
    inFlight: null,
    queuedSends: [
      {
        capacityDeferred: true,
        messageId: "send",
        replyTo: "m",
        queuedAt: "2026-12-21T00:00:00.000Z",
        text: "PRIVATE SEND",
      },
    ],
  } as const;
  const inspect = (verified: boolean) =>
    investigationEvidence(
      "c",
      "p",
      [{ ...row("m", "ready"), coordinator: "c" }],
      [linked],
      verified,
      [],
      [phase],
    );
  expect(inspect(true)?.placements[0]).toMatchObject({ queued: ["send"], capacity: true });
  expect(inspect(true)?.phases[0]?.check).toBe("reconcile queue only");
  expect(JSON.stringify(inspect(true))).not.toContain("PRIVATE");
  expect(inspect(false)?.placements[0]).not.toHaveProperty("queued");
  expect(inspect(false)?.phases[0]?.check).toBe("inspect only");
});

describe("nudgeDue", () => {
  const t0 = 10 * NUDGE_INTERVAL_MS;
  it("waits two minutes from first seeing work, the last check or the last update", () => {
    expect(nudgeDue(idle, t0, t0 + NUDGE_INTERVAL_MS - 1)).toBe(false);
    expect(nudgeDue(idle, t0, t0 + NUDGE_INTERVAL_MS)).toBe(true);
    const later = t0 + 3 * NUDGE_INTERVAL_MS;
    expect(nudgeDue({ ...idle, lastNudgeAt: later - 1000 }, t0, later)).toBe(false);
    expect(nudgeDue({ ...idle, lastUpdateAt: later - 1000 }, t0, later)).toBe(false);
    expect(nudgeDue({ ...idle, lastUpdateAt: later - NUDGE_INTERVAL_MS }, t0, later)).toBe(true);
  });

  it("does not let another assignment’s update postpone the five-minute check", () => {
    const now = t0 + 300_000;
    const recent = { ...idle, lastUpdateAt: now - 1, lastNudgeAt: now - 2 };
    expect(nudgeDue(recent, t0, now)).toBe(false);
    expect(nudgeDue(recent, t0, now, true)).toBe(true);
    expect(nudgeDue({ ...recent, queued: true }, t0, now, true)).toBe(false);
    expect(nudgeDue({ ...recent, activeTurn: true }, t0, now, true)).toBe(false);
  });

  it("skips a busy, queued, stopped, waiting or snoozed coordinator", () => {
    const at = t0 + 5 * NUDGE_INTERVAL_MS;
    for (const state of [
      { ...idle, session: "running" },
      { ...idle, activeTurn: true },
      { ...idle, queued: true },
      { ...idle, latestTurn: "interrupted" },
      { ...idle, stopped: true },
      { ...idle, pendingInput: 1 },
      { ...idle, snoozed: true },
    ])
      expect(nudgeDue(state, t0, at)).toBe(false);
  });

  it("bounds repeated checks without exhausting unchanged evidence across restarts", () => {
    const first = nextInvestigation("c", "key", [], t0)!;
    expect(isNudgeMessageId(first)).toBe(true);
    const seen = [{ id: first, at: "1970-01-01T00:20:00.000Z" }];
    expect(nextInvestigation("c", "key", seen, t0 + NUDGE_INTERVAL_MS - 1)).toBeUndefined();
    const second = nextInvestigation("c", "key", seen, t0 + NUDGE_INTERVAL_MS)!;
    expect(second).not.toBe(first);
    seen.push({ id: second, at: "1970-01-01T00:22:00.000Z" });
    expect(nextInvestigation("c", "key", seen, t0 + 2 * NUDGE_INTERVAL_MS - 1)).toBeUndefined();
    expect(nextInvestigation("c", "key", seen, t0 + 2 * NUDGE_INTERVAL_MS)).not.toBe(second);
    expect(nextInvestigation("c", "new", seen, t0 + 86400000)).toBeDefined();
  });
});

it("investigates at minute five despite a private check at three and reply at four", () => {
  const min = 60_000;
  const current = { ...idle, lastNudgeAt: 3 * min, lastUpdateAt: 4 * min };
  const id = nextInvestigation("c", "overdue", [], 5 * min)!;
  expect(nudgeDue(current, 0, 5 * min, true)).toBe(true);
  const persisted = [{ id, at: "1970-01-01T00:05:00.000Z" }];
  expect(nextInvestigation("c", "overdue", persisted, 6 * min)).toBeUndefined();
  expect(nextInvestigation("c", "overdue", persisted, 7 * min)).toBeDefined();
  expect(nudgeDue({ ...current, stopped: true }, 0, 5 * min, true)).toBe(false);
  expect(nudgeDue({ ...current, pendingInput: 1 }, 0, 5 * min, true)).toBe(false);
});
