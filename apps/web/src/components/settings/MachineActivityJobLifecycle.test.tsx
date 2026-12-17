import type { AgentMachineStatus } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { MachineActivityView } from "./MachineActivityView";

vi.mock("~/state/environments", () => ({
  useEnvironment: () => ({ connection: { phase: "connected" } }),
}));
vi.mock("~/state/entities", () => ({
  useThreadShell: () => ({
    title: "Validate release",
    environmentId: "build",
    projectId: "native-project",
    id: "worker-1",
    archivedAt: null,
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    params,
    children,
  }: {
    params: { environmentId: string; threadId: string };
    children: ReactNode;
  }) => <a href={`/${params.environmentId}/${params.threadId}`}>{children}</a>,
}));

type Activity = NonNullable<AgentMachineStatus["activity"]>;
const machine = {
  id: "build",
  label: "Build host",
  baseUrl: "https://build.test",
  enabled: true,
  preference: 50 as const,
};
const other = { ...machine, id: "review", label: "Review host", baseUrl: "https://review.test" };
const worker = {
  projectId: "local-project",
  projectName: "Atlas",
  peerProjectId: "native-project",
  threadId: "worker-1",
  title: "Validate release",
  role: "worker",
} as const;
const job = {
  id: "job-1",
  ownerThreadId: worker.threadId,
  projectId: worker.projectId,
  peerProjectId: worker.peerProjectId,
  title: "Run checks",
};
const active = { agents: [worker], jobs: [job] };
const empty = { agents: [], jobs: [] };

function view(snapshot: Omit<Activity, "reportedAt">) {
  const reportedAt = new Date().toISOString();
  const machines = [machine, other];
  const statuses = new Map<string, AgentMachineStatus>();
  for (const { id } of machines) {
    statuses.set(id, {
      id,
      status: "connected",
      matchedProjectCount: 1,
      projectCount: 1,
      activity: { reportedAt, ...(id === machine.id ? snapshot : empty) },
    });
  }
  return (
    <MachineActivityView
      machines={machines}
      placement={{
        mode: "balanced",
        machines: { build: machine, review: other },
        singleMachineId: null,
        localPreference: 50,
        allowLocalFallback: true,
      }}
      check={{ phase: "done", statuses, checkedAt: Date.now() }}
    />
  );
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

let renderer: ReactTestRenderer;
afterEach(() => {
  act(() => renderer.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("tracks a worker and its supervised job independently as measurements expire and work finishes", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { setInterval, clearInterval });
  vi.stubGlobal("document", new EventTarget());
  act(() => {
    renderer = create(
      view({
        ...active,
        resourcesSampledAt: Date.now() - 55_000,
        availableBytes: 2 ** 30,
        reservedBytes: 2 ** 29,
        cpuCount: 8,
      }),
    );
  });
  const host = (label: string) =>
    renderer.root
      .findAllByType("article")
      .find((article) => text(article.findByType("h4")) === label)!;
  const build = () => host("Build host");
  const rows = () => build().findAllByType("li").map(text);
  const update = (snapshot: Omit<Activity, "reportedAt">) =>
    act(() => renderer.update(view(snapshot)));

  expect(text(host("Review host"))).toContain("Idle");
  expect(host("Review host").findAllByType("li")).toHaveLength(0);
  expect(text(build())).toContain("Build host0 managers · 1 worker");
  expect(build().findAllByType("h5").map(text)).toEqual([
    "Atlas 0 managers · 1 worker",
    "Supervised jobs (1)",
  ]);
  expect(rows()).toEqual([
    "workerValidate release",
    "Run checks Project Atlas · Owner Validate release",
  ]);
  expect(
    build()
      .findAllByType("a")
      .map((link) => [text(link), link.props.href]),
  ).toEqual([
    [worker.title, "/build/worker-1"],
    [job.title, "/build/worker-1"],
  ]);
  expect(text(build())).toContain("1.0 GiB available · 0.5 GiB reserved · 8 logical CPUs");

  act(() => {
    vi.advanceTimersByTime(10_000);
  });
  expect(text(build())).not.toMatch(/GiB|CPUs/);
  expect(rows()).toEqual([
    "workerValidate release",
    "Run checks Project Atlas · Owner Validate release",
  ]);

  update({ agents: [worker], jobs: [] });
  expect(text(build())).not.toMatch(/GiB|CPUs/);
  expect(text(build())).toContain("Supervised jobs (0)");
  expect(rows()).toEqual(["workerValidate release"]);
  expect(text(build())).not.toContain("Idle");

  update({ agents: [] });
  expect(rows()).toEqual([]);
  expect(text(build())).toContain("Supervised jobs unknown");
  expect(text(build())).not.toMatch(/Idle|Supervised jobs \(0\)|worker|Atlas/);

  update(empty);
  expect(rows()).toEqual([]);
  expect(text(build())).toContain("Idle");
  expect(text(build())).toContain("Supervised jobs (0)");
  expect(text(build())).not.toMatch(/Supervised jobs unknown|worker|Atlas|GiB|CPUs/);
});
