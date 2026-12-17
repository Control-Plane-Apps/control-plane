import type { AgentMachineStatus, AgentMachineTurnover } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { MachineActivityView } from "./MachineActivityView";

vi.mock("~/state/entities", () => ({ useThreadShell: () => null }));
vi.mock("~/state/environments", () => ({ useEnvironment: () => null }));

const machine = {
  id: "peer",
  label: "Build machine",
  baseUrl: "https://example.test",
  enabled: true,
  preference: 50,
} as const;

const completion = {
  assignmentId: "build",
  phaseId: "tests",
  attempt: 1,
  owner: "manager",
  completedAt: "2026-12-16T11:55:00.000Z",
  duplicateReceipts: 0,
  delayedReceipts: 0,
} as const;

function view(turnover?: readonly AgentMachineTurnover[], reportedAt = "2026-12-16T12:00:00.000Z") {
  const status: AgentMachineStatus = {
    id: machine.id,
    status: "connected",
    matchedProjectCount: 2,
    projectCount: 2,
    ...(turnover && { activity: { reportedAt, agents: [], jobs: [], turnover } }),
  };
  return (
    <MachineActivityView
      machines={[machine]}
      placement={{
        mode: "balanced",
        machines: { peer: machine },
        singleMachineId: null,
        localPreference: 50,
        allowLocalFallback: true,
      }}
      check={{ phase: "done", statuses: new Map([[machine.id, status]]), checkedAt: Date.now() }}
    />
  );
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("keeps waits local to each Project as an idle peer loses and recovers evidence", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-16T12:00:00.000Z"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { setInterval, clearInterval });
  vi.stubGlobal("document", new EventTarget());

  // A cleared wait without a proven native start is reported as unknown.
  const alpha = { ...completion, projectId: "Alpha", state: "unknown" } as const;
  const beta = { ...completion, projectId: "Beta", state: "unknown" } as const;
  const capacity = {
    ...alpha,
    state: "waiting",
    observedAt: "2026-12-16T12:00:00.000Z",
    expiresAt: "2026-12-16T12:00:10.000Z",
    reason: "capacity",
  } as const;
  const dependency = {
    ...beta,
    state: "waiting",
    observedAt: "2026-12-16T12:00:00.000Z",
    expiresAt: "2026-12-16T12:00:10.000Z",
    reason: "dependency",
  } as const;
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(view([capacity, dependency]));
  });
  const rows = () => renderer.root.findAllByType("li").map(text);
  const report = () => text(renderer.root);
  try {
    expect(rows()).toEqual([
      expect.stringMatching(/Project Alpha.*Waiting · capacity/),
      expect.stringMatching(/Project Beta.*Waiting · dependency/),
    ]);
    expect(report()).toContain("No reason for inactivity reported.");

    act(() => renderer.update(view([dependency, alpha])));
    expect(rows()).toEqual([
      expect.stringMatching(/Project Beta.*Waiting · dependency/),
      expect.stringMatching(/Project Alpha.*Next start unknown$/),
    ]);
    expect(report()).not.toMatch(/capacity|No ready work|Next start after/i);
    expect(report()).toContain("No reason for inactivity reported.");

    for (const snapshot of [view(), view([capacity, dependency], "2026-12-16T11:57:00.000Z")]) {
      act(() => renderer.update(snapshot));
      expect(report()).toContain("Activity unknown");
      expect(report()).not.toMatch(/Idle|inactivity|capacity|dependency|No ready work/i);
      expect(rows()).toEqual([]);
    }

    act(() => renderer.update(view([alpha, beta])));
    expect(report()).toContain("Idle");
    expect(report()).toContain("No reason for inactivity reported.");
    expect(rows()).toEqual([
      expect.stringMatching(/Project Alpha.*Next start unknown$/),
      expect.stringMatching(/Project Beta.*Next start unknown$/),
    ]);
    expect(report()).not.toMatch(/Waiting|capacity|dependency|No ready work|Next start after/i);
  } finally {
    act(() => renderer.unmount());
  }
});
