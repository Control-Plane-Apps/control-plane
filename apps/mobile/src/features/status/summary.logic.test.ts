import type { ProjectStatus, ThreadPullRequestLink } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  summaryAgents,
  summaryPullRequests,
  summaryWaitingOn,
  summaryWorking,
} from "./summary.logic";

function link(
  number: number,
  snapshot: Partial<NonNullable<ThreadPullRequestLink["snapshot"]>> | null,
  linkedAt = "2026-12-18T10:00:00.000Z",
): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "acme/app",
    number,
    url: `https://github.com/acme/app/pull/${number}`,
    source: "created",
    linkedAt,
    stack: null,
    snapshot:
      snapshot === null
        ? null
        : ({
            state: "open",
            title: `PR ${number}`,
            headBranch: "feat",
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: linkedAt,
            ...snapshot,
          } as NonNullable<ThreadPullRequestLink["snapshot"]>),
  } as ThreadPullRequestLink;
}

function status(overrides: Partial<ProjectStatus> & Pick<ProjectStatus, "id" | "state">) {
  return {
    title: overrides.id,
    summary: "Summary.",
    updatedAt: "2026-12-18T10:00:00.000Z",
    ...overrides,
  } as ProjectStatus;
}

describe("summaryPullRequests", () => {
  it("keeps open, draft and failing ones active, newest first, once each", () => {
    const { active, inactive } = summaryPullRequests([
      {
        archivedAt: null,
        pullRequests: [
          link(1, { updatedAt: "2026-12-18T09:00:00.000Z" }),
          link(2, { state: "merged", updatedAt: "2026-12-18T12:00:00.000Z" }),
          link(3, { isDraft: true, updatedAt: "2026-12-18T11:00:00.000Z" }),
        ],
      },
      {
        archivedAt: null,
        pullRequests: [
          link(1, { updatedAt: "2026-12-18T09:00:00.000Z" }),
          link(4, { checksState: "failing", updatedAt: "2026-12-18T13:00:00.000Z" }),
          link(5, { state: "closed" }),
        ],
      },
    ]);
    expect(active.map((pr) => [pr.title, pr.state])).toEqual([
      ["PR 4", "failing"],
      ["PR 3", "draft"],
      ["PR 1", "open"],
    ]);
    expect(inactive.map((pr) => pr.state)).toEqual(["merged", "closed"]);
  });

  it("treats an unsynced link as open and skips dismissed stack members and archived threads", () => {
    const dismissed = { ...link(7, null), source: "stack-dismissed" as const };
    const { active } = summaryPullRequests([
      { archivedAt: null, pullRequests: [link(6, null), dismissed] },
      { archivedAt: "2026-12-18T00:00:00.000Z", pullRequests: [link(8, null)] },
    ]);
    expect(active.map((pr) => pr.title)).toEqual(["acme/app #6"]);
  });
});

describe("summary sections", () => {
  it("lists only running work under Working", () => {
    const statuses = [
      status({ id: "a", state: "working" }),
      status({ id: "b", state: "queued" }),
      status({ id: "c", state: "done" }),
    ];
    expect(summaryWorking(statuses).map((s) => s.id)).toEqual(["a"]);
    expect(summaryWorking([status({ id: "q", state: "queued" })])).toEqual([]);
  });

  it("groups Waiting on by who it waits on, biggest first", () => {
    const statuses = [
      status({ id: "a", state: "working", kind: "waiting", waitingOn: "Release checks" }),
      status({ id: "b", state: "working", kind: "waiting", waitingOn: "Release checks" }),
      status({ id: "c", state: "working", kind: "waiting", waitingOn: "Other agents" }),
      status({ id: "d", state: "working" }),
    ];
    expect(summaryWaitingOn(statuses)).toEqual([
      { label: "Release checks", count: 2 },
      { label: "Other agents", count: 1 },
    ]);
  });

  it("counts working agents and unseen finished ones, skipping settled and archived", () => {
    const base = {
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      session: null,
      backgroundLiveness: null,
      latestTurn: null,
      archivedAt: null,
      settledAt: null,
    };
    const finishedTurn = {
      turnId: "t",
      state: "completed",
      requestedAt: "2026-12-18T10:00:00.000Z",
      startedAt: "2026-12-18T10:00:00.000Z",
      completedAt: "2026-12-18T11:00:00.000Z",
      assistantMessageId: null,
    };
    const threads = [
      { ...base, id: "w", session: { status: "running" } },
      { ...base, id: "f", latestTurn: finishedTurn, lastVisitedAt: "2026-12-18T10:30:00.000Z" },
      { ...base, id: "seen", latestTurn: finishedTurn, lastVisitedAt: "2026-12-18T12:00:00.000Z" },
      { ...base, id: "s", session: { status: "running" }, settledAt: "2026-12-18T12:00:00.000Z" },
    ] as unknown as Parameters<typeof summaryAgents>[0];
    const { working, finished } = summaryAgents(threads);
    expect(working.map((t) => (t as unknown as { id: string }).id)).toEqual(["w"]);
    expect(finished.map((t) => (t as unknown as { id: string }).id)).toEqual(["f"]);
  });
});
