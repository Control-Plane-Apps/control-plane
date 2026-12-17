import type { AgentMachineStatus, ScopedThreadRef } from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useParams,
} from "@tanstack/react-router";
import { act, createContext, useContext, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { resolveThreadRouteTarget } from "~/threadRoutes";
import { MachineActivityView } from "./MachineActivityView";

const machine = {
  id: "build",
  label: "Build",
  baseUrl: "https://build.test",
  enabled: true,
  preference: 50 as const,
};
const owners = ["Atlas", "Beacon"].map((projectName, index) => ({
  projectName,
  projectId: "home-" + index,
  peerProjectId: "native-" + index,
  threadId: "owner-" + index,
  title: ["Check release", "Review patch"][index]!,
  role: "worker" as const,
}));
const jobs = owners.map(({ projectId, peerProjectId, threadId }, index) => ({
  id: "job-" + index,
  title: ["Compile package", "Run regressions"][index]!,
  projectId,
  peerProjectId,
  ownerThreadId: threadId,
}));
const shells = owners.map((owner) => ({
  environmentId: machine.id,
  projectId: owner.peerProjectId,
  id: owner.threadId,
  title: owner.title,
  archivedAt: null,
}));
let connected = true;
vi.mock("~/state/environments", () => ({
  useEnvironment: () => ({ connection: { phase: connected ? "connected" : "disconnected" } }),
}));
vi.mock("~/state/entities", () => ({
  useThreadShell: (ref: ScopedThreadRef) =>
    shells.find(
      (shell) => shell.environmentId === ref.environmentId && shell.id === ref.threadId,
    ) ?? null,
}));

type Jobs = NonNullable<NonNullable<AgentMachineStatus["activity"]>["jobs"]>;
function activity(reportedAt = Date.now(), reportedJobs: Jobs = jobs) {
  const status: AgentMachineStatus = {
    id: machine.id,
    status: "connected",
    projectCount: 2,
    matchedProjectCount: 2,
    activity: {
      reportedAt: new Date(reportedAt).toISOString(),
      agents: owners.toReversed(),
      jobs: reportedJobs,
      resourcesSampledAt: reportedAt,
      availableBytes: 2 ** 32,
      reservedBytes: 2 ** 30,
      cpuCount: 12,
    },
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
function jobRow(index: number) {
  const matches = renderer.root
    .findAllByType("li")
    .filter((row) => text(row).includes(jobs[index]!.title));
  expect(matches).toHaveLength(1);
  return matches[0]!;
}
let renderer: ReactTestRenderer;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { setInterval, clearInterval, scrollTo: vi.fn() }),
  );
  vi.stubGlobal("history", {});
  vi.stubGlobal("self", window);
  vi.stubGlobal("addEventListener", vi.fn());
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("document", new EventTarget());
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  connected = true;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mount(initial = activity()) {
  const history = createMemoryHistory({ initialEntries: ["/settings"] });
  const root = createRootRoute();
  const Report = createContext<ReactNode>(null);
  const settings = createRoute({
    getParentRoute: () => root,
    path: "/settings",
    component: function Settings() {
      return useContext(Report);
    },
  });
  const thread = createRoute({
    getParentRoute: () => root,
    path: "/$environmentId/$threadId",
    component: function SelectedThread() {
      const target = resolveThreadRouteTarget(useParams({ strict: false }));
      if (target?.kind !== "server") return null;
      return (
        <output>
          {target.threadRef.environmentId}/{target.threadRef.threadId}
        </output>
      );
    },
  });
  const router = createRouter({ history, routeTree: root.addChildren([settings, thread]) });
  const view = (report: ReactNode) => (
    <Report.Provider value={report}>
      <RouterProvider router={router} />
    </Report.Provider>
  );
  await router.load();
  await act(() => {
    renderer = create(view(initial));
  });

  return async (report: ReactNode) => {
    await act(() => renderer.update(view(report)));
  };
}

it("pairs each job with its own Project and native owner even when agents arrive in reverse order", async () => {
  await mount();
  for (const [index, owner] of owners.entries()) {
    const row = text(jobRow(index));
    expect.soft(row).toContain(owner.projectName);
    expect.soft(row).toContain(owner.title);
    const other = owners[1 - index]!;
    expect(row).not.toContain(other.projectName);
    expect(row).not.toContain(other.title);
  }
});

it("keeps CPU and memory measurements on the machine alone", async () => {
  await mount();
  const host = renderer.root.findByType("article");
  expect(text(host)).toMatch(/4(\.0)? GiB/);
  expect(text(host)).toMatch(/1(\.0)? GiB/);
  expect(text(host)).toMatch(/12 .*CPU/);
  for (const row of host.findAllByType("li")) expect(text(row)).not.toMatch(/GiB|CPU|RAM|%/i);
});

it("does not borrow a name or link when the native Project is absent or conflicts with the owner", async () => {
  const first = jobs[0]!;
  await mount(
    activity(Date.now(), [
      {
        id: first.id,
        title: first.title,
        projectId: first.projectId,
        ownerThreadId: first.ownerThreadId,
      },
      { ...jobs[1]!, peerProjectId: first.peerProjectId },
    ]),
  );
  for (const index of [0, 1]) {
    const row = jobRow(index);
    expect(row.findAllByType("a")).toHaveLength(0);
    for (const owner of owners) expect(text(row)).not.toContain(owner.title);
  }
});

it("removes stale jobs and navigates from the second job to its native owner after reconnect", async () => {
  const start = Date.now();
  const refresh = await mount(activity(start));
  expect(jobRow(1).findAllByType("a").length).toBeGreaterThan(0);
  act(() => {
    vi.advanceTimersByTime(65_000);
  });
  await refresh(activity(start));
  const stale = text(renderer.root.findByType("article"));
  for (const job of jobs) expect(stale).not.toContain(job.title);
  for (const owner of owners) expect(stale).not.toContain(owner.title);
  connected = false;
  await refresh(activity());
  expect(jobRow(1).findAllByType("a")).toHaveLength(0);
  connected = true;
  await refresh(activity());
  const link = jobRow(1).findAllByType("a")[0]!;
  await act(async () => {
    link.props.onClick({
      button: 0,
      currentTarget: { getAttribute: () => null },
      preventDefault: vi.fn(),
    });
  });
  expect(renderer.root.findByType("output").children.join("")).toBe("build/owner-1");
});
