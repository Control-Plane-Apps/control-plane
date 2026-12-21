import {
  EnvironmentId,
  TurnId,
  ThreadId,
  ProjectStatusId,
  type ProjectStatus,
  type StatusRemoteAgent,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  resolveSidebarTitleState,
  isContextCompacting,
  rollupSidebarTitleState,
  sidebarThreadReadAt,
} from "./threadStatus.ts";

const earlier = "2026-12-01T13:00:00Z";
const later = "2026-12-01T13:05:00Z";
const base = {
  backgroundLiveness: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  latestTurn: null,
  session: null,
};
const complete = { state: "completed", completedAt: earlier } as const;
const error = { status: "error", updatedAt: later, lastError: "failure" } as const;

describe("sidebar title states", () => {
  it("prioritizes failures, requests, finished turns and work in that order", () => {
    const working = { ...base, backgroundLiveness: "working" as const };
    expect(resolveSidebarTitleState(base)).toBe("idle");
    expect(resolveSidebarTitleState(working)).toBe("working");
    const finished = { ...working, latestTurn: complete };
    expect(resolveSidebarTitleState(finished)).toBe("finished");
    expect(resolveSidebarTitleState({ ...finished, hasPendingApprovals: true })).toBe("needs-you");
    expect(resolveSidebarTitleState({ ...finished, hasPendingUserInput: true })).toBe("needs-you");
    expect(
      resolveSidebarTitleState({ ...finished, hasPendingUserInput: true, session: error }),
    ).toBe("failed");
  });

  it("acknowledges only events visible during the visit, including a session failure after completion", () => {
    const thread = { ...base, latestTurn: complete, session: error };
    expect(resolveSidebarTitleState(thread, earlier)).toBe("failed");
    expect(resolveSidebarTitleState(thread, earlier, true)).toBe("idle");
    expect(sidebarThreadReadAt(thread)).toBe(later);
    expect(resolveSidebarTitleState(thread, sidebarThreadReadAt(thread))).toBe("idle");
    expect(resolveSidebarTitleState({ ...base, latestTurn: complete }, earlier)).toBe("idle");
  });

  it("keeps a failed turn visible until read and a deliberately stopped turn idle", () => {
    expect(
      resolveSidebarTitleState(
        { ...base, latestTurn: { state: "error", completedAt: later } },
        earlier,
      ),
    ).toBe("failed");
    expect(
      resolveSidebarTitleState(
        { ...base, latestTurn: { state: "interrupted", completedAt: later } },
        earlier,
      ),
    ).toBe("idle");
  });

  it("links open Status decisions to their agent and coordinator, clearing them once answered", () => {
    const agent = ThreadId.make("agent");
    const coordinator = ThreadId.make("coordinator");
    const status: ProjectStatus = {
      id: ProjectStatusId.make("decision"),
      title: "Continue?",
      summary: "Confirm",
      state: "needs-you",
      agents: [agent],
      updatedAt: earlier,
      decision: { question: "Continue?", recommendation: "Continue", openedAt: earlier },
    };
    const project = { assistant: { coordinatorThreadId: coordinator, statuses: [status] } };
    expect(resolveSidebarTitleState({ ...base, id: agent }, null, false, project)).toBe(
      "needs-you",
    );
    expect(resolveSidebarTitleState({ ...base, id: coordinator }, null, false, project)).toBe(
      "needs-you",
    );
    expect(
      resolveSidebarTitleState({ ...base, id: ThreadId.make("other") }, null, false, project),
    ).toBe("idle");
    const remoteAgent: StatusRemoteAgent = {
      threadId: agent,
      machineId: EnvironmentId.make("worker"),
      machineLabel: "Worker",
      title: "Agent",
      state: "open",
      phase: "idle",
      createdAt: earlier,
      endedAt: null,
      lastActivityAt: earlier,
    };
    const placed = {
      assistant: { ...project.assistant, statuses: [{ ...status, remoteAgents: [remoteAgent] }] },
    };
    const remoteRow = { ...base, id: agent, remoteAgent };
    expect(resolveSidebarTitleState(remoteRow, null, false, placed)).toBe("needs-you");
    expect(resolveSidebarTitleState({ ...base, id: agent }, null, false, placed)).toBe("idle");
    expect(
      resolveSidebarTitleState(
        {
          ...remoteRow,
          remoteAgent: { ...remoteAgent, machineId: EnvironmentId.make("other-worker") },
        },
        null,
        false,
        placed,
      ),
    ).toBe("idle");
    expect(resolveSidebarTitleState({ ...remoteRow, id: coordinator }, null, false, project)).toBe(
      "idle",
    );
    const answered = { ...status, decision: { ...status.decision!, answeredAt: later } };
    expect(
      resolveSidebarTitleState({ ...base, id: agent }, null, false, {
        assistant: { ...project.assistant, statuses: [answered] },
      }),
    ).toBe("idle");
  });

  it("uses the most urgent hidden thread, independent of row order", () => {
    expect(rollupSidebarTitleState([])).toBe("idle");
    expect(rollupSidebarTitleState(["idle", "working"])).toBe("working");
    expect(rollupSidebarTitleState(["working", "finished"])).toBe("finished");
    expect(rollupSidebarTitleState(["needs-you", "finished"])).toBe("needs-you");
    expect(rollupSidebarTitleState(["needs-you", "failed", "working"])).toBe("failed");
  });
});

describe("live context compaction", () => {
  const turnId = TurnId.make("active");
  const session = { status: "running", activeTurnId: turnId, updatedAt: earlier } as const;
  const latest = { turnId, state: "running", requestedAt: earlier } as const;
  const start = { kind: "context-compaction.started", turnId, createdAt: later, sequence: 2 };
  const end = { ...start, kind: "context-compaction", sequence: 3 };

  it("requires a real start and resolves replayed automatic events in sequence order", () => {
    expect(isContextCompacting([], session, latest)).toBe(false);
    expect(isContextCompacting([end], session, latest)).toBe(false);
    const unsequenced = { kind: start.kind, turnId, createdAt: later };
    const completed = { ...unsequenced, kind: end.kind };
    expect(isContextCompacting([completed, unsequenced], session, latest)).toBe(false);
    expect(isContextCompacting([start, start], session, latest)).toBe(true);
    expect(isContextCompacting([end, start, end, start], session, latest)).toBe(false);
    expect(isContextCompacting([end, { ...start, sequence: 4 }], session, latest)).toBe(true);
  });

  it("clears the indicator on failure, cancellation, interruption and thread changes", () => {
    for (const kind of [
      "context-compaction.ended",
      "context-compaction.failed",
      "runtime.error",
      "provider.turn.start.failed",
    ]) {
      expect(isContextCompacting([start, { ...end, kind }], session, latest)).toBe(false);
    }
    for (const status of ["stopped", "error", "ready", "interrupted"] as const) {
      expect(isContextCompacting([start], { ...session, status }, latest)).toBe(false);
    }
    expect(isContextCompacting([start], session, { ...latest, state: "interrupted" })).toBe(false);
    const other = TurnId.make("different");
    expect(isContextCompacting([start], { ...session, activeTurnId: other }, null)).toBe(false);
    expect(isContextCompacting([], null, null)).toBe(false);
  });

  it("settles manual compaction without a provider turn and ignores old starts", () => {
    const starting = { status: "starting", activeTurnId: null, updatedAt: earlier } as const;
    const manual = { ...start, turnId: null };
    expect(isContextCompacting([manual], starting, null)).toBe(true);
    expect(isContextCompacting([manual, { ...end, turnId: null }], starting, null)).toBe(false);
    const next = { ...starting, updatedAt: "2026-12-01T13:10:00Z" };
    expect(isContextCompacting([manual], next, null)).toBe(false);
  });
});
