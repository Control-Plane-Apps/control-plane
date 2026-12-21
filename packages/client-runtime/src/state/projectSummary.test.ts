import type {
  AssistantStatusBoard,
  ProjectStatus,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  activeSummaryPullRequests,
  agentSummaryChanges,
  agentSummaryPullRequest,
  agentSummarySubagents,
  groupSummaryWaiting,
  nextSummaryDecision,
  summaryDecisionCount,
  summaryDecisionCountAcrossProjects,
  summaryDecisionQueue,
  summaryDecisionQueueAcrossProjects,
  summaryAgents,
  summaryAgeLong,
  summaryAgeShort,
  summaryAllWork,
  summaryAsksForUpdate,
  summaryItemAgents,
  summaryNeedsYou,
  summaryPageBackLabel,
  summaryPageParent,
  summaryWaitingGroupPage,
  summaryPullRequests,
  summaryWorking,
  visibleSummarySections,
} from "./projectSummary.ts";

const AT = "2026-12-18T10:00:00.000Z";

function status(id: string, fields: Partial<ProjectStatus>): ProjectStatus {
  return {
    id,
    title: id,
    state: "working",
    summary: `${id} summary`,
    updatedAt: AT,
    ...fields,
  } as ProjectStatus;
}

const decision = (fields: Partial<NonNullable<ProjectStatus["decision"]>> = {}) => ({
  question: "Ship it?",
  recommendation: "Ship it",
  openedAt: AT,
  ...fields,
});

function link(
  number: number,
  snapshot: Partial<NonNullable<ThreadPullRequestLink["snapshot"]>> | null,
  fields: Partial<ThreadPullRequestLink> = {},
): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "acme/app",
    number,
    url: `https://github.com/acme/app/pull/${number}`,
    source: "agent",
    linkedAt: AT,
    stack: null,
    snapshot:
      snapshot === null
        ? null
        : {
            state: "open",
            title: `PR ${number}`,
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: AT,
            syncedAt: AT,
            ...snapshot,
          },
    ...fields,
  } as ThreadPullRequestLink;
}

describe("summaryPullRequests", () => {
  it("lists active pull requests newest first and keeps merged and closed for View all", () => {
    const all = summaryPullRequests([
      {
        pullRequests: [
          link(1, { state: "merged", updatedAt: "2026-12-18T12:00:00.000Z" }),
          link(2, { isDraft: true, updatedAt: "2026-12-18T09:00:00.000Z" }),
          link(3, { checksState: "failing", updatedAt: "2026-12-18T11:00:00.000Z" }),
        ],
      },
      { pullRequests: [link(4, { state: "closed" }), link(5, null)] },
    ]);
    expect(all.map((pr) => pr.number)).toEqual([1, 3, 4, 5, 2]);
    const active = activeSummaryPullRequests(all);
    expect(active.map((pr) => [pr.number, pr.label])).toEqual([
      [3, "Checks failing"],
      [5, "Open"],
      [2, "Draft"],
    ]);
  });

  it("counts a pull request linked from two threads once, with its freshest snapshot", () => {
    const all = summaryPullRequests([
      { pullRequests: [link(7, { title: "Old", updatedAt: "2026-12-17T00:00:00.000Z" })] },
      { pullRequests: [link(7, { title: "New", state: "merged" })] },
    ]);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ title: "New", active: false });
  });

  it("skips dismissed stack members", () => {
    expect(
      summaryPullRequests([{ pullRequests: [link(8, {}, { source: "stack-dismissed" })] }]),
    ).toEqual([]);
  });
});

describe("status sections", () => {
  const statuses = [
    status("q1", { state: "needs-you", kind: "decide", decision: decision() }),
    status("q2", { state: "needs-you", kind: "decide", decision: decision() }),
    status("answered", {
      state: "needs-you",
      kind: "decide",
      decision: decision({ answeredAt: AT }),
    }),
    status("work", { state: "working", kind: "in-progress" }),
    status("move", { state: "needs-you", kind: "your-move", action: "Install the build" }),
    status("w1", { state: "working", kind: "waiting", waitingOn: "Release checks" }),
    status("w2", { state: "working", kind: "waiting", waitingOn: "release checks" }),
    status("w3", { state: "working", kind: "waiting", waitingOn: "Machines" }),
  ];

  it("queues only unanswered decisions", () => {
    expect(summaryDecisionQueue(statuses).map((row) => row.id)).toEqual(["q1", "q2"]);
  });

  it("badges exactly the decisions Make decisions walks through, never Your move rows", () => {
    expect(summaryDecisionCount(statuses)).toBe(summaryDecisionQueue(statuses).length);
    expect(summaryDecisionCount(statuses)).toBe(2);
    // One decision and one Your move: the badge reads 1, as Make decisions does.
    expect(
      summaryDecisionCount([
        status("q", { state: "needs-you", kind: "decide", decision: decision() }),
        status("m", { state: "needs-you", kind: "your-move", action: "Install the build" }),
      ]),
    ).toBe(1);
    expect(
      summaryDecisionCount([
        status("m", { state: "needs-you", kind: "your-move", action: "Install the build" }),
      ]),
    ).toBe(0);
    expect(summaryDecisionCount(undefined)).toBe(0);
    expect(summaryDecisionCount(null)).toBe(0);
  });

  it("puts answered questions with the work in progress", () => {
    expect(new Set(summaryWorking(statuses).map((row) => row.id))).toEqual(
      new Set(["answered", "work"]),
    );
  });

  it("lists your-move items as Needs you", () => {
    expect(summaryNeedsYou(statuses).map((row) => row.id)).toEqual(["move"]);
  });

  it("groups waiting rows by what they wait on, largest first", () => {
    expect(groupSummaryWaiting(statuses)).toEqual([
      { label: "Release checks", count: 2, statusIds: ["w1", "w2"] },
      { label: "Machines", count: 1, statusIds: ["w3"] },
    ]);
  });
});

describe("visibleSummarySections", () => {
  it("drops every empty section, heading and all", () => {
    expect(
      visibleSummarySections({
        needsYou: 0,
        working: 2,
        waiting: 0,
        agents: 1,
        activePullRequests: 0,
      }),
    ).toEqual(["working", "agents"]);
  });
});

describe("nextSummaryDecision", () => {
  const queue = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("starts at the first decision", () => {
    expect(nextSummaryDecision(queue, null)).toEqual({ id: "a" });
  });

  it("advances past the answered one even after it leaves the queue", () => {
    expect(nextSummaryDecision([{ id: "a" }, { id: "c" }], "b", ["a", "b", "c"])).toEqual({
      id: "c",
    });
  });

  it("wraps to the start and ends when nothing is left", () => {
    expect(nextSummaryDecision([{ id: "a" }], "c", ["a", "b", "c"])).toEqual({ id: "a" });
    expect(nextSummaryDecision([{ id: "c" }], "c", ["c"])).toBeNull();
  });
});

describe("summaryAgents", () => {
  const shell = (id: string, fields: Record<string, unknown>) =>
    ({
      id,
      archivedAt: null,
      settledAt: null,
      latestTurn: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      session: null,
      backgroundLiveness: undefined,
      ...fields,
    }) as never;
  const completed = { state: "completed" };

  it("splits running agents from finished unsettled ones and leaves out the coordinator", () => {
    const { working, finished } = summaryAgents(
      [
        shell("coordinator", { session: { status: "running" } }),
        shell("running", { session: { status: "running" } }),
        shell("done", { latestTurn: completed }),
        shell("settled", { latestTurn: completed, settledAt: AT }),
        shell("archived", { latestTurn: completed, archivedAt: AT }),
        shell("fresh", {}),
      ],
      "coordinator",
    );
    expect(working.map((thread: { id: string }) => thread.id)).toEqual(["running"]);
    expect(finished.map((thread: { id: string }) => thread.id)).toEqual(["done"]);
  });

  it("counts failed agents as failed, never finished", () => {
    const { working, failed, finished } = summaryAgents(
      [
        shell("errored-session", { latestTurn: completed, session: { status: "error" } }),
        shell("errored-turn", { latestTurn: { state: "error" } }),
        shell("last-error", {
          latestTurn: completed,
          session: { status: "stopped", lastError: "Provider exited" },
        }),
        shell("settled-failure", { latestTurn: { state: "error" }, settledAt: AT }),
        shell("done", { latestTurn: completed, session: { status: "ready", lastError: null } }),
      ],
      null,
    );
    expect(working).toEqual([]);
    expect(failed.map((thread: { id: string }) => thread.id)).toEqual([
      "errored-session",
      "errored-turn",
      "last-error",
    ]);
    expect(finished.map((thread: { id: string }) => thread.id)).toEqual(["done"]);
  });
});

describe("agent summary", () => {
  it("reports the branch and changed files, or nothing without either", () => {
    expect(
      agentSummaryChanges({ refName: "release/18.19", workingTree: { files: [1, 2, 3] } }),
    ).toEqual({ branch: "release/18.19", fileCount: 3 });
    expect(agentSummaryChanges({ refName: null, workingTree: { files: [] } })).toBeNull();
    expect(agentSummaryChanges(null)).toBeNull();
  });

  it("picks the newest active pull request and says when checks are running", () => {
    const pick = agentSummaryPullRequest([
      link(1, { state: "merged", updatedAt: "2026-12-18T12:00:00.000Z" }),
      link(2, { checksState: "pending", updatedAt: "2026-12-18T11:00:00.000Z" }),
    ]);
    expect(pick).toMatchObject({ number: 2, detail: "Checks running" });
    expect(agentSummaryPullRequest([link(3, { state: "closed" })])).toMatchObject({
      number: 3,
      detail: "Closed",
    });
    expect(agentSummaryPullRequest([])).toBeNull();
  });

  it("lists working subagents first, then the rest in spawn order", () => {
    const agent = (id: string, status: string, firstSeenAt: string) =>
      ({ id, title: id, status, firstSeenAt }) as never;
    const rows = agentSummarySubagents({
      directAgents: [
        agent("font", "completed", "2026-12-18T10:00:00.000Z"),
        agent("snapshot", "idle", "2026-12-18T10:01:00.000Z"),
        agent("header", "running", "2026-12-18T10:02:00.000Z"),
      ],
      workflows: [
        {
          workflow: agent("flow", "failed", "2026-12-18T09:00:00.000Z"),
          phases: [],
          unphasedMembers: [],
        },
      ],
    });
    expect(rows.map((row) => [row.id, row.state])).toEqual([
      ["header", "working"],
      ["flow", "failed"],
      ["font", "done"],
      ["snapshot", "done"],
    ]);
  });
});

describe("decisions across Projects", () => {
  const board = (projectId: string, statuses: ProjectStatus[]): AssistantStatusBoard =>
    ({
      environmentId: "env",
      machineLabel: "Mac",
      projectId,
      projectTitle: `Project ${projectId}`,
      coordinatorThreadId: `${projectId}-coordinator`,
      stale: false,
      statuses,
    }) as unknown as AssistantStatusBoard;
  const open = (id: string, openedAt: string) =>
    status(id, { state: "needs-you", kind: "decide", decision: decision({ openedAt }) });
  const boards = [
    board("a", [
      open("a1", "2026-12-18T09:00:00.000Z"),
      status("a2", { state: "needs-you", kind: "your-move" }),
      status("a3", {
        state: "needs-you",
        kind: "decide",
        decision: decision({ answeredAt: AT, answer: "Yes" }),
      }),
    ]),
    board("b", [open("b1", "2026-12-18T11:00:00.000Z")]),
    board("c", []),
  ];

  it("steps through every Project's open decisions, each with its own Project", () => {
    const queue = summaryDecisionQueueAcrossProjects(boards);
    expect(queue.map((entry) => [entry.projectId, entry.status.id])).toEqual([
      ["b", "b1"],
      ["a", "a1"],
    ]);
    expect(queue[0]?.projectTitle).toBe("Project b");
    expect(queue[0]?.coordinatorThreadId).toBe("b-coordinator");
  });

  it("gives the badge exactly the queue's length, the sum of each Project's count", () => {
    expect(summaryDecisionCountAcrossProjects(boards)).toBe(
      summaryDecisionQueueAcrossProjects(boards).length,
    );
    expect(summaryDecisionCountAcrossProjects(boards)).toBe(
      boards.reduce((total, item) => total + summaryDecisionCount(item.statuses), 0),
    );
    expect(summaryDecisionCountAcrossProjects([])).toBe(0);
  });

  it("leaves a Project's own sections filtered to that Project", () => {
    expect(summaryNeedsYou(boards[0]!.statuses).map((item) => item.id)).toEqual(["a2"]);
    expect(summaryWorking(boards[0]!.statuses).map((item) => item.id)).toEqual(["a3"]);
    expect(summaryNeedsYou(boards[1]!.statuses)).toEqual([]);
    expect(summaryDecisionQueue(boards[1]!.statuses).map((item) => item.id)).toEqual(["b1"]);
  });
});

describe("Summary item pages", () => {
  const NOW = Date.parse(AT);
  const isoAt = (epochMillis: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMillis));
  const DAY = 24 * 60 * 60 * 1000;

  it("opens a lone waiting item directly and a shared reason as a group", () => {
    const groups = groupSummaryWaiting([
      status("a", { kind: "waiting", waitingOn: "Machine checks" }),
      status("b", { kind: "waiting", waitingOn: "machine checks" }),
      status("c", { kind: "waiting", waitingOn: "Approval" }),
    ]);
    expect(groups.map(summaryWaitingGroupPage)).toEqual([
      { kind: "group", label: "Machine checks" },
      { kind: "item", statusId: "c" },
    ]);
  });

  it("leads back to the group an item was opened from, else to Summary", () => {
    const fromGroup = { kind: "item", statusId: "a", fromGroup: "Machine checks" } as const;
    expect(summaryPageBackLabel(fromGroup)).toBe("Machine checks");
    expect(summaryPageParent(fromGroup)).toEqual({ kind: "group", label: "Machine checks" });
    expect(summaryPageBackLabel({ kind: "all" })).toBe("Summary");
    expect(summaryPageParent({ kind: "item", statusId: "a" })).toBeNull();
  });

  it("groups all work as Working, Waiting, Queued and Finished, newest finished first", () => {
    const groups = summaryAllWork([
      status("work", { kind: "in-progress" }),
      status("wait", { kind: "waiting", waitingOn: "Approval" }),
      status("old", { state: "done", kind: "done", doneAt: "2026-12-16T10:00:00.000Z" }),
      status("new", {
        state: "done",
        kind: "done",
        doneAt: "2026-12-17T10:00:00.000Z",
        dismissedAt: AT,
      }),
      status("scheduled", { state: "done", kind: "done", scheduleId: "s" }),
      status("ask", { state: "needs-you", kind: "your-move" }),
    ]);
    expect(groups.map((group) => [group.group, group.statuses.map((item) => item.id)])).toEqual([
      ["working", ["work"]],
      ["waiting", ["wait"]],
      ["finished", ["new", "old"]],
    ]);
  });

  it("asks for an update after 3 days without news, never on finished work", () => {
    const old = isoAt(NOW - 3 * DAY);
    expect(summaryAsksForUpdate(status("a", { updatedAt: old }), NOW)).toBe(true);
    expect(summaryAsksForUpdate(status("b", { updatedAt: AT }), NOW)).toBe(false);
    expect(summaryAsksForUpdate(status("c", { kind: "done", updatedAt: old }), NOW)).toBe(false);
  });

  it("formats ages short for rows and long for what an item waits on", () => {
    expect(summaryAgeShort(isoAt(NOW - 12 * 60_000), NOW)).toBe("12m");
    expect(summaryAgeShort(isoAt(NOW - 2 * DAY), NOW)).toBe("2d");
    expect(summaryAgeLong(isoAt(NOW - 2 * DAY), NOW)).toBe("2 days");
    expect(summaryAgeLong(isoAt(NOW - 60 * 60_000), NOW)).toBe("1 hour");
    expect(summaryAgeShort(null, NOW)).toBe("");
  });

  it("lists an item's agents working first, with when they started or ended", () => {
    const shell = (id: string, fields: Record<string, unknown>) =>
      ({
        id,
        title: id,
        archivedAt: null,
        settledAt: null,
        latestTurn: null,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        session: null,
        backgroundLiveness: undefined,
        ...fields,
      }) as never;
    const threads = new Map<string, never>([
      [
        "done",
        shell("done", { latestTurn: { state: "completed", completedAt: AT, startedAt: AT } }),
      ],
      [
        "running",
        shell("running", {
          session: { status: "running" },
          latestTurn: { state: "running", startedAt: AT, requestedAt: AT, completedAt: null },
        }),
      ],
    ]);
    const rows = summaryItemAgents(["done", "running", "missing"], threads);
    expect(rows.map((row) => [(row.thread as { id: string }).id, row.working, row.since])).toEqual([
      ["running", true, AT],
      ["done", false, AT],
    ]);
  });
});
