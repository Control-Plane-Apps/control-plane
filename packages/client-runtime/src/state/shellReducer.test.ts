import { describe, expect, it } from "vite-plus/test";

import { ProjectId, ProviderInstanceId, ThreadId } from "@cp/contracts";
import type { OrchestrationShellSnapshot, OrchestrationShellStreamEvent } from "@cp/contracts";

import { applyShellStreamEvent } from "./shellReducer.ts";

const baseSnapshot: OrchestrationShellSnapshot = {
  snapshotSequence: 0,
  projects: [],
  threads: [],
  updatedAt: "2026-04-01T00:00:00.000Z",
};

const stubProject = {
  id: ProjectId.make("project-1"),
  title: "Test Project",
  workspaceRoot: "/workspace/test",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-04-01T00:00:00.000Z",
  updatedAt: "2026-04-01T00:00:00.000Z",
} as const;

const stubThread = {
  id: ThreadId.make("thread-1"),
  projectId: ProjectId.make("project-1"),
  title: "Test Thread",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  branch: null,
  worktreePath: null,
  latestTurn: null,
  createdAt: "2026-04-01T00:00:00.000Z",
  updatedAt: "2026-04-01T00:00:00.000Z",
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  pullRequests: [],
  latestUserMessageAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
  session: null,
} as const;

describe("applyShellStreamEvent", () => {
  it("ignores stale project upserts without mutating the snapshot", () => {
    const snapshotWithProject: OrchestrationShellSnapshot = {
      ...baseSnapshot,
      snapshotSequence: 4,
      projects: [stubProject],
    };

    for (const sequence of [3, 4]) {
      const next = applyShellStreamEvent(snapshotWithProject, {
        kind: "project-upserted",
        sequence,
        project: { ...stubProject, title: "Stale Title" },
      });

      expect(next).toBe(snapshotWithProject);
      expect(next.snapshotSequence).toBe(4);
      expect(next.projects[0]?.title).toBe("Test Project");
    }
  });

  describe("project-upserted", () => {
    it("adds a new project", () => {
      const event: OrchestrationShellStreamEvent = {
        kind: "project-upserted",
        sequence: 1,
        project: stubProject,
      };

      const next = applyShellStreamEvent(baseSnapshot, event);

      expect(next.projects).toHaveLength(1);
      expect(next.projects[0]?.id).toBe("project-1");
      expect(next.snapshotSequence).toBe(1);
    });

    it("updates an existing project", () => {
      const snapshotWithProject: OrchestrationShellSnapshot = {
        ...baseSnapshot,
        projects: [stubProject],
      };

      const updatedProject = { ...stubProject, title: "Updated Title", mark: "future-mark" };
      const event: OrchestrationShellStreamEvent = {
        kind: "project-upserted",
        sequence: 2,
        project: updatedProject,
      };

      const next = applyShellStreamEvent(snapshotWithProject, event);

      expect(next.projects).toHaveLength(1);
      expect(next.projects[0]?.title).toBe("Updated Title");
      expect(next.projects[0]?.mark).toBe("future-mark");
      expect(next.snapshotSequence).toBe(2);
    });
  });

  describe("project-removed", () => {
    it("removes a project by id", () => {
      const snapshotWithProject: OrchestrationShellSnapshot = {
        ...baseSnapshot,
        projects: [stubProject],
      };

      const event: OrchestrationShellStreamEvent = {
        kind: "project-removed",
        sequence: 3,
        projectId: ProjectId.make("project-1"),
      };

      const next = applyShellStreamEvent(snapshotWithProject, event);

      expect(next.projects).toHaveLength(0);
      expect(next.snapshotSequence).toBe(3);
    });
  });

  describe("thread-upserted", () => {
    it("adds a new thread", () => {
      const event: OrchestrationShellStreamEvent = {
        kind: "thread-upserted",
        sequence: 4,
        thread: stubThread,
      };

      const next = applyShellStreamEvent(baseSnapshot, event);

      expect(next.threads).toHaveLength(1);
      expect(next.threads[0]?.id).toBe("thread-1");
      expect(next.snapshotSequence).toBe(4);
    });

    it("updates an existing thread", () => {
      const snapshotWithThread: OrchestrationShellSnapshot = {
        ...baseSnapshot,
        threads: [stubThread],
      };

      const updatedThread = { ...stubThread, title: "Updated Thread" };
      const event: OrchestrationShellStreamEvent = {
        kind: "thread-upserted",
        sequence: 5,
        thread: updatedThread,
      };

      const next = applyShellStreamEvent(snapshotWithThread, event);

      expect(next.threads).toHaveLength(1);
      expect(next.threads[0]?.title).toBe("Updated Thread");
    });
  });

  describe("thread-removed", () => {
    it("removes a thread by id", () => {
      const snapshotWithThread: OrchestrationShellSnapshot = {
        ...baseSnapshot,
        threads: [stubThread],
      };

      const event: OrchestrationShellStreamEvent = {
        kind: "thread-removed",
        sequence: 6,
        threadId: ThreadId.make("thread-1"),
      };

      const next = applyShellStreamEvent(snapshotWithThread, event);

      expect(next.threads).toHaveLength(0);
      expect(next.snapshotSequence).toBe(6);
    });
  });

  it("preserves array references when removing absent project or thread ids", () => {
    const snapshot: OrchestrationShellSnapshot = {
      ...baseSnapshot,
      projects: [stubProject],
      threads: [stubThread],
    };

    const afterMissingProject = applyShellStreamEvent(snapshot, {
      kind: "project-removed",
      sequence: 7,
      projectId: ProjectId.make("missing-project"),
    });
    expect(afterMissingProject.projects).toBe(snapshot.projects);
    expect(afterMissingProject.snapshotSequence).toBe(7);

    const afterMissingThread = applyShellStreamEvent(afterMissingProject, {
      kind: "thread-removed",
      sequence: 8,
      threadId: ThreadId.make("missing-thread"),
    });
    expect(afterMissingThread.threads).toBe(snapshot.threads);
    expect(afterMissingThread.snapshotSequence).toBe(8);
  });

  it("returns original snapshot for unrecognized event kinds", () => {
    const unknownEvent = { kind: "unknown-future-event", sequence: 99 } as any;
    const next = applyShellStreamEvent(baseSnapshot, unknownEvent);
    expect(next).toBe(baseSnapshot);
  });
});

it("applies coalesced Status edits by final position and refuses gaps or stale replays", () => {
  const row = (id: string) => ({
    id,
    title: id,
    state: "working" as const,
    summary: "Ready",
    updatedAt: stubProject.updatedAt,
  });
  const untouched = row("keep");
  const project = {
    ...stubProject,
    assistant: {
      coordinatorThreadId: stubThread.id,
      statuses: [row("move"), untouched, row("drop")],
    },
  };
  const snapshot = {
    ...baseSnapshot,
    projects: [project, { ...stubProject, id: ProjectId.make("other") }],
  };
  const patch = {
    kind: "project-status-changed",
    sequence: 7,
    baseSequence: 0,
    projectId: project.id,
    rows: [
      { index: 1, status: row("add") },
      { index: 2, status: { ...row("move"), summary: "Changed" } },
    ],
    removed: ["drop"],
    count: 3,
    removedStatusVersion: stubProject.updatedAt,
  } as const;
  const updated = applyShellStreamEvent(snapshot, patch);
  expect(updated.projects[0]).toEqual({
    ...project,
    assistant: {
      ...project.assistant,
      statuses: [untouched, row("add"), patch.rows[1].status],
      removedStatusVersion: stubProject.updatedAt,
    },
  });
  expect(updated.projects[0]?.assistant?.statuses?.[0]).toBe(untouched);
  expect(updated.projects[1]).toBe(snapshot.projects[1]);
  expect(applyShellStreamEvent(updated, patch)).toBe(updated);
  expect(applyShellStreamEvent(snapshot, { ...patch, baseSequence: 5 })).toBe(snapshot);
  expect(applyShellStreamEvent(snapshot, { ...patch, count: 4 })).toBe(snapshot);
  const empty = applyShellStreamEvent(updated, {
    ...patch,
    baseSequence: 7,
    sequence: 9,
    rows: [],
    removed: ["keep", "move", "add"],
    count: 0,
  });
  expect(empty.projects[0]?.assistant?.statuses).toBeUndefined();
});
