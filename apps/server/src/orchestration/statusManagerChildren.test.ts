import type {
  OrchestrationThreadShell,
  ProjectAssistant,
  ProjectId,
  ProjectStatus,
  StatusRemoteAgent,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { stalledStatuses } from "./StatusDeadlineReactor.ts";
import { remoteManagerChildIds } from "./statusManagerChildren.ts";

const PROJECT = "project-cp" as ProjectId;
const OTHER = "project-other" as ProjectId;
const tid = (id: string) => id as ThreadId;
const now = Date.parse("2026-12-20T12:00:00.000Z");

const shell = (
  id: string,
  projectId: ProjectId,
  session: "running" | "ready",
  at = "2026-12-20T11:00:00.000Z",
): OrchestrationThreadShell =>
  ({
    id,
    projectId,
    archivedAt: null,
    settledAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    session: { status: session, updatedAt: at },
    latestTurn: { requestedAt: at, startedAt: at, completedAt: at },
  }) as never;

const rows = (status: ProjectStatus) => [
  {
    projectId: PROJECT,
    deletedAt: null,
    assistant: {
      coordinatorThreadId: "coordinator" as ThreadId,
      statuses: [status],
    } as unknown as ProjectAssistant,
  },
];

const row = (overrides: Partial<ProjectStatus> = {}): ProjectStatus => ({
  id: "row",
  title: "136 status",
  state: "working",
  summary: "Manager waits on workers.",
  agents: ["manager" as ThreadId],
  updatedAt: "2026-12-20T11:00:00.000Z",
  ...overrides,
});

const remote = (overrides: Record<string, unknown>): StatusRemoteAgent =>
  ({
    threadId: "remote-worker",
    phase: "running",
    state: "open",
    createdAt: "2026-12-20T10:00:00.000Z",
    lastActivityAt: "2026-12-20T11:59:00.000Z",
    endedAt: null,
    createdByThreadId: "manager",
    ...overrides,
  }) as never;

const idleManager = new Map([["manager", shell("manager", PROJECT, "ready")]]);

describe("stalledStatuses with linked managers", () => {
  it("still flags an idle manager with no children", () => {
    expect(stalledStatuses(rows(row()), idleManager, now, 30).stalled).toHaveLength(1);
  });

  it("does not flag an idle manager whose local worker is running", () => {
    const shells = new Map([...idleManager, ["worker", shell("worker", PROJECT, "running")]]);
    const children = new Map([[tid("manager"), [tid("worker")]]]);
    expect(stalledStatuses(rows(row()), shells, now, 30, children).stalled).toEqual([]);
  });

  it("ignores a running child from another Project", () => {
    const shells = new Map([...idleManager, ["worker", shell("worker", OTHER, "running")]]);
    const children = new Map([[tid("manager"), [tid("worker")]]]);
    expect(stalledStatuses(rows(row()), shells, now, 30, children).stalled).toHaveLength(1);
  });

  it("ignores finished children, so they cannot postpone the stall", () => {
    const late = "2026-12-20T11:58:00.000Z";
    const shells = new Map([...idleManager, ["worker", shell("worker", PROJECT, "ready", late)]]);
    const children = new Map([[tid("manager"), [tid("worker")]]]);
    const [stall] = stalledStatuses(rows(row()), shells, now, 30, children).stalled;
    expect(stall?.stall.sinceMs).toBe(Date.parse("2026-12-20T11:00:00.000Z"));
  });

  it("does not flag an idle manager whose remote worker is running", () => {
    const status = row({
      remoteAgents: [remote({}), remote({ threadId: "manager", phase: "completed" })],
    });
    expect(stalledStatuses(rows(status), new Map(), now, 30).stalled).toEqual([]);
  });

  it("ignores remote children that are settled, lost or belong to another manager", () => {
    const status = row({
      remoteAgents: [
        remote({
          threadId: "manager",
          phase: "completed",
          lastActivityAt: "2026-12-20T11:00:00.000Z",
          createdByThreadId: undefined,
        }),
        remote({ threadId: "settled", state: "settled" }),
        remote({ threadId: "lost", state: "lost" }),
        remote({ threadId: "stranger", createdByThreadId: "someone-else" }),
      ],
    });
    expect(stalledStatuses(rows(status), new Map(), now, 30).stalled).toHaveLength(1);
  });

  it("keeps the row's linked agent list unchanged", () => {
    const status = row();
    const shells = new Map([...idleManager, ["worker", shell("worker", PROJECT, "running")]]);
    stalledStatuses(rows(status), shells, now, 30, new Map([[tid("manager"), [tid("worker")]]]));
    expect(status.agents).toEqual(["manager"]);
  });
});

describe("remoteManagerChildIds", () => {
  it("skips agents already linked to the row", () => {
    expect(
      remoteManagerChildIds(
        [tid("manager"), tid("remote-worker")],
        [remote({}), remote({ threadId: "other" })],
      ),
    ).toEqual(["other"]);
  });
});
