import type {
  AgentMachinesInput,
  AgentMachinesResult,
  AgentMachineStatus,
  AgentMachineTurnover,
} from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { agentMachineStatusesById } from "./AgentMachinesSettings.logic";
import { MachineActivityView } from "./MachineActivityView";

vi.mock("~/state/entities", () => ({ useThreadShell: () => null }));
vi.mock("~/state/environments", () => ({ useEnvironment: () => null }));

// Exercise the real response filter without adding server sources to the web TS project.
const { agentMachinesRpcResult } = await vi.importActual<{
  agentMachinesRpcResult(
    input: AgentMachinesInput,
    result: AgentMachinesResult,
  ): AgentMachinesResult;
}>("../../../../server/src/agentMachines/rpc");

const machines = ["alpha", "beta"].map((id) => ({
  id,
  label: id,
  baseUrl: `https://${id}.test`,
  enabled: true,
  preference: 50 as const,
}));
const placement = {
  mode: "balanced",
  machines: Object.fromEntries(machines.map((machine) => [machine.id, machine])),
  singleMachineId: null,
  localPreference: 50,
  allowLocalFallback: true,
} as const;
const identity = {
  projectId: "project",
  assignmentId: "build",
  phaseId: "verify",
  attempt: 1,
  owner: "worker",
  duplicateReceipts: 0,
  delayedReceipts: 0,
};

function report(id: string, state: "waiting" | "released" | "started"): AgentMachineStatus {
  const at = (offset: number) => new Date(Date.now() + offset).toISOString();
  const observation = { observedAt: at(-3000), expiresAt: at(120000) };
  const outcome = {
    waiting: { ...observation, state: "waiting", reason: "capacity" },
    released: { ...observation, state: "released", releasedAt: at(-2000) },
    started: { state: "started", completedAt: at(-2000), startedAt: at(-1000), elapsedMs: 1000 },
  } as const;
  const row: AgentMachineTurnover = { ...identity, ...outcome[state] };
  return {
    id,
    status: "connected",
    matchedProjectCount: 1,
    projectCount: 1,
    activity: { reportedAt: at(0), agents: [], jobs: [], turnover: [row] },
  };
}

function view(statuses: AgentMachineStatus[], supportsPendingTurnover: boolean) {
  const result = agentMachinesRpcResult(
    { action: "check", supportsPendingTurnover },
    { machines: statuses },
  );
  return (
    <MachineActivityView
      machines={machines}
      placement={placement}
      check={{
        phase: "done",
        checkedAt: Date.now(),
        statuses: agentMachineStatusesById(result.machines),
      }}
    />
  );
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([false, true])(
  "isolates reused turnover IDs across stale refresh and reconnect (opt-in %s)",
  (optIn) => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", { setInterval, clearInterval });
    vi.stubGlobal("document", new EventTarget());
    const alpha = report("alpha", "waiting");
    act(() => {
      renderer = create(view([alpha, report("beta", "started")], optIn));
    });
    const refresh = (...statuses: AgentMachineStatus[]) => {
      act(() => renderer!.update(view(statuses, optIn)));
    };
    const card = (id: string) => {
      const matches = renderer!.root
        .findAllByType("article")
        .filter((node) => text(node.findByType("h4")) === id);
      expect(matches).toHaveLength(1);
      return text(matches[0]!);
    };
    const pending = optIn ? "Waiting · capacity" : "No completions reported";
    const released = optIn ? "Delay since release at last report" : "No completions reported";
    expect(card("alpha")).toContain(pending);
    expect(card("beta")).toContain("Next start after");

    act(() => {
      vi.advanceTimersByTime(65000);
    });
    refresh(report("beta", "released"), alpha);
    expect(card("alpha")).toContain("Stale report");
    expect(card("alpha")).not.toContain("Waiting · capacity");
    expect(card("beta")).toContain(released);
    expect(card("beta")).not.toContain("Next start after");

    refresh({ ...report("alpha", "waiting"), status: "offline" }, report("beta", "waiting"));
    expect(card("alpha")).toContain("Offline");
    expect(card("alpha")).not.toContain("Waiting · capacity");
    expect(card("beta")).toContain(pending);

    refresh(report("beta", "waiting"), report("alpha", "released"));
    expect(card("alpha")).toContain(released);
    expect(card("alpha")).not.toContain("Waiting · capacity");
    expect(card("beta")).toContain(pending);
    expect(card("beta")).not.toContain("Delay since release");
  },
);
