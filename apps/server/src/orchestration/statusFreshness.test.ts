import type { ProjectStatus, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { formatAgentResult } from "./agentPushes.ts";
import { agentStatusReminder, openStatusesForAgent, statusStaleReason } from "./statusFreshness.ts";

const AGENT = "thread-pdf" as ThreadId;
const row = (overrides: Partial<ProjectStatus>): ProjectStatus => ({
  id: "pdf",
  title: "Report PDF export",
  state: "working",
  summary: "Photo grids still break.",
  agents: [AGENT],
  updatedAt: "2026-11-16T12:00:00.000Z",
  ...overrides,
});

describe("agentStatusReminder", () => {
  it("names the open rows that list the agent", () => {
    const statuses = [
      row({}),
      row({ id: "fonts", title: "Fonts", state: "queued" }),
      row({ id: "old", title: "Old", state: "done" }),
      row({ id: "other", title: "Other", agents: ["thread-x" as ThreadId] }),
    ];
    expect(openStatusesForAgent(statuses, AGENT).map((status) => status.id)).toEqual([
      "pdf",
      "fonts",
    ]);
    const text = agentStatusReminder(statuses, AGENT, "finished");
    expect(text).toContain("This agent finished");
    expect(text).toContain('"Report PDF export" [status:pdf] (working)');
    expect(text).toContain('"Fonts" [status:fonts] (queued)');
    expect(text).toContain("cp_status_set");
  });

  it("says nothing when no open row lists the agent", () => {
    expect(agentStatusReminder([row({ state: "done" })], AGENT, "stopped")).toBeUndefined();
    expect(agentStatusReminder(undefined, AGENT, "settled")).toBeUndefined();
  });

  it("travels with the agent's delivered result", () => {
    const text = formatAgentResult({
      agentTitle: "PDF agent",
      agentThreadId: AGENT,
      outcome: { kind: "failed", lastError: "boom" },
      text: "Partial.",
      questions: [],
      statusNote: agentStatusReminder([row({})], AGENT, "failed"),
    });
    expect(text.split("\n\n").at(-1)).toMatch(/^Status: This agent's turn failed/);
  });
});

describe("statusStaleReason", () => {
  const day = 86400000;
  const updatedAt = row({}).updatedAt;
  const start = Date.parse(updatedAt);
  it("starts update and decision clocks independently, including the boundary", () => {
    const decision = { question: "Ship?", recommendation: "Yes", openedAt: updatedAt };
    const waiting = row({
      state: "needs-you",
      decision,
      updatedAt: "2026-11-17T12:00:00.000Z",
    });
    expect(statusStaleReason(waiting, [], start + 3 * day - 1, false)).toBeUndefined();
    expect(statusStaleReason(waiting, [], start + 3 * day, false)).toBe(
      "Decision open for 3+ days",
    );
    expect(
      statusStaleReason(
        { ...waiting, decision: { ...decision, answeredAt: updatedAt } },
        [],
        start + 3 * day,
        false,
      ),
    ).toBeUndefined();
    expect(statusStaleReason(row({}), [], start + 3 * day - 1, false)).toBeUndefined();
    expect(statusStaleReason(row({}), [], start + 3 * day, false)).toBe("No update for 3+ days");
  });

  it("requires positive completion evidence for every linked thread", () => {
    const settled = {
      archivedAt: null,
      settledAt: updatedAt,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      session: null,
      latestTurn: null,
    };
    const complete = {
      ...settled,
      settledAt: null,
      latestTurn: {
        state: "completed",
        requestedAt: updatedAt,
        startedAt: updatedAt,
        completedAt: updatedAt,
      },
    };
    expect(statusStaleReason(row({}), [settled, complete], start, false)).toBe(
      "All linked agents settled or completed",
    );
    for (const other of [
      null,
      { ...settled, settledAt: null },
      { ...complete, latestTurn: { ...complete.latestTurn, state: "error" } },
      { ...complete, backgroundLiveness: "working" as const },
    ]) {
      expect(statusStaleReason(row({}), [settled, other], start, false)).toBeUndefined();
    }
  });

  it("excludes every done and schedule-linked row and flags visible overflow", () => {
    const done = row({ state: "done", pinned: true });
    expect(statusStaleReason(done, [], start + day - 1, false)).toBeUndefined();
    expect(statusStaleReason(done, [], start + day, true)).toBeUndefined();
    expect(
      statusStaleReason(row({ scheduleId: "daily" }), [], start + 5 * day, true),
    ).toBeUndefined();
    expect(statusStaleReason({ ...done, pinned: false }, [], start + day, true)).toBeUndefined();
    expect(
      statusStaleReason({ ...done, dismissedAt: updatedAt }, [], start + day, true),
    ).toBeUndefined();
    expect(statusStaleReason(row({}), [], start, true)).toBe("Visible board exceeds 15 rows");
  });
});
