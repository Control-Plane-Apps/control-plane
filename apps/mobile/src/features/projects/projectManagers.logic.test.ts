import { describe, expect, it } from "vite-plus/test";

import {
  groupProjectManagers,
  managerRunState,
  summaryButtonLabel,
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

describe("Summary badge", () => {
  it("speaks the decision count, and none means no badge", () => {
    expect(summaryButtonLabel(0)).toBe("Summary");
    expect(summaryButtonLabel(1)).toBe("Summary, 1 decision waiting");
    expect(summaryButtonLabel(3)).toBe("Summary, 3 decisions waiting");
  });
});
