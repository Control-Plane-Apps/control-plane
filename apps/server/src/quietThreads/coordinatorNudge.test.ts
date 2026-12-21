import { describe, expect, it } from "vite-plus/test";
import type { AgentProgressRow } from "./agentProgress.ts";
import {
  hasVerifiedWork,
  isNudgeMessageId,
  NUDGE_INTERVAL_MS,
  nudgeDue,
  nudgeMessageId,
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

describe("hasVerifiedWork", () => {
  it("counts running agents but never the coordinator's own turn", () => {
    expect(hasVerifiedWork("c", [row("c", "running")], [])).toBe(false);
    expect(hasVerifiedWork("c", [row("m", "ready"), row("w", "running")], [])).toBe(true);
    expect(hasVerifiedWork("c", [row("w", "running", 1)], [])).toBe(false);
  });

  it("ignores unverified, held and Status-only work", () => {
    const base = { projectId: "p", title: "x", evidence: "e", at: "2026-12-21T00:00:00.000Z" };
    expect(
      hasVerifiedWork(
        "c",
        [],
        [
          { ...base, id: "a", unverified: true },
          { ...base, id: "b", reason: "is on hold" },
          { ...base, id: "status:row" },
        ],
      ),
    ).toBe(false);
    expect(hasVerifiedWork("c", [], [{ ...base, id: "linked" }])).toBe(true);
  });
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

  it("uses one message id per coordinator and interval", () => {
    expect(nudgeMessageId("c", t0)).toBe(nudgeMessageId("c", t0 + NUDGE_INTERVAL_MS - 1));
    expect(nudgeMessageId("c", t0)).not.toBe(nudgeMessageId("c", t0 + NUDGE_INTERVAL_MS));
    expect(isNudgeMessageId(nudgeMessageId("c", t0))).toBe(true);
  });
});
