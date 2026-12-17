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
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { resolveThreadRouteTarget } from "~/threadRoutes";
import { MachineActivityView } from "./MachineActivityView";

const machines = ["east", "west"].map((id) => ({
  id,
  label: id,
  baseUrl: `https://${id}.example.test`,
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

const shells = machines.flatMap(({ id: environmentId }) =>
  ["shared", "replacement"].map((id) => ({
    environmentId,
    projectId: `peer-${environmentId}`,
    id,
    createdByThreadId: `manager-${environmentId}`,
    archivedAt: null,
    title: "Review changes",
  })),
);
const offline = new Set<string>();
vi.mock("~/state/environments", () => ({
  useEnvironment: (id: string) => ({
    connection: { phase: offline.has(id) ? "disconnected" : "connected" },
  }),
}));
vi.mock("~/state/entities", () => ({
  useThreadShell: (ref: ScopedThreadRef) =>
    shells.find(
      (shell) => shell.environmentId === ref.environmentId && shell.id === ref.threadId,
    ) ?? null,
}));

function activity(westThread: string, reportedAt: number) {
  const statuses = new Map<string, AgentMachineStatus>();
  for (const { id } of machines) {
    statuses.set(id, {
      id,
      status: "connected",
      projectCount: 1,
      matchedProjectCount: 1,
      activity: {
        reportedAt: new Date(reportedAt).toISOString(),
        agents: [
          {
            projectId: "home",
            projectName: "Example",
            peerProjectId: `peer-${id}`,
            threadId: id === "west" ? westThread : "shared",
            title: "Review changes",
            role: "worker",
          },
        ],
        jobs: [],
      },
    });
  }
  return (
    <MachineActivityView
      machines={machines}
      placement={placement}
      check={{ phase: "done", statuses, checkedAt: Date.now() }}
    />
  );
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
  offline.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mount() {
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
      const shell = shells.find(
        (row) =>
          row.environmentId === target.threadRef.environmentId &&
          row.id === target.threadRef.threadId,
      );
      return (
        <output>
          {shell?.environmentId}/{shell?.id}/{shell?.createdByThreadId}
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
    renderer = create(view(activity("shared", Date.now())));
  });

  function links(host: string) {
    const article = renderer.root
      .findAllByType("article")
      .find((row) => row.findByType("h4").children[0] === host);
    if (!article) throw new Error(`Missing machine ${host}`);
    return article.findAllByType("a");
  }
  return {
    links,
    async refresh(westThread: string, reportedAt = Date.now()) {
      await act(() => renderer.update(view(activity(westThread, reportedAt))));
    },
    async select(host: string) {
      const anchors = links(host);
      expect(anchors).toHaveLength(1);
      const anchor = anchors[0]!;
      expect(anchor.children).toEqual(["Review changes"]);
      await act(async () => {
        anchor.props.onClick({
          button: 0,
          currentTarget: { getAttribute: () => null },
          preventDefault: vi.fn(),
        });
      });
      return renderer.root.findByType("output").children.join("");
    },
  };
}

it.each(["east", "west"])(
  "opens the %s worker when both hosts report the same title and thread ID",
  async (host) => {
    const page = await mount();
    expect(await page.select(host)).toBe(`${host}/shared/manager-${host}`);
  },
);

it("drops expired links and selects the replacement worker only after reconnect", async () => {
  const original = Date.now();
  const page = await mount();
  expect(page.links("west")).toHaveLength(1);
  act(() => {
    vi.advanceTimersByTime(65_000);
  });
  expect(page.links("west")).toHaveLength(0);
  await page.refresh("shared", original);
  expect(page.links("west")).toHaveLength(0);
  offline.add("west");
  await page.refresh("replacement");
  expect(page.links("west")).toHaveLength(0);
  expect(page.links("east")).toHaveLength(1);
  offline.clear();
  await page.refresh("replacement");
  expect(await page.select("west")).toBe("west/replacement/manager-west");
});
