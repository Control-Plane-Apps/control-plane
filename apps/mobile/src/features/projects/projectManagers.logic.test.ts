import type { EnvironmentProject, EnvironmentThreadShell } from "@cp/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@cp/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  groupProjectManagers,
  menuRunState,
  managerRows,
  projectMenuAgents,
  managerRunState,
  settledProjectMenuAgents,
  visibleWorkers,
  type AgentRunState,
} from "./projectManagers.logic";

interface Agent {
  readonly id: string;
  readonly createdByThreadId?: string;
  readonly state: AgentRunState;
}

const agent = (id: string, state: AgentRunState = null, createdByThreadId?: string): Agent =>
  createdByThreadId === undefined ? { id, state } : { id, state, createdByThreadId };

const ids = (list: ReadonlyArray<Agent>) => list.map((entry) => entry.id);

describe("groupProjectManagers", () => {
  it("nests workers under their manager, finished first, then working, then the rest", () => {
    const groups = groupProjectManagers(
      [
        agent("ship", "working"),
        agent("look", "working", "coordinator"),
        agent("shell", null, "look"),
        agent("foundation", "finished", "look"),
        agent("chat", "working", "look"),
        agent("removal", "finished", "look"),
      ],
      (entry) => entry.state,
    );
    expect(groups.map((group) => [group.manager.id, ids(group.workers)])).toEqual([
      ["ship", []],
      ["look", ["foundation", "removal", "chat", "shell"]],
    ]);
  });

  it("puts a worker's own workers under the top manager", () => {
    const groups = groupProjectManagers(
      [agent("manager"), agent("worker", null, "manager"), agent("helper", "working", "worker")],
      (entry) => entry.state,
    );
    expect(groups.map((group) => [group.manager.id, ids(group.workers)])).toEqual([
      ["manager", ["helper", "worker"]],
    ]);
  });

  it("lists every agent at the top when the server sends no creator", () => {
    const groups = groupProjectManagers([agent("a"), agent("b")], (entry) => entry.state);
    expect(groups.map((group) => [group.manager.id, group.workers.length])).toEqual([
      ["a", 0],
      ["b", 0],
    ]);
  });

  it("survives a creator loop", () => {
    const groups = groupProjectManagers(
      [agent("a", null, "b"), agent("b", null, "a")],
      (entry) => entry.state,
    );
    expect(groups.map((group) => group.manager.id)).toEqual(["a", "b"]);
  });
});

describe("managerRunState", () => {
  const stateOf = (worker: { state: AgentRunState }) => worker.state;

  it("keeps manager attention visible and announced while a worker runs", () => {
    for (const own of ["needs-you", "failed"] as const) {
      expect(managerRunState(own, [{ state: "working" }], stateOf)).toBe(own);
    }
  });

  it("is working while the manager or any worker works", () => {
    expect(managerRunState(null, [{ state: "finished" }, { state: "working" }], stateOf)).toBe(
      "working",
    );
    expect(managerRunState("finished", [{ state: "working" }], stateOf)).toBe("working");
    expect(managerRunState("working", [], stateOf)).toBe("working");
  });

  it("keeps its own state when no worker works", () => {
    expect(managerRunState(null, [{ state: "finished" }, { state: null }], stateOf)).toBe(null);
    expect(managerRunState("finished", [{ state: null }], stateOf)).toBe("finished");
  });
});

describe("visibleWorkers", () => {
  it("shows four and counts the rest until View all", () => {
    const workers = ["1", "2", "3", "4", "5", "6"];
    expect(visibleWorkers(workers, false)).toEqual({ shown: ["1", "2", "3", "4"], more: 2 });
    expect(visibleWorkers(workers, true)).toEqual({ shown: workers, more: 0 });
    expect(visibleWorkers(["1"], false)).toEqual({ shown: ["1"], more: 0 });
  });
});

describe("Project menu without settled agents", () => {
  const NOW = "2026-12-21T12:00:00.000Z";
  interface Shell {
    readonly id: string;
    readonly environmentId: string;
    readonly createdAt: string;
    readonly createdByThreadId?: string;
    readonly settledOverride: "settled" | "active" | null;
    readonly settledAt: string | null;
    readonly snoozedUntil: string | null;
    readonly snoozedAt: string | null;
    readonly hasPendingApprovals: boolean;
    readonly hasPendingUserInput: boolean;
    readonly session: null;
    readonly latestTurn: null;
    readonly latestUserMessageAt: null;
    readonly updatedAt: string;
    readonly remoteAgent?: never;
    readonly state: AgentRunState;
  }
  const shell = (
    id: string,
    options: {
      readonly createdBy?: string;
      readonly settled?: boolean;
      readonly reopened?: boolean;
      readonly linked?: boolean;
      readonly state?: AgentRunState;
    } = {},
  ): Shell => ({
    id,
    environmentId: "local",
    createdAt: "2026-12-20T00:00:00.000Z",
    ...(options.createdBy === undefined ? {} : { createdByThreadId: options.createdBy }),
    settledOverride: options.settled ? "settled" : options.reopened ? "active" : null,
    settledAt: options.settled ? "2026-12-20T10:00:00.000Z" : null,
    snoozedUntil: null,
    snoozedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    session: null,
    latestTurn: null,
    latestUserMessageAt: null,
    updatedAt: "2026-12-20T10:00:00.000Z",
    // A linked machine's worker row carries its placement; only its presence matters here.
    ...(options.linked ? { remoteAgent: { machineId: "office-2", threadId: id } as never } : {}),
    state: options.state ?? null,
  });
  const menu = (agents: ReadonlyArray<Shell>, supportsSettlement = true) => {
    const settled = settledProjectMenuAgents(agents, {
      now: NOW,
      supportsSnooze: true,
      supportsSettlement,
    });
    return groupProjectManagers(
      agents,
      (entry) => entry.state,
      (entry) => settled.has(entry),
    ).map((group) => [group.manager.id, ids(group.workers)]);
  };

  it("hides settled local and linked agents and keeps idle and finished ones", () => {
    expect(
      menu([
        shell("release", { state: "finished" }),
        shell("old-release", { settled: true }),
        shell("office-worker", { createdBy: "release", linked: true, state: "working" }),
        shell("office-done", { createdBy: "release", linked: true, settled: true }),
        shell("idle"),
      ]),
    ).toEqual([
      ["release", ["office-worker"]],
      ["idle", []],
    ]);
  });

  it("still hides a settled linked agent when its environment cannot settle threads", () => {
    expect(
      menu(
        [
          shell("local-settled", { settled: true }),
          shell("linked", { linked: true, settled: true }),
        ],
        false,
      ),
    ).toEqual([["local-settled", []]]);
  });

  it("lists nothing when every agent is settled, and nothing for an empty Project", () => {
    expect(
      menu([shell("a", { settled: true }), shell("b", { settled: true, createdBy: "a" })]),
    ).toEqual([]);
    expect(menu([])).toEqual([]);
  });

  it("lists a reopened agent again", () => {
    const settled = [
      shell("manager", { settled: true }),
      shell("worker", { createdBy: "manager" }),
    ];
    expect(menu(settled)).toEqual([["worker", []]]);
    expect(
      menu([shell("manager", { reopened: true }), shell("worker", { createdBy: "manager" })]),
    ).toEqual([["manager", ["worker"]]]);
  });

  it("keeps a settled manager's active worker, under the nearest listed manager above it", () => {
    expect(
      menu([
        shell("lead"),
        shell("settled-manager", { createdBy: "lead", settled: true }),
        shell("worker", { createdBy: "settled-manager", state: "working" }),
        shell("orphan-parent", { settled: true }),
        shell("orphan", { createdBy: "orphan-parent", state: "working" }),
      ]),
    ).toEqual([
      ["lead", ["worker"]],
      ["orphan", []],
    ]);
  });
});

describe("phone manager rows", () => {
  const stateOf = (entry: Agent) => entry.state;
  const list = (agents: Agent[], open = false) =>
    managerRows(groupProjectManagers(agents, stateOf), stateOf, open).map((row) =>
      "idleCount" in row ? row.idleCount : row.manager.id,
    );

  it("keeps two active managers above eleven idle ones through expansion and collapse", () => {
    const idle = Array.from({ length: 11 }, (_, i) => agent(String(i)));
    const agents = [
      ...idle,
      agent("one", "working"),
      agent("two"),
      agent("worker", "working", "two"),
    ];
    expect(list(agents)).toEqual(["one", "two", 11]);
    expect(list(agents, true)).toEqual(["one", "two", 11, ...ids(idle)]);
    expect(list(agents, false)).toEqual(["one", "two", 11]);
    expect(list([...agents, agent("new", "working", "0")])).toEqual(["0", "one", "two", 10]);
  });

  it("keeps attention and unseen results visible on managers and workers", () => {
    for (const state of ["needs-you", "failed", "finished"] as const) {
      expect(
        list([agent("manager"), agent("worker", state, "manager"), agent("solo", state)]),
      ).toEqual(["manager", "solo"]);
    }
  });

  it("respects visits, questions, approvals and failures", () => {
    const base = {
      backgroundLiveness: null,
      session: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      latestTurn: { state: "completed", completedAt: "2026-12-01T10:00:00Z" },
    } as const;
    const seen = base.latestTurn.completedAt;
    expect(menuRunState(base, undefined, null)).toBe("finished");
    expect(menuRunState(base, seen, null)).toBeNull();
    expect(menuRunState({ ...base, hasPendingApprovals: true }, seen, null)).toBe("needs-you");
    expect(menuRunState({ ...base, hasPendingUserInput: true }, seen, null)).toBe("needs-you");
    expect(
      menuRunState(
        {
          ...base,
          session: { status: "error", updatedAt: "2026-12-01T11:00:00Z", lastError: "failed" },
        },
        seen,
        null,
      ),
    ).toBe("failed");
  });
});

describe("projectMenuAgents", () => {
  it.each([true, false])("keeps an unread linked result outside idle (worker: %s)", (worker) => {
    const before = "2026-12-01T09:00:00Z";
    const completedAt = "2026-12-01T10:00:00Z";
    const home = EnvironmentId.make("home");
    const linked = EnvironmentId.make("linked");
    const manager = ThreadId.make("manager");
    const id = ThreadId.make("result");
    const project: EnvironmentProject = {
      environmentId: home,
      id: ProjectId.make("project"),
      title: "Project",
      workspaceRoot: "/project",
      defaultModelSelection: null,
      scripts: [],
      createdAt: before,
      updatedAt: completedAt,
      assistant: { coordinatorThreadId: ThreadId.make("coordinator") },
      remoteAgents: [
        {
          threadId: id,
          machineId: linked,
          machineLabel: "Linked",
          title: "Result",
          createdAt: before,
          lastActivityAt: completedAt,
          endedAt: null,
          state: "open",
          phase: "completed",
          ...(worker ? { createdByThreadId: manager } : {}),
        },
      ],
    };
    const local = {
      environmentId: home,
      id: manager,
      projectId: project.id,
      archivedAt: null,
      session: null,
      latestTurn: null,
      backgroundLiveness: null,
      updatedAt: before,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
    } as EnvironmentThreadShell;
    const remote = {
      ...local,
      environmentId: linked,
      id,
      projectId: ProjectId.make("destination"),
      updatedAt: completedAt,
      latestTurn: { state: "completed", completedAt },
    } as EnvironmentThreadShell;
    const agents = projectMenuAgents(
      project,
      [{ ...project, environmentId: linked, remoteAgents: [] }, project],
      [
        ...(worker ? [local] : []),
        remote,
        { ...local, id, environmentId: EnvironmentId.make("other") },
        { ...local, environmentId: linked },
        { ...local, projectId: ProjectId.make("other") },
      ],
    );
    const rows = (visited: string) => {
      const stateOf = (thread: EnvironmentThreadShell) => menuRunState(thread, visited, project);
      return managerRows(groupProjectManagers(agents, stateOf), stateOf);
    };
    expect(rows(before)).toMatchObject([
      { manager: { id: worker ? manager : id }, workers: worker ? [{ id }] : [] },
    ]);
    expect(rows(completedAt)).toEqual([{ idleCount: 1 }]);
  });
});
