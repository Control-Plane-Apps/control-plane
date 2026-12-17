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
const original = { threadId: "first", peerProjectId: "native-a" };
const replacement = { threadId: "second", peerProjectId: "native-b" };
let connected = true;
let firstProject = original.peerProjectId;

vi.mock("~/state/environments", () => ({
  useEnvironment: () => ({ connection: { phase: connected ? "connected" : "disconnected" } }),
}));
vi.mock("~/state/entities", () => ({
  useThreadShell: ({ environmentId, threadId }: ScopedThreadRef) => {
    if (environmentId !== machine.id) return null;
    if (threadId !== original.threadId && threadId !== replacement.threadId) return null;
    return {
      environmentId,
      id: threadId,
      projectId: threadId === original.threadId ? firstProject : replacement.peerProjectId,
      title: "Review changes",
      archivedAt: null,
    };
  },
}));

function activity({ threadId, peerProjectId }: typeof original, reportedAt: number) {
  const status: AgentMachineStatus = {
    id: machine.id,
    status: "connected",
    projectCount: 1,
    matchedProjectCount: 1,
    activity: {
      reportedAt: new Date(reportedAt).toISOString(),
      agents: [
        {
          projectName: "Atlas",
          projectId: "home",
          peerProjectId,
          threadId,
          title: "Review changes",
          role: "worker",
        },
      ],
      jobs: [
        {
          id: "compile",
          title: "Compile package",
          projectId: "home",
          peerProjectId,
          ownerThreadId: threadId,
        },
      ],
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
function jobRow() {
  const rows = renderer.root
    .findAllByType("li")
    .filter((row) => text(row).includes("Compile package"));
  expect(rows).toHaveLength(1);
  return rows[0]!;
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
  firstProject = original.peerProjectId;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mount(initial: ReactNode) {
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

it("rejects a delayed report for a remapped native project and opens the verified same-title owner", async () => {
  const start = Date.now();
  const refresh = await mount(activity(original, start));
  expect(jobRow().findByType("a").props.href).toBe("/build/first");

  connected = false;
  await refresh(activity(original, start));
  expect(renderer.root.findAllByType("a")).toHaveLength(0);

  // Both shells still exist, but the old ID now resolves outside the reported project.
  firstProject = "unrelated";
  connected = true;
  vi.advanceTimersByTime(2_000);
  await refresh(activity(replacement, Date.now()));
  expect(jobRow().findByType("a").props.href).toBe("/build/second");

  // Replay within the freshness window so only the identity check can reject it.
  await refresh(activity(original, start));
  expect(text(jobRow())).toContain("Owner unknown");
  expect(renderer.root.findAllByType("a")).toHaveLength(0);

  await refresh(activity(replacement, Date.now()));
  expect(text(jobRow())).toContain("Owner Review changes");
  const link = jobRow().findByType("a");
  await act(async () => {
    link.props.onClick({
      button: 0,
      currentTarget: { getAttribute: () => null },
      preventDefault: vi.fn(),
    });
  });
  expect(renderer.root.findByType("output").children.join("")).toBe("build/second");
});
