import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TurnId,
  type StatusRemoteAgent,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  convertSummary,
  countRunningAgents,
  defaultProjectFolder,
  localCoordinatorCandidates,
  partitionAssistants,
  planAssistantScaffold,
  rollupAssistantStatus,
  searchableAssistantAgents,
  sectionAssistantAgents,
  selectTaskProjectOptions,
  selectWorkspaceProjects,
} from "./assistants.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { derivePhysicalProjectKey } from "./projectGrouping.ts";
import { resolveSidebarTitleState, type SidebarThreadStatus } from "./threadStatus.ts";

const primary = EnvironmentId.make("primary");
const remote = EnvironmentId.make("remote");
const NOW = "2026-09-28T12:00:00.000Z";

function project(
  id: string,
  overrides: Partial<EnvironmentProject> & { coordinator?: string; archivedAt?: string } = {},
): EnvironmentProject {
  const { coordinator, archivedAt, ...rest } = overrides;
  return {
    environmentId: primary,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot: `/work/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    ...(coordinator
      ? {
          assistant: {
            coordinatorThreadId: ThreadId.make(coordinator),
            ...(archivedAt ? { archivedAt } : {}),
          },
        }
      : {}),
    ...rest,
  };
}

function thread(
  id: string,
  projectId: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    environmentId: primary,
    id: ThreadId.make(id),
    projectId: ProjectId.make(projectId),
    title: id,
    modelSelection: { instanceId: "codex", model: "gpt-5" } as never,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    latestTurn: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    session: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  };
}

function session(status: "starting" | "running" | "ready" | "error") {
  return { status } as unknown as EnvironmentThreadShell["session"];
}

describe("partitionAssistants", () => {
  it("lists nowhere a copy a move left behind (a hidden rollback snapshot)", () => {
    const live = project("home", { coordinator: "coord" });
    const archived = project("old", {
      coordinator: "old-coord",
      archivedAt: "2026-11-01T00:00:00.000Z",
    });
    const retired = {
      ...archived,
      id: ProjectId.make("left"),
      assistant: { ...archived.assistant!, retiredAt: "2026-11-23T00:00:00.000Z" },
    };
    const partition = partitionAssistants([live, archived, retired], [], primary);
    expect(partition.assistants.map((entry) => entry.project.id)).toEqual(["home"]);
    expect(partition.archivedAssistants.map((entry) => entry.project.id)).toEqual(["old"]);
  });

  it("keeps the input arrays when no Project exists", () => {
    const projects = [project("web")];
    const threads = [thread("t1", "web")];
    const partition = partitionAssistants(projects, threads, primary);
    expect(partition.assistants).toEqual([]);
    expect(partition.workspaceProjects).toBe(projects);
    expect(partition.workspaceThreads).toBe(threads);
    expect(selectWorkspaceProjects(projects)).toBe(projects);
  });

  it("lists arranged Projects by synced key ahead of the default order", () => {
    const alpha = project("alpha", { coordinator: "a" });
    const beta = project("beta", { coordinator: "b", orderKey: "n" });
    const gamma = project("gamma", { coordinator: "g", orderKey: "d" });
    const remoteDelta = project("delta", {
      coordinator: "x",
      environmentId: remote,
      orderKey: "h",
    });
    const partition = partitionAssistants([alpha, beta, gamma, remoteDelta], [], primary);
    expect(partition.assistants.map((entry) => entry.project.id)).toEqual([
      "gamma",
      "delta",
      "beta",
      "alpha",
    ]);
  });

  it("routes Project threads to their Project and hides archived Projects", () => {
    const personal = project("personal", { coordinator: "coord" });
    const archived = project("old", { coordinator: "old-coord", archivedAt: NOW });
    const web = project("web");
    const threads = [
      thread("coord", "personal"),
      thread("sales", "personal"),
      thread("gone", "personal", { archivedAt: NOW }),
      thread("old-coord", "old"),
      thread("old-agent", "old"),
      thread("task", "web"),
    ];

    const partition = partitionAssistants([personal, archived, web], threads, primary);

    expect(partition.workspaceProjects).toEqual([web]);
    expect(partition.workspaceThreads.map((entry) => entry.id)).toEqual(["task"]);
    expect(partition.assistants).toHaveLength(1);
    expect(partition.assistants[0]).toMatchObject({
      project: personal,
      projectKey: derivePhysicalProjectKey(personal),
      coordinator: { id: "coord" },
    });
    expect(partition.assistants[0]?.agents.map((entry) => entry.id)).toEqual(["sales"]);
    expect(partition.archivedAssistants.map((entry) => entry.project.id)).toEqual(["old"]);
    expect(partition.archivedAssistants[0]?.agents.map((entry) => entry.id)).toEqual(["old-agent"]);
  });

  it("orders the primary environment first, then by title", () => {
    const projects = [
      project("zeta", { coordinator: "z" }),
      project("alpha-remote", { coordinator: "a", environmentId: remote, title: "Alpha" }),
      project("beta", { coordinator: "b", title: "Beta" }),
      project("alpha", { coordinator: "c", title: "Alpha" }),
    ];
    const titles = partitionAssistants(projects, [], primary).assistants.map(
      (entry) => `${entry.project.environmentId}:${entry.project.title}`,
    );
    expect(titles).toEqual(["primary:Alpha", "primary:Beta", "primary:zeta", "remote:Alpha"]);
  });

  it("matches threads by environment as well as project id", () => {
    const personal = project("shared", { coordinator: "coord" });
    const remoteThread = thread("remote-task", "shared", { environmentId: remote });
    const partition = partitionAssistants([personal], [remoteThread], primary);
    expect(partition.workspaceThreads).toEqual([remoteThread]);
    expect(partition.assistants[0]?.coordinator).toBeNull();
  });
});

describe("remote Project membership", () => {
  const placement: StatusRemoteAgent = {
    threadId: ThreadId.make("agent"),
    machineId: remote,
    machineLabel: "NickPC",
    title: "Verify reports",
    createdAt: NOW,
    lastActivityAt: null,
    endedAt: null,
    phase: "running",
    state: "open",
  };
  const home = (...remoteAgents: StatusRemoteAgent[]) =>
    project("home", { coordinator: "coord", remoteAgents });

  it("combines the worker's actual shell with its placement and leaves colliding IDs alone", () => {
    const worker = thread("agent", "worker-project", { environmentId: remote, pinnedAt: NOW });
    const unrelated = thread("agent", "different-workspace");
    const value = partitionAssistants([home(placement)], [worker, unrelated], primary);
    expect(value.workspaceThreads).toEqual([unrelated]);
    const agents = value.assistants[0]!.agents;
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      environmentId: remote,
      pinnedAt: NOW,
      remoteAgent: placement,
    });
    expect(countRunningAgents(agents)).toBe(1);
  });

  it("keeps the placing manager on remote rows, preferring the home's placement", () => {
    const manager = ThreadId.make("manager");
    const placed = { ...placement, createdByThreadId: manager };
    const worker = thread("agent", "worker-project", { environmentId: remote });
    const agentsFor = (agent: StatusRemoteAgent, shells: EnvironmentThreadShell[]) =>
      partitionAssistants([home(agent)], shells, primary).assistants[0]!.agents;
    // Without a worker shell, with one, and with a newer one than the placement.
    expect(agentsFor(placed, [])[0]?.createdByThreadId).toBe(manager);
    expect(agentsFor(placed, [worker])[0]?.createdByThreadId).toBe(manager);
    const fresh = { ...placed, lastActivityAt: "2025-01-01T00:00:00.000Z" };
    expect(agentsFor(fresh, [worker])[0]?.createdByThreadId).toBe(manager);
    // An older home sends no creator: fall back to the worker's own record, else none.
    const own = { ...worker, createdByThreadId: manager };
    expect(agentsFor(placement, [own])[0]?.createdByThreadId).toBe(manager);
    expect(agentsFor(placement, [worker])[0]).not.toHaveProperty("createdByThreadId");
  });

  it("preserves known snooze and unread data without carrying a stale completion into a new run", () => {
    const when = "2026-09-29T12:00:00.000Z";
    const worker = thread("agent", "worker-project", {
      environmentId: remote,
      snoozedUntil: when,
      snoozedAt: NOW,
      latestTurn: {
        turnId: TurnId.make("last"),
        state: "completed",
        requestedAt: NOW,
        startedAt: NOW,
        completedAt: NOW,
        assistantMessageId: null,
      },
    });
    const projected = (agent: StatusRemoteAgent) =>
      partitionAssistants([home(agent)], [worker], primary).assistants[0]!.agents[0]!;
    const sectionsFor = (agent: StatusRemoteAgent) =>
      sectionAssistantAgents([projected(agent)], {
        now: NOW,
        supportsSettlement: true,
        supportsSnooze: true,
      });
    expect(sectionsFor(placement).snoozed).toHaveLength(1);
    expect(resolveSidebarTitleState(projected(placement))).toBe("working");
    expect(resolveSidebarTitleState(projected({ ...placement, phase: "completed" }))).toBe(
      "finished",
    );
    expect(sectionsFor({ ...placement, phase: "waiting_for_input" }).active).toHaveLength(1);
    expect(sectionsFor({ ...placement, state: "settled" }).settled).toHaveLength(1);
  });

  it("keeps a lost worker searchable only when its own unarchived shell still exists", () => {
    const worker = thread("agent", "peer", { environmentId: remote });
    const lost = { ...placement, state: "lost" } as const;
    const remoteSettled = {
      ...placement,
      threadId: ThreadId.make("settled"),
      state: "settled",
    } as const;
    const localSettled = thread("local", "home", { settledOverride: "settled" });
    const project = home(lost, remoteSettled);
    const value = partitionAssistants([project], [worker, localSettled], primary);
    const entry = value.assistants[0]!;
    expect(value.workspaceThreads).toEqual([]);
    expect(entry.agents.map((agent) => agent.id)).toEqual([
      localSettled.id,
      remoteSettled.threadId,
    ]);
    expect(entry.searchOnlyAgents).toEqual([{ ...worker, remoteAgent: lost }]);
    expect(searchableAssistantAgents(entry).map((agent) => agent.id)).toEqual([
      localSettled.id,
      remoteSettled.threadId,
      worker.id,
    ]);
    const settledWorker = { ...worker, settledOverride: "settled" as const, settledAt: NOW };
    const settledEntry = partitionAssistants([home(lost)], [settledWorker], primary).assistants[0]!;
    expect(settledEntry.searchOnlyAgents).toBeUndefined();
    expect(searchableAssistantAgents(settledEntry)).toHaveLength(1);
    expect(
      sectionAssistantAgents(settledEntry.agents, {
        now: NOW,
        supportsSettlement: true,
        supportsSnooze: true,
      }).settled.map((agent) => agent.id),
    ).toEqual([worker.id]);
    for (const shells of [[], [{ ...worker, archivedAt: NOW }]]) {
      const partition = partitionAssistants([home(lost)], shells, primary);
      expect(searchableAssistantAgents(partition.assistants[0]!)).toEqual([]);
      expect(partition.workspaceThreads).toEqual([]);
    }
  });

  it("projects retained rows without a worker shell and stops counting after the outage grace", () => {
    const start = Date.parse(NOW);
    const takingInput = {
      ...placement,
      phase: "waiting_for_input",
      unreachableSince: NOW,
    } as const;
    const settled = { ...placement, threadId: ThreadId.make("done"), state: "settled" } as const;
    const lost = { ...placement, threadId: ThreadId.make("lost"), state: "lost" } as const;
    const projects = [home(takingInput, settled, lost)];
    const before = partitionAssistants(projects, [], primary, start + 59_999).assistants[0]!.agents;
    const after = partitionAssistants(projects, [], primary, start + 60_000).assistants[0]!.agents;
    expect(before).toHaveLength(2);
    expect(before[0]).toMatchObject({ title: placement.title, hasPendingUserInput: true });
    expect(countRunningAgents(before)).toBe(1);
    expect(countRunningAgents(after)).toBe(0);
    const sections = sectionAssistantAgents(after, {
      now: NOW,
      supportsSettlement: false,
      supportsSnooze: false,
    });
    expect(sections.settled.map((agent) => agent.id)).toEqual([settled.threadId]);
    expect(sections.active.map((agent) => agent.id)).toEqual([placement.threadId]);
  });
});

describe("selectTaskProjectOptions", () => {
  const global = (id: string, archivedAt?: string, environmentId = primary) =>
    project(id, {
      environmentId,
      title: "Assistant",
      assistant: {
        coordinatorThreadId: ThreadId.make(`${id}-coord`),
        scope: "global",
        ...(archivedAt ? { archivedAt } : {}),
      },
    });

  it("drops global Assistants (live and archived), archived Projects and plain workspaces", () => {
    const options = selectTaskProjectOptions([
      global("a1"),
      global("a2", NOW),
      global("a3", undefined, remote),
      project("hometrace", { coordinator: "c1" }),
      project("lucive", { coordinator: "c2", archivedAt: NOW }),
      project("plain"),
    ]);
    expect(options.map((p) => p.id)).toEqual(["hometrace"]);
  });

  it("dedupes one Project seen from several environments", () => {
    const options = selectTaskProjectOptions([
      project("site", { coordinator: "c1" }),
      project("site", { coordinator: "c1", environmentId: remote }),
    ]);
    expect(options).toHaveLength(1);
  });
});

describe("sectionAssistantAgents", () => {
  const options = { now: NOW, supportsSnooze: true, supportsSettlement: true };

  it("applies snoozed, then settled, then pinned precedence", () => {
    const sections = sectionAssistantAgents(
      [
        thread("pinned-snoozed", "p", {
          pinnedAt: NOW,
          snoozedUntil: "2026-09-29T00:00:00.000Z",
          snoozedAt: NOW,
        }),
        thread("pinned-settled", "p", { pinnedAt: NOW, settledOverride: "settled" }),
        thread("pinned", "p", { pinnedAt: NOW }),
        thread("active", "p"),
        thread("woke", "p", { snoozedUntil: "2026-09-27T00:00:00.000Z", snoozedAt: NOW }),
      ],
      options,
    );
    expect(sections.snoozed.map((entry) => entry.id)).toEqual(["pinned-snoozed"]);
    expect(sections.settled.map((entry) => entry.id)).toEqual(["pinned-settled"]);
    expect(sections.standing.map((entry) => entry.id)).toEqual(["pinned"]);
    expect(sections.active.map((entry) => entry.id).toSorted()).toEqual(["active", "woke"]);
  });

  it("ignores snooze and settlement the environment does not support", () => {
    const sections = sectionAssistantAgents(
      [
        thread("snoozed", "p", { snoozedUntil: "2026-09-29T00:00:00.000Z", snoozedAt: NOW }),
        thread("settled", "p", { settledOverride: "settled" }),
      ],
      { now: NOW, supportsSnooze: false, supportsSettlement: false },
    );
    expect(sections.snoozed).toEqual([]);
    expect(sections.settled).toEqual([]);
    expect(sections.active).toHaveLength(2);
  });

  it("orders snoozed by soonest wake and settled by latest settle", () => {
    const sections = sectionAssistantAgents(
      [
        thread("late-wake", "p", { snoozedUntil: "2026-09-30T00:00:00.000Z", snoozedAt: NOW }),
        thread("early-wake", "p", { snoozedUntil: "2026-09-29T00:00:00.000Z", snoozedAt: NOW }),
        thread("old-settle", "p", {
          settledOverride: "settled",
          settledAt: "2026-09-01T00:00:00.000Z",
        }),
        thread("new-settle", "p", {
          settledOverride: "settled",
          settledAt: "2026-09-20T00:00:00.000Z",
        }),
      ],
      options,
    );
    expect(sections.snoozed.map((entry) => entry.id)).toEqual(["early-wake", "late-wake"]);
    expect(sections.settled.map((entry) => entry.id)).toEqual(["new-settle", "old-settle"]);
  });
});

describe("countRunningAgents", () => {
  it("counts live and blocked agents, not ready or failed ones", () => {
    const personal = project("personal", { coordinator: "coord" });
    const threads = [
      thread("coord", "personal", { session: session("running") }),
      thread("starting", "personal", { session: session("starting") }),
      thread("running", "personal", { session: session("running") }),
      thread("approval", "personal", { hasPendingApprovals: true }),
      thread("input", "personal", { hasPendingUserInput: true }),
      thread("ready", "personal", { session: session("ready") }),
      thread("failed", "personal", { session: session("error") }),
    ];
    const [entry] = partitionAssistants([personal], threads, primary).assistants;
    expect(countRunningAgents(entry!.agents)).toBe(4);
  });
});

describe("rollupAssistantStatus", () => {
  it("puts failed below working and above monitoring", () => {
    expect(
      rollupAssistantStatus({
        statuses: ["ready", "failed", "working"],
        coordinatorUnread: false,
        agentsUnread: false,
      }),
    ).toBe("working");
    expect(
      rollupAssistantStatus({
        statuses: ["monitoring", "failed"],
        coordinatorUnread: true,
        agentsUnread: false,
      }),
    ).toBe("failed");
    expect(
      rollupAssistantStatus({
        statuses: ["working", "input", "approval"],
        coordinatorUnread: false,
        agentsUnread: false,
      }),
    ).toBe("approval");
  });

  it("ranks a missed or failed schedule below working and above unread", () => {
    const rollup = (statuses: SidebarThreadStatus[]) =>
      rollupAssistantStatus({
        statuses,
        coordinatorUnread: true,
        agentsUnread: false,
        scheduleAttention: true,
      });
    expect(rollup(["ready"])).toBe("failed");
    expect(rollup(["monitoring"])).toBe("failed");
    expect(rollup(["working"])).toBe("working");
    expect(rollup(["input"])).toBe("input");
    expect(rollup(["approval"])).toBe("approval");
  });

  it("falls back to coordinator unread only when nothing is live", () => {
    expect(
      rollupAssistantStatus({ statuses: ["ready"], coordinatorUnread: true, agentsUnread: false }),
    ).toBe("unread");
    expect(
      rollupAssistantStatus({ statuses: ["ready"], coordinatorUnread: true, agentsUnread: true }),
    ).toBe("unread");
    // Agent results reach the coordinator, so an unread agent alone lights nothing.
    expect(
      rollupAssistantStatus({ statuses: ["ready"], coordinatorUnread: false, agentsUnread: true }),
    ).toBeNull();
    expect(
      rollupAssistantStatus({ statuses: [], coordinatorUnread: false, agentsUnread: false }),
    ).toBeNull();
  });
});

describe("planAssistantScaffold", () => {
  it("writes every file into an empty folder", () => {
    expect(planAssistantScaffold({ existingNames: [], instructions: "  Be brief.  " })).toEqual([
      { relativePath: "AGENTS.md", contents: "Be brief.\n" },
      { relativePath: "CLAUDE.md", contents: "@AGENTS.md\n" },
      { relativePath: "MEMORY.md", contents: expect.stringContaining("# Memory") },
    ]);
  });

  it("writes only missing files, matching names case-insensitively", () => {
    const files = planAssistantScaffold({
      existingNames: ["agents.md", "MEMORY.md", "src"],
      instructions: "ignored",
    });
    expect(files.map((file) => file.relativePath)).toEqual(["CLAUDE.md"]);
  });
});

describe("defaultProjectFolder", () => {
  it("falls back to project when the name has no ASCII slug", () => {
    expect(
      defaultProjectFolder({ parentPath: "/Users/n/Projects", existingNames: [], name: "日本" }),
    ).toBe("/Users/n/Projects/project");
    expect(
      defaultProjectFolder({
        parentPath: "/Users/n/Projects/",
        existingNames: [],
        name: "Café Ops",
      }),
    ).toBe("/Users/n/Projects/cafe-ops");
  });

  it("suffixes collisions with -2, -3", () => {
    expect(
      defaultProjectFolder({
        parentPath: "/Users/n/Projects",
        existingNames: ["personal", "Personal-2"],
        name: "Personal",
      }),
    ).toBe("/Users/n/Projects/personal-3");
    expect(
      defaultProjectFolder({ parentPath: "C:\\Users\\n", existingNames: [], name: "Work" }),
    ).toBe("C:\\Users\\n\\work");
  });
});

describe("Convert helpers", () => {
  const threads = [
    thread("coord", "w"),
    thread("pinned", "w", { pinnedAt: NOW }),
    thread("plain", "w"),
    thread("worktree", "w", { worktreePath: "/wt/one", pinnedAt: NOW }),
    thread("archived", "w", { archivedAt: NOW }),
  ];

  it("counts agents and standing agents, excluding the coordinator and archived threads", () => {
    expect(convertSummary(threads, null)).toEqual({ agents: 4, standing: 2 });
    expect(convertSummary(threads, ThreadId.make("pinned"))).toEqual({ agents: 3, standing: 1 });
  });

  it("offers only live Local threads as coordinators", () => {
    expect(
      localCoordinatorCandidates(threads)
        .map((entry) => entry.id)
        .toSorted(),
    ).toEqual(["coord", "pinned", "plain"]);
  });
});
