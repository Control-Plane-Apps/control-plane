import type { AgentMachineActivity, AgentMachineStatus, ScopedThreadRef } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { MachineActivityView } from "./MachineActivityView";

const machine = {
  id: "build",
  label: "Build host",
  baseUrl: "https://build.test",
  enabled: true,
  preference: 50 as const,
};
const atlas = {
  projectId: "atlas",
  projectName: "Atlas",
  peerProjectId: "native-a",
  threadId: "compile",
  title: "Compile",
  role: "worker",
} as const;
const review = { ...atlas, threadId: "review", title: "Review", role: "manager" } as const;
const beta = {
  ...atlas,
  projectId: "beta",
  projectName: "Beta",
  peerProjectId: "native-b",
  threadId: "verify",
  title: "Verify",
};
const agents = [atlas, review, beta];

vi.mock("~/state/environments", () => ({
  useEnvironment: () => ({ connection: { phase: "connected" } }),
}));
vi.mock("~/state/entities", () => ({
  useThreadShell: ({ threadId, environmentId }: ScopedThreadRef) => {
    const agent = agents.find((entry) => entry.threadId === threadId);
    return agent && environmentId === machine.id
      ? {
          environmentId,
          id: threadId,
          projectId: agent.peerProjectId,
          title: agent.title,
          archivedAt: null,
        }
      : null;
  },
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => children,
}));

function view(activity?: AgentMachineActivity) {
  const status: AgentMachineStatus = {
    id: machine.id,
    status: "connected",
    matchedProjectCount: 2,
    projectCount: 2,
    ...(activity && { activity }),
  };
  return (
    <MachineActivityView
      machines={[machine]}
      placement={{
        mode: "balanced",
        machines: { build: machine },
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

const reportedAt = "2026-12-16T12:00:00.000Z";
let renderer: ReactTestRenderer;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(reportedAt));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { setInterval, clearInterval });
  vi.stubGlobal("document", new EventTarget());
  act(() => {
    renderer = create(view());
  });
});
afterEach(() => {
  act(() => renderer.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const update = (activity?: AgentMachineActivity) => act(() => renderer.update(view(activity)));
const report = () => text(renderer.root.findByType("article"));
const rows = () => renderer.root.findAllByType("li").map(text);

it("separates zero active work from a capacity wait and measures only the reported next start", () => {
  const completion = {
    projectId: "atlas",
    owner: "review",
    assignmentId: "build",
    phaseId: "prepare",
    attempt: 1,
    completedAt: "2026-12-16T12:00:00.000Z",
    duplicateReceipts: 0,
    delayedReceipts: 0,
  };
  const idle = { reportedAt, agents: [], jobs: [] };
  const waiting = {
    ...idle,
    turnover: [
      {
        ...completion,
        state: "waiting",
        observedAt: "2026-12-16T12:00:00.000Z",
        expiresAt: "2026-12-16T12:00:10.000Z",
        reason: "capacity",
      },
    ],
  } as const;
  update(waiting);
  expect(report()).toContain("Build hostIdle");
  expect(report()).toContain("Supervised jobs (0)");
  expect(rows()).toEqual([
    expect.stringMatching(/Project atlas.*Owner review.*Waiting · capacity$/),
  ]);
  expect(report()).not.toMatch(/No ready work|Next start after/);

  // More headroom alone proves neither release nor a start.
  vi.setSystemTime(new Date("2026-12-16T12:00:30.000Z"));
  update({
    ...idle,
    reportedAt: new Date().toISOString(),
    resourcesSampledAt: Date.now(),
    reservedBytes: 0,
    availableBytes: 2 ** 33,
  });
  expect(report()).toContain("Turnover unknown");
  expect(report()).not.toMatch(/capacity|No ready work|Next start after/i);

  vi.setSystemTime(new Date("2026-12-16T12:00:45.000Z"));
  const started = {
    ...idle,
    reportedAt: new Date().toISOString(),
    agents: [atlas],
    turnover: [
      { ...completion, state: "started", startedAt: "2026-12-16T12:00:42.500Z", elapsedMs: 42500 },
    ],
  } as const;
  update(started);
  expect(report()).toContain("Build host0 managers · 1 worker");
  expect(rows()).toEqual([
    "workerCompile",
    expect.stringMatching(/Owner review.*Next start after 42\.5 s$/),
  ]);
  expect(report()).not.toMatch(/Idle|capacity|Waiting/i);

  vi.setSystemTime(new Date("2026-12-16T12:01:46.000Z"));
  for (const snapshot of [started, undefined]) {
    update(snapshot);
    expect(report()).toContain("Activity unknown");
    expect(report()).not.toMatch(/Idle|worker|capacity|Next start|Supervised jobs \(0\)/i);
    expect(rows()).toEqual([]);
  }
});

it("counts agents once and attributes every supervised job across native owners and Projects", () => {
  function job(owner: (typeof agents)[number], title: string) {
    return {
      id: title,
      title,
      ownerThreadId: owner.threadId,
      projectId: owner.projectId,
      peerProjectId: owner.peerProjectId,
    };
  }
  const lint = job(atlas, "Lint");
  const tests = job(beta, "Tests");
  const types = job(atlas, "Types");
  const snapshot = { reportedAt, agents, jobs: [lint, tests, types] };
  update(snapshot);
  expect(report()).toContain("Build host1 manager · 2 workers");
  expect(renderer.root.findAllByType("h5").map(text)).toEqual([
    "Atlas 1 manager · 1 worker",
    "Beta 0 managers · 1 worker",
    "Supervised jobs (3)",
  ]);
  expect(rows()).toEqual([
    "workerCompile",
    "managerReview",
    "workerVerify",
    "Lint Project Atlas · Owner Compile",
    "Tests Project Beta · Owner Verify",
    "Types Project Atlas · Owner Compile",
  ]);

  update({ ...snapshot, jobs: [types, tests] });
  expect(report()).toContain("Build host1 manager · 2 workers");
  expect(report()).toContain("Supervised jobs (2)");
  expect(rows().slice(3)).toEqual([
    "Types Project Atlas · Owner Compile",
    "Tests Project Beta · Owner Verify",
  ]);
  expect(report()).not.toContain("Lint");
});

it("expires the observed wait in place and keeps release delay distinct from adoption", () => {
  const completion = {
    projectId: "atlas",
    owner: "review",
    assignmentId: "build",
    phaseId: "prepare",
    attempt: 1,
    duplicateReceipts: 0,
    delayedReceipts: 0,
  };
  const idle = { reportedAt, agents: [], jobs: [] };
  const expiresAt = "2026-12-16T12:00:10.000Z";
  const waiting = {
    ...completion,
    state: "waiting",
    reason: "capacity",
    observedAt: reportedAt,
    expiresAt,
  } as const;
  update({ ...idle, turnover: [waiting] });
  expect(report()).toContain("Waiting · capacity");
  expect(report()).not.toContain("Completed");
  act(() => {
    vi.advanceTimersByTime(10_000);
  });
  expect(report()).toContain("Next start unknown");
  expect(report()).not.toContain("capacity");
  const released = {
    ...completion,
    state: "released",
    observedAt: reportedAt,
    expiresAt: "2026-12-16T12:00:30.000Z",
    releasedAt: expiresAt,
  } as const;
  for (const row of [
    { ...completion, state: "waiting", reason: "capacity" } as const,
    { ...waiting, observedAt: expiresAt, expiresAt: "2026-12-16T12:00:30.000Z" },
    { ...waiting, releasedAt: reportedAt },
    released,
    { ...released, releasedAt: reportedAt, duplicateReceipts: 1 },
  ]) {
    update({ ...idle, turnover: [row] });
    expect(report()).toContain("Next start unknown");
    expect(report()).not.toMatch(/capacity|Delay since release|Next start after/);
  }
  act(() => {
    vi.advanceTimersByTime(5_000);
  });
  update({ ...idle, reportedAt: new Date().toISOString(), turnover: [released] });
  expect(report()).toContain("Delay since release at last report · 5 s · Next start unknown");
  act(() => {
    vi.advanceTimersByTime(5_000);
  });
  expect(report()).toContain("Delay since release at last report · 5 s");
  update({
    ...idle,
    reportedAt: new Date().toISOString(),
    turnover: [
      {
        ...completion,
        completedAt: reportedAt,
        state: "started",
        startedAt: new Date().toISOString(),
        elapsedMs: 20000,
      },
    ],
  });
  expect(report()).toContain("Next start after 20 s");
  expect(report()).not.toMatch(/Waiting|Delay since release/);
});

it("keeps capacity waits separate from running jobs and ages scheduled checks with the report", () => {
  const nextCheckAt = "2026-12-16T12:00:10.000Z";
  const snapshot = {
    reportedAt,
    agents: [],
    jobs: [],
    capacityWaits: [
      {
        projectId: "atlas",
        assignmentId: "compile",
        phaseId: "bundle",
        measurement: "Available 512 MiB, needs 768 MiB",
        nextCheckAt,
      },
      {
        projectId: "beta",
        assignmentId: "compile",
        phaseId: "lint",
        measurement: "Windows sample is 90 s old",
      },
    ],
  };
  update(snapshot);
  expect(report()).toContain("Waiting for capacity (2)");
  expect(report()).toContain("Supervised jobs (0)");
  expect(report()).not.toContain("No reason for inactivity");
  expect(rows()).toEqual([
    expect.stringContaining(
      `Project atlas · compile · bundleAvailable 512 MiB, needs 768 MiBNext automatic check ${new Date(nextCheckAt).toLocaleString()}`,
    ),
    expect.stringContaining(
      "Project beta · compile · lintWindows sample is 90 s oldNext automatic check unknown",
    ),
  ]);
  act(() => vi.advanceTimersByTime(10_000));
  expect(report()).toContain("Check due · Awaiting updated report");
  expect(report()).not.toContain(new Date(nextCheckAt).toLocaleString());
  act(() => vi.advanceTimersByTime(55_000));
  expect(report()).toContain("Activity unknown");
  expect(rows()).toEqual([]);
  update({ ...snapshot, reportedAt: new Date().toISOString(), capacityWaits: [] });
  expect(report()).not.toContain("Waiting for capacity");
});

it("preserves each waiting phase when one assignment reorders and drains", () => {
  const project = { projectId: "atlas", assignmentId: "publish" };
  const linux = { ...project, phaseId: "linux", measurement: "Waiting for memory" };
  const mac = { ...project, phaseId: "mac", measurement: "Waiting for CPU" };
  const snapshot = { reportedAt, agents: [], jobs: [] };
  update({ ...snapshot, capacityWaits: [linux, mac] });
  const [first, second] = renderer.root.findAllByType("li");
  expect(rows()).toEqual([
    expect.stringContaining("Project atlas · publish · linuxWaiting for memory"),
    expect.stringContaining("Project atlas · publish · macWaiting for CPU"),
  ]);
  update({ ...snapshot, capacityWaits: [mac, linux] });
  expect(renderer.root.findAllByType("li")[0]).toBe(second);
  expect(renderer.root.findAllByType("li")[1]).toBe(first);
  update({ ...snapshot, capacityWaits: [linux] });
  expect(rows()).toEqual([expect.stringContaining("linuxWaiting for memory")]);
});
