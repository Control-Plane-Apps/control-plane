import {
  EnvironmentId,
  ThreadId,
  ProjectStatusId,
  type ProjectStatus,
  type StatusRemoteAgent,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  resolveSidebarTitleState,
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
