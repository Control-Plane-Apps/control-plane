import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TurnId,
  type OrchestrationLatestTurn,
  type OrchestrationShellSnapshot,
} from "@t3tools/contracts";

import { buildNativeActivity } from "./nativeActivity.ts";
import { makePeerThread, peerProject, TEST_NOW } from "./testFixtures.ts";

const home = { id: "local", title: "ACME", workspaceRoot: "/home/acme" };
const latestTurn: OrchestrationLatestTurn = {
  turnId: TurnId.make("turn"),
  state: "running",
  requestedAt: TEST_NOW,
  startedAt: TEST_NOW,
  completedAt: null,
  assistantMessageId: null,
};
const worker = makePeerThread("worker", { latestTurn });
const snapshot: OrchestrationShellSnapshot = {
  snapshotSequence: 5,
  updatedAt: TEST_NOW,
  projects: [peerProject],
  threads: [worker],
};

describe("buildNativeActivity", () => {
  it("reports each native turn once under the local Project and skips the coordinator", () => {
    const manager = makePeerThread("lead", { pinnedAt: TEST_NOW, latestTurn });
    const activity = buildNativeActivity([home], {
      ...snapshot,
      threads: [
        manager,
        worker,
        worker,
        makePeerThread("peer-coordinator", { latestTurn }),
        makePeerThread("private", { projectId: ProjectId.make("other"), latestTurn }),
      ],
    });
    expect(activity).toEqual({
      reportedAt: TEST_NOW,
      agents: [
        {
          projectId: "local",
          projectName: "ACME",
          peerProjectId: peerProject.id,
          threadId: "lead",
          title: "lead",
          role: "manager",
        },
        {
          projectId: "local",
          projectName: "ACME",
          peerProjectId: peerProject.id,
          threadId: "worker",
          title: "worker",
          role: "worker",
        },
      ],
    });
  });

  it("does not count placements, background jobs, waiting, archived or finished turns", () => {
    const activity = buildNativeActivity([home], {
      ...snapshot,
      projects: [
        {
          ...peerProject,
          remoteAgents: [
            {
              threadId: worker.id,
              machineId: EnvironmentId.make("elsewhere"),
              machineLabel: "Elsewhere",
              title: "Mirror",
              phase: "running",
              state: "open",
              createdAt: TEST_NOW,
              lastActivityAt: TEST_NOW,
              endedAt: null,
            },
          ],
        },
      ],
      threads: [
        worker,
        makePeerThread("job", { backgroundLiveness: "working" }),
        makePeerThread("blocked", { latestTurn, hasPendingApprovals: true }),
        makePeerThread("question", { latestTurn, hasPendingUserInput: true }),
        makePeerThread("archived", { latestTurn, archivedAt: TEST_NOW }),
        makePeerThread("stopped", {
          latestTurn,
          session: {
            threadId: ThreadId.make("stopped"),
            status: "stopped",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: TEST_NOW,
          },
        }),
        makePeerThread("done", {
          latestTurn: { ...latestTurn, state: "completed", completedAt: TEST_NOW },
          backgroundLiveness: "working",
        }),
      ],
    });
    expect(activity).toEqual({ reportedAt: TEST_NOW, agents: [] });
  });

  it("distinguishes an observed idle Project from missing or ambiguous coverage", () => {
    expect(buildNativeActivity([home], { ...snapshot, threads: [] })?.agents).toEqual([]);
    expect(buildNativeActivity([], snapshot)).toBeUndefined();
    expect(buildNativeActivity([home, { ...home, id: "second" }], snapshot)).toBeUndefined();
    expect(
      buildNativeActivity([home], {
        ...snapshot,
        projects: [peerProject, { ...peerProject, id: ProjectId.make("second") }],
      }),
    ).toBeUndefined();
  });
});
