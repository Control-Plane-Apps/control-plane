import { EnvironmentId, ProjectId, TaskId, ThreadId, type Task } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { workingOnHandoffs } from "./workingOnHandoffs";

const home = EnvironmentId.make("home");
const remote = EnvironmentId.make("remote");
const id = ThreadId.make("review-thread");
const task: Task = {
  id: TaskId.make("review"),
  title: "Review the proposal",
  status: "todo",
  home: { kind: "backlog", horizon: null },
  createdAt: "2026-12-01T10:00:00Z",
  updatedAt: "2026-12-01T10:00:00Z",
};
const projects = [
  {
    environmentId: home,
    title: "Global",
    assistant: { scope: "global" as const, coordinatorThreadId: id },
  },
  { environmentId: remote, title: "Design", assistant: { coordinatorThreadId: id } },
];
const threads = [
  { environmentId: home, id, title: "Local review" },
  { environmentId: remote, id, title: "Remote review" },
];

describe("Working on task handoffs", () => {
  const local = { kind: "coordinator", threadId: id, at: task.createdAt } as const;
  const remoteHandoff = { ...local, machine: { id: remote, label: "Mac mini" } };
  it("links to the exact Assistant, coordinator and agent that received each task", () => {
    const lookup = (handoff: NonNullable<Task["handoff"]>, coordinator: boolean) =>
      workingOnHandoffs([{ ...task, handoff }], home, coordinator ? projects : [], threads)[0];
    expect(lookup(local, true)).toMatchObject({
      title: task.title,
      detail: "Assistant",
      threadRef: { environmentId: home, threadId: id },
    });
    expect(lookup(remoteHandoff, true)).toMatchObject({
      detail: "Design coordinator · Mac mini",
      threadRef: { environmentId: remote, threadId: id },
    });
    expect(lookup({ ...remoteHandoff, kind: "agent" }, false)).toMatchObject({
      detail: "Remote review · Mac mini",
      threadRef: { environmentId: remote, threadId: id },
    });
    expect(lookup({ ...local, kind: "agent" }, false)?.detail).toBe("Local review");
  });
  it("keeps a remote handoff visible before its shell is available", () => {
    expect(
      workingOnHandoffs([{ ...task, handoff: remoteHandoff }], home, [], [threads[0]!])[0],
    ).toMatchObject({
      detail: "Coordinator · Mac mini",
      threadRef: { environmentId: remote, threadId: id },
    });
  });
  it("removes completed, cancelled and unlinked tasks and excludes proposals and context-only links", () => {
    const open: Task = { ...task, handoff: local, links: { threadId: id } };
    expect(workingOnHandoffs([open], home, projects, threads)).toHaveLength(1);
    expect(
      workingOnHandoffs(
        [
          { ...open, status: "completed" },
          { ...open, status: "cancelled" },
          { ...task, links: { threadId: id } },
          {
            ...open,
            proposal: {
              projectId: ProjectId.make("project"),
              threadId: id,
              proposedAt: task.createdAt,
            },
          },
        ],
        home,
        projects,
        threads,
      ),
    ).toEqual([]);
  });
});
