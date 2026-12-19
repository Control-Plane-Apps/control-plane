import type { AssistantAgentSections } from "@t3tools/client-runtime/state/assistants";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  assistantChannelRows,
  assistantExpansionKey,
  flattenAssistantJumpOrder,
  groupAgentRowsByManager,
  hasWorkingWorker,
  orderAssistantModels,
  orderAssistantsByPreference,
  resolveThreadManagerId,
  selectableThreadKeys,
  settleableSelection,
  visibleManagerWorkers,
} from "./sidebarAssistants.logic";

const env = EnvironmentId.make("env");

function thread(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    environmentId: env,
    id: ThreadId.make(id),
    projectId: ProjectId.make("personal"),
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

const ids = (threads: readonly EnvironmentThreadShell[]) => threads.map((value) => value.id);

function sections(
  input: Partial<AssistantAgentSections<EnvironmentThreadShell>>,
): AssistantAgentSections<EnvironmentThreadShell> {
  return { standing: [], active: [], snoozed: [], settled: [], ...input };
}

const settledAgents = Array.from({ length: 13 }, (_, index) => thread(`settled-${index + 1}`));

describe("flattenAssistantJumpOrder", () => {
  const personal = {
    key: assistantExpansionKey("env", "personal"),
    coordinator: thread("personal-coordinator"),
    sections: sections({
      standing: [thread("sales")],
      active: [thread("flights")],
      snoozed: [thread("later")],
      settled: settledAgents,
    }),
  };
  const work = {
    key: assistantExpansionKey("env", "work"),
    coordinator: thread("work-coordinator"),
    sections: sections({ active: [thread("research")] }),
  };

  it("puts each coordinator first and skips the agents of collapsed Projects", () => {
    expect(ids(flattenAssistantJumpOrder([personal, work], new Set()))).toEqual([
      "personal-coordinator",
      "work-coordinator",
    ]);
    expect(ids(flattenAssistantJumpOrder([personal, work], new Set([work.key])))).toEqual([
      "personal-coordinator",
      "work-coordinator",
      "research",
    ]);
  });

  it("follows the rendered order and leaves settled agents to the settled view", () => {
    expect(ids(flattenAssistantJumpOrder([personal], new Set([personal.key])))).toEqual([
      "personal-coordinator",
      "sales",
      "flights",
      "later",
    ]);
  });

  it("keeps the open settled agent in the list", () => {
    expect(
      ids(flattenAssistantJumpOrder([personal], new Set([personal.key]), "env:settled-3")),
    ).toEqual(["personal-coordinator", "sales", "flights", "later", "settled-3"]);
  });

  it("lists the agents of a Project whose coordinator shell has not arrived", () => {
    expect(
      ids(flattenAssistantJumpOrder([{ ...work, coordinator: null }], new Set([work.key]))),
    ).toEqual(["research"]);
  });
});

describe("selectableThreadKeys", () => {
  it("drops coordinators from the range-select order", () => {
    expect(
      selectableThreadKeys(["coordinator", "agent", "task"], new Set(["coordinator"])),
    ).toEqual(["agent", "task"]);
    expect(selectableThreadKeys(["a", "b"], new Set())).toEqual(["a", "b"]);
  });
});

it("moves settled channels off the active list and restores pin order on wake", () => {
  const manager = thread("manager", { pinnedAt: "2026-01-01T00:00:00.000Z" });
  const other = thread("other", { pinnedAt: "2026-01-02T00:00:00.000Z" });
  const settled = { ...manager, settledOverride: "settled" as const };
  expect(assistantChannelRows([other, settled, thread("unpinned")])).toEqual({
    active: [other],
    settled: [settled],
  });
  expect(assistantChannelRows([other, manager]).active).toEqual([manager, other]);
});

describe("settleableSelection", () => {
  const coordinatorId = ThreadId.make("coordinator");
  const projectByKey = new Map([
    ["env:personal", { assistant: { coordinatorThreadId: coordinatorId } }],
    ["env:website", { assistant: null }],
  ]);
  const inProject = (id: string, pinnedAt: string | null) => ({
    environmentId: "env",
    projectId: "personal",
    id: ThreadId.make(id),
    pinnedAt,
  });

  it("excludes coordinators but includes pinned agents and ordinary threads", () => {
    const selection = [
      inProject("coordinator", null),
      inProject("standing", "2026-09-28T00:00:00.000Z"),
      inProject("one-off", null),
      {
        environmentId: "env",
        projectId: "website",
        id: ThreadId.make("pinned-task"),
        pinnedAt: "2026-09-28T00:00:00.000Z",
      },
      { environmentId: "env", projectId: "website", id: ThreadId.make("task"), pinnedAt: null },
    ];
    expect(settleableSelection(selection, projectByKey).map((value) => value.id)).toEqual([
      "standing",
      "one-off",
      "pinned-task",
      "task",
    ]);
  });
});

describe("orderAssistantsByPreference", () => {
  const rows = ["a", "b", "c"].map((key) => ({ key }));
  const keys = (list: readonly { key: string }[]) => list.map((row) => row.key);

  it("keeps the default order without a saved order", () => {
    expect(orderAssistantsByPreference(rows, [])).toBe(rows);
  });

  it("follows the saved order and drops stale keys", () => {
    expect(keys(orderAssistantsByPreference(rows, ["c", "gone", "a", "b"]))).toEqual([
      "c",
      "a",
      "b",
    ]);
  });

  it("puts Projects without a saved place after the ordered ones", () => {
    expect(keys(orderAssistantsByPreference(rows, ["c", "b"]))).toEqual(["c", "b", "a"]);
  });
});

describe("orderAssistantModels", () => {
  const model = (key: string, orderKey?: string) => ({
    key,
    entry: { project: { orderKey } },
  });
  const keys = (list: readonly { key: string }[]) => list.map((row) => row.key);

  it("applies the saved order when nothing is arranged", () => {
    const rows = [model("a"), model("b"), model("c")];
    expect(keys(orderAssistantModels(rows, ["c", "a"]))).toEqual(["c", "a", "b"]);
  });

  it("lets arranged Projects lead and the saved order arrange only the rest", () => {
    // The partition hands arranged Projects over first and already in key order.
    const rows = [model("x", "d"), model("y", "m"), model("a"), model("b"), model("c")];
    expect(keys(orderAssistantModels(rows, ["c", "y", "a"]))).toEqual(["x", "y", "c", "a", "b"]);
  });
});

describe("groupAgentRowsByManager", () => {
  const coordinator = ThreadId.make("coord");
  const reply = (id: string, creator: string | null) => ({
    ...thread(id),
    ...(creator === null ? {} : { createdByThreadId: ThreadId.make(creator) }),
  });
  const rows = (...threads: ReturnType<typeof reply>[]) =>
    threads.map((entry) => ({ thread: entry, section: "active" as const }));

  it("nests workers under the listed manager that created them", () => {
    const grouped = groupAgentRowsByManager(
      rows(reply("m", "coord"), reply("w1", "m"), reply("solo", null), reply("w2", "m")),
      coordinator,
    );
    expect(grouped.rows.map((row) => row.thread.id)).toEqual(["m", "solo"]);
    expect(grouped.workersByManagerId.get(ThreadId.make("m"))?.map((r) => r.thread.id)).toEqual([
      "w1",
      "w2",
    ]);
  });

  it("keeps coordinator requests and unlisted managers at the top level", () => {
    const grouped = groupAgentRowsByManager(
      rows(reply("a", "coord"), reply("b", "elsewhere")),
      coordinator,
    );
    expect(grouped.rows.map((row) => row.thread.id)).toEqual(["a", "b"]);
    expect(grouped.workersByManagerId.size).toBe(0);
  });

  it("keeps every row flat while the server does not send the creator", () => {
    const grouped = groupAgentRowsByManager(rows(reply("m", null), reply("w", null)), coordinator);
    expect(grouped.rows.map((row) => row.thread.id)).toEqual(["m", "w"]);
    expect(grouped.workersByManagerId.size).toBe(0);
  });

  it("puts a worker's worker under the top manager and survives cycles", () => {
    const nested = groupAgentRowsByManager(
      rows(reply("m", null), reply("w", "m"), reply("ww", "w")),
      coordinator,
    );
    expect(nested.rows.map((row) => row.thread.id)).toEqual(["m"]);
    expect(nested.workersByManagerId.get(ThreadId.make("m"))?.map((r) => r.thread.id)).toEqual([
      "w",
      "ww",
    ]);
    const cycle = groupAgentRowsByManager(rows(reply("x", "y"), reply("y", "x")), coordinator);
    expect(cycle.rows.map((row) => row.thread.id)).toEqual(["x", "y"]);
  });
});

describe("resolveThreadManagerId", () => {
  const shells = new Map(
    [
      thread("m", { createdByThreadId: ThreadId.make("coord") }),
      thread("w", { createdByThreadId: ThreadId.make("m") }),
      thread("ww", { createdByThreadId: ThreadId.make("w") }),
      thread("solo"),
      thread("other", { projectId: ProjectId.make("elsewhere") }),
      thread("stranger", { createdByThreadId: ThreadId.make("other") }),
      thread("orphan", { createdByThreadId: ThreadId.make("gone") }),
      thread("x", { createdByThreadId: ThreadId.make("y") }),
      thread("y", { createdByThreadId: ThreadId.make("x") }),
    ].map((shell) => [shell.id, shell] as const),
  );
  const managerOf = (id: string) =>
    resolveThreadManagerId({
      threadId: ThreadId.make(id),
      projectId: "personal",
      coordinatorId: ThreadId.make("coord"),
      readShell: (threadId) => shells.get(threadId) ?? null,
    });

  it("names the top manager, never the coordinator", () => {
    expect(managerOf("w")).toBe("m");
    expect(managerOf("ww")).toBe("m");
    expect(managerOf("m")).toBeNull();
    expect(managerOf("solo")).toBeNull();
  });

  it("skips creators in another Project, unloaded creators and cycles", () => {
    expect(managerOf("stranger")).toBeNull();
    expect(managerOf("orphan")).toBeNull();
    expect(managerOf("x")).toBeNull();
  });
});

describe("hasWorkingWorker", () => {
  const stateOf = (worker: { state: string | undefined }) => worker.state;

  it("is true when any worker is working", () => {
    expect(
      hasWorkingWorker(
        [{ state: "finished" }, { state: "working" }, { state: undefined }],
        stateOf,
      ),
    ).toBe(true);
  });

  it("ignores finished, idle and waiting workers", () => {
    expect(
      hasWorkingWorker([{ state: "finished" }, { state: "idle" }, { state: undefined }], stateOf),
    ).toBe(false);
    expect(hasWorkingWorker([], stateOf)).toBe(false);
  });
});

describe("visibleManagerWorkers", () => {
  const states: Record<string, string | undefined> = {
    a: undefined,
    b: "working",
    c: "finished",
    d: undefined,
    e: "finished",
    f: undefined,
    g: undefined,
  };
  const workers = Object.keys(states);

  it("orders finished, then working, then the rest, and previews five", () => {
    const result = visibleManagerWorkers(workers, {
      stateOf: (id) => states[id],
      isRoute: () => false,
      showAll: false,
    });
    expect(result.visible).toEqual(["c", "e", "b", "a", "d"]);
    expect(result.hiddenCount).toBe(2);
  });

  it("keeps the open worker visible and shows everything on request", () => {
    expect(
      visibleManagerWorkers(workers, {
        stateOf: (id) => states[id],
        isRoute: (id) => id === "g",
        showAll: false,
      }),
    ).toEqual({ visible: ["c", "e", "b", "a", "d", "g"], hiddenCount: 1 });
    expect(
      visibleManagerWorkers(workers, {
        stateOf: (id) => states[id],
        isRoute: () => false,
        showAll: true,
      }).hiddenCount,
    ).toBe(0);
  });
});
