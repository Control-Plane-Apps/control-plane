import { EnvironmentId, type AssistantNeedsYouResult } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { act } from "react";
import * as Cause from "effect/Cause";
import { RegistryContext } from "@effect/atom-react";
import { AtomRegistry } from "effect/unstable/reactivity";
import { create, type ReactTestRenderer, type ReactTestRendererJSON } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";

// Base UI's tooltip reads `window` on mount, which the node test environment lacks.
vi.mock("../ui/tooltip", () => ({
  Tooltip: (props: { children: React.ReactNode }) => <>{props.children}</>,
  TooltipTrigger: (props: { render: React.ReactElement; children: React.ReactNode }) => (
    <props.render.type {...(props.render.props as object)}>{props.children}</props.render.type>
  ),
  TooltipPopup: () => null,
}));

const source = vi.hoisted(() => ({
  projects: [] as EnvironmentProject[],
  reach: null as string[] | null,
  homePhase: "connected",
  homeQuestions: false,
  navigate: vi.fn(),
  peerPhase: "connected",
  sequences: new Map<string, number>(),
  refreshers: [] as Array<(registry: AtomRegistry.AtomRegistry) => void>,
  aggregate: { items: [], machines: [] } as AssistantNeedsYouResult,
  failure: null as Cause.Cause<never> | null,
}));
vi.mock("~/connection/catalog", async () => {
  const { Atom } = await import("effect/unstable/reactivity");
  return {
    environmentCatalog: {
      catalogValueAtom: Atom.make({
        isReady: true,
        entries: new Map(
          ["macbook", "mini"].map((id) => [id, { enabled: true, target: { label: id } }]),
        ),
      }),
    },
  };
});
vi.mock("~/state/presentation", async () => {
  const { Atom } = await import("effect/unstable/reactivity");
  const presentations = Atom.make(
    () =>
      new Map(
        ["macbook", "mini"].map((id) => [
          id,
          { connection: { phase: id === "macbook" ? source.peerPhase : source.homePhase } },
        ]),
      ),
  );
  source.refreshers.push((registry) => registry.refresh(presentations));
  return { environmentPresentations: { presentationsAtom: presentations } };
});
vi.mock("~/state/projects", () => ({ projectEnvironment: { automateStatus: {} } }));
vi.mock("~/state/shell", async () => {
  const { Atom } = await import("effect/unstable/reactivity");
  const Option = await import("effect/Option");
  const family = Atom.family((id: string) => {
    const shell = Atom.make(() => ({
      status: "live",
      snapshot: source.sequences.has(id)
        ? Option.some({ snapshotSequence: source.sequences.get(id)! })
        : Option.none(),
    }));
    source.refreshers.push((registry) => registry.refresh(shell));
    return shell;
  });
  return { environmentShell: { stateValueAtom: family } };
});
vi.mock("~/state/server", async () => {
  const { Atom, AsyncResult } = await import("effect/unstable/reactivity");
  const aggregate = Atom.make(() =>
    source.failure === null
      ? AsyncResult.success(source.aggregate)
      : AsyncResult.failure(source.failure),
  );
  source.refreshers.push((registry) => registry.refresh(aggregate));
  return { serverEnvironment: { assistantNeedsYou: () => aggregate, assistantNeedsYouReply: {} } };
});
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("~/state/environments", () => ({
  useEnvironment: (id: string) =>
    id === "server-only"
      ? null
      : { connection: { phase: id === "macbook" ? source.peerPhase : source.homePhase } },
}));
vi.mock("~/state/entities", () => ({
  useProjects: () => source.projects,
  useThreadShell: () => null,
  useThreadShells: () => [],
  useThreadShellsForProjectRefs: () => [],
}));
vi.mock("../tasks/useTaskActions", () => ({
  useTaskActions: () => ({ available: false, create: vi.fn() }),
}));
vi.mock("~/state/tasks", () => ({ useTasks: () => ({ environmentId: null, tasks: [] }) }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => source.navigate }));
vi.mock("../assistants/useAssistantActions", () => ({ useAssistantProjectMenu: () => vi.fn() }));
vi.mock("../ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../status/ProjectStatusPanel", () => ({ useMinuteNow: () => Date.now() }));
vi.mock("./AssistantTodayTasks", () => ({ AssistantTodayTasks: () => null }));
vi.mock("./useAssistant", () => ({
  useGlobalAssistantProject: () => ({}),
  useOpenAssistant: () => ({ open: vi.fn(), opening: false }),
  useSendToThread: () => vi.fn(),
  useSendStatusDecision: () => vi.fn(),
  useAssistantHomeEnvironment: () => ({
    environmentId: "mini",
    connection: { phase: source.homePhase },
    serverConfig: {
      environment: { capabilities: { assistantStatusQuestions: source.homeQuestions } },
      settings: { assistant: { projects: source.reach } },
    },
  }),
}));
import { useStatusReplyStore, applyStatusReplyTag } from "../status/statusReplyStore";
import { useAssistantNeedsYouState } from "./useAssistantNeedsYou";
import { SidebarAssistantRow } from "./SidebarAssistantRow";
import {
  SidebarAssistantsSection,
  useSidebarAssistants,
} from "../sidebar/SidebarAssistantsSection";
import { AssistantOverview } from "./AssistantOverview";

function renderedText(node: ReactTestRendererJSON | ReactTestRendererJSON[] | null): string {
  if (node === null) return "";
  if (Array.isArray(node)) return node.map(renderedText).join("");
  return (
    node.children
      ?.map((child) => (typeof child === "string" ? child : renderedText(child)))
      .join("") ?? ""
  );
}

it("shares the list and count across servers using the Assistant home's reach", async () => {
  const project = (id: string, environmentId: string) =>
    ({
      id,
      title: id,
      environmentId,
      assistant: {
        coordinatorThreadId: `${id}-coord`,
        statuses: [
          {
            id: "assistant-tasks",
            title: "Status",
            state: "needs-you",
            updatedAt: "2026-11-23T00:00:00Z",
            decision: {
              question: "Continue?",
              recommendation: "Yes",
              openedAt: "2026-11-23T00:00:00Z",
            },
          },
        ],
      },
    }) as unknown as EnvironmentProject;
  source.projects = [project("control-plane", "macbook"), project("other", "mini")];
  const remote = project("server-only", "server-only");
  source.aggregate = {
    items: [
      {
        environmentId: remote.environmentId,
        machineLabel: "Unconnected server",
        projectId: remote.id,
        projectTitle: remote.title,
        coordinatorThreadId: remote.assistant!.coordinatorThreadId,
        status: {
          ...remote.assistant!.statuses![0]!,
          decision: remote.assistant!.statuses![0]!.decision!,
        },
        stale: false,
      },
    ],
    boards: [
      {
        environmentId: remote.environmentId,
        machineLabel: "Unconnected server",
        projectId: remote.id,
        projectTitle: remote.title,
        coordinatorThreadId: remote.assistant!.coordinatorThreadId,
        statuses: remote.assistant!.statuses!,
        stale: false,
      },
    ],
    machines: [
      {
        environmentId: remote.environmentId,
        label: "Server only",
        state: "online",
        statusQuestions: true,
      },
      {
        environmentId: EnvironmentId.make("macbook"),
        label: "Direct MacBook",
        state: "offline",
        detail: "Home cannot reach it",
      },
    ],
  } satisfies AssistantNeedsYouResult;
  source.reach = ["control-plane", "server-only"];
  function Harness() {
    const state = useAssistantNeedsYouState();
    const rows = state.items;
    const { models } = useSidebarAssistants({
      entries: source.projects.slice(0, 1).map((project) => ({
        project,
        projectKey: project.id,
        coordinator: null,
        agents: [
          {
            id: "working-agent",
            environmentId: project.environmentId,
            session: { status: "running" },
          } as unknown as EnvironmentThreadShell,
        ],
      })),
      environments: [],
      serverConfigs: new Map(),
      nowMinute: "",
      snoozeWakeTick: 0,
    });
    return (
      <>
        <SidebarAssistantRow isActive />
        <SidebarAssistantsSection
          models={models}
          snapshotByKey={new Map()}
          expandedKeys={new Set()}
          primaryEnvironmentId={EnvironmentId.make("macbook")}
          routeThreadKey={null}
          routeDraft={null}
          onNewThread={vi.fn()}
          onOpenCoordinator={vi.fn()}
          onRenameProject={vi.fn()}
          renderJumpHint={() => null}
          renderDrafts={() => null}
          renderThreadRow={() => null}
          sortable={false}
          consumeDragSuppression={() => false}
          onMove={vi.fn()}
        />
        <AssistantOverview
          assistant={
            {
              environmentId: "mini",
              assistant: { coordinatorThreadId: "assistant-coord", statuses: [] },
            } as unknown as EnvironmentProject
          }
          needsYou={rows}
          needsYouStatus={state}
        />
      </>
    );
  }
  const registry = AtomRegistry.make();
  const view = () => (
    <RegistryContext.Provider value={registry}>
      <Harness />
    </RegistryContext.Provider>
  );
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(view());
  });
  const update = () =>
    act(async () => {
      for (const refresh of source.refreshers) refresh(registry);
      renderer.update(view());
    });
  const assertConsumersAgree = (count: number) => {
    const badgeNodes = renderer.root.findAllByProps({ "data-testid": "assistant-decision-count" });
    expect(badgeNodes).toHaveLength(count === 0 ? 0 : 1);
    if (count > 0) expect(badgeNodes[0]!.children).toEqual([String(count)]);
    expect(renderer.root.findAllByProps({ "data-testid": "assistant-needs-you-row" })).toHaveLength(
      count,
    );
  };
  const projectRow = renderer.root.findByProps({ "data-testid": "sidebar-assistant" });
  expect(
    projectRow.findAll((node) => /workstreams? needs? you/.test(node.props["aria-label"] ?? "")),
  ).toHaveLength(0);
  // Project rows no longer carry decisions; the Assistant badge holds the total.
  expect(
    projectRow.findByProps({ className: "workbench-sidebar-project-title min-w-0 flex-1 truncate" })
      .props["data-state"],
  ).toBe("working");
  expect(projectRow.findAllByProps({ "aria-label": "New thread in control-plane" })).toHaveLength(
    1,
  );
  expect(projectRow.findAllByProps({ role: "img", "aria-label": "Working" })).toHaveLength(1);
  const overview = renderer.root.findByProps({ "data-testid": "assistant-overview" });
  expect(overview.findAllByProps({ "aria-label": "Projects" })).toHaveLength(0);
  expect(overview.findAllByType("details")).toHaveLength(0);
  assertConsumersAgree(2);
  expect(renderedText(renderer.toJSON())).toContain("control-plane");
  expect(renderedText(renderer.toJSON())).not.toContain("other");
  expect(renderedText(renderer.toJSON())).toContain("Unconnected server");
  expect(renderedText(renderer.toJSON())).not.toContain("Could not check Direct MacBook");
  expect(renderedText(renderer.toJSON())).not.toContain("Home cannot reach it");
  const icons = () =>
    overview
      .findAllByType("button")
      .filter((button) => button.props["aria-label"] === "Reply to Status");
  expect(icons()).toHaveLength(1);
  await act(async () => icons()[0]!.props.onClick());
  expect(source.navigate).toHaveBeenCalledWith(
    expect.objectContaining({
      params: { environmentId: "macbook", threadId: "control-plane-coord" },
    }),
  );
  const tags = () => Object.values(useStatusReplyStore.getState().tagsByThreadKey);
  expect(tags().some((tag) => tag.asking && !tag.relay && tag.openedAt === undefined)).toBe(true);
  assertConsumersAgree(2);
  source.homeQuestions = true;
  await update();
  expect(icons()).toHaveLength(2);
  for (const icon of icons()) await act(async () => icon.props.onClick());
  const remoteQuestion = tags().find((tag) => tag.relay)!;
  expect(remoteQuestion.relay).toMatchObject({
    projectId: remote.id,
    coordinatorThreadId: remote.assistant!.coordinatorThreadId,
    questionId: expect.any(String),
  });
  expect(applyStatusReplyTag("Why?", remoteQuestion)).toBe(
    "Re: Status [status:assistant-tasks]\n\nWhy?",
  );
  const other = overview
    .findAllByType("button")
    .filter((button) => button.children.includes("Other"));
  expect(other.every((button) => !button.props.disabled)).toBe(true);
  for (const button of other) await act(async () => button.props.onClick());
  const remoteAnswer = tags().find((tag) => tag.relay)!;
  expect(remoteAnswer.relay?.openedAt).toBe(remoteQuestion.observedOpenedAt);
  expect(remoteAnswer.relay?.questionId).toBeUndefined();
  assertConsumersAgree(2);
  source.aggregate = {
    ...source.aggregate,
    machines: source.aggregate.machines.map((machine) => ({ ...machine, statusQuestions: false })),
  };
  await update();
  expect(icons()).toHaveLength(1);
  source.homeQuestions = false;
  source.reach = null;
  await update();
  assertConsumersAgree(3);
  source.homePhase = "reconnecting";
  await update();
  assertConsumersAgree(2);
  expect(renderedText(renderer.toJSON())).toContain(
    "Could not refresh questions from the Assistant",
  );
  expect(renderedText(renderer.toJSON())).toContain("Last known question, machine unavailable");
  expect(renderer.root.findAllByType("button").some((button) => button.props.disabled)).toBe(true);
  source.homePhase = "connected";
  source.reach = [];
  await update();
  assertConsumersAgree(0);
  await act(async () => renderer.unmount());
  registry.dispose();
});

it("keeps badge and Overview on the freshest MacBook snapshot through stale peer data and recovery", async () => {
  source.homePhase = "connected";
  source.peerPhase = "connected";
  source.reach = null;
  source.sequences = new Map([
    ["macbook", 30],
    ["mini", 1],
  ]);
  const cp = {
    id: "control-plane",
    title: "Control Plane",
    environmentId: "macbook",
    workspaceRoot: "/tmp/control-plane",
    assistant: { coordinatorThreadId: "cp-coordinator", statuses: [] },
  } as unknown as EnvironmentProject;
  const hometrace = {
    id: "hometrace",
    title: "Hometrace",
    environmentId: "macbook",
    workspaceRoot: "/tmp/hometrace",
    assistant: {
      coordinatorThreadId: "hometrace-coordinator",
      statuses: [
        {
          id: "inspection-follow-up",
          title: "Inspection follow-up",
          state: "needs-you",
          summary: "Awaiting review",
          updatedAt: "2026-11-23T21:21:00.000Z",
          decision: {
            question: "Review the inspection?",
            recommendation: "Review",
            openedAt: "2026-11-23T21:21:00.000Z",
          },
        },
      ],
    },
  } as unknown as EnvironmentProject;
  const oldQuestion = {
    id: "assistant-tasks",
    title: "Cleared Assistant tasks",
    state: "needs-you" as const,
    summary: "Old cache",
    updatedAt: "2026-11-23T20:00:00.000Z",
    decision: {
      question: "Old cleared question?",
      recommendation: "Continue",
      openedAt: "2026-11-23T20:00:00.000Z",
    },
  };
  const cached = {
    environmentId: cp.environmentId,
    projectId: cp.id,
    projectTitle: cp.title,
    machineLabel: "MacBook",
    coordinatorThreadId: cp.assistant!.coordinatorThreadId,
    status: oldQuestion,
    stale: true,
  };
  source.projects = [cp, hometrace];
  source.aggregate = {
    items: [cached],
    machines: [
      {
        environmentId: cp.environmentId,
        label: "MacBook",
        state: "offline",
        detail: "did not answer in time",
        snapshotSequence: 10,
      },
    ],
  };
  function Harness() {
    const state = useAssistantNeedsYouState();
    return (
      <>
        <SidebarAssistantRow isActive />
        <AssistantOverview
          assistant={{ assistant: { statuses: [] } } as unknown as EnvironmentProject}
          needsYou={state.items}
          needsYouStatus={state}
        />
      </>
    );
  }
  const registry = AtomRegistry.make();
  const view = () => (
    <RegistryContext.Provider value={registry}>
      <Harness />
    </RegistryContext.Provider>
  );
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(view());
  });
  const update = () =>
    act(async () => {
      for (const refresh of source.refreshers) refresh(registry);
      renderer.update(view());
    });
  const assertCountAndRow = (projectTitle: string | null) => {
    const rows = renderer.root.findAllByProps({ "data-testid": "assistant-needs-you-row" });
    const badges = renderer.root.findAllByProps({ "data-testid": "assistant-decision-count" });
    expect(rows).toHaveLength(projectTitle === null ? 0 : 1);
    expect(badges).toHaveLength(rows.length);
    if (rows.length) expect(badges[0]!.children).toEqual(["1"]);
    if (projectTitle !== null) expect(renderedText(renderer.toJSON())).toContain(projectTitle);
  };
  assertCountAndRow("Hometrace");
  expect(renderedText(renderer.toJSON())).not.toContain("Old cleared question");
  expect(renderedText(renderer.toJSON())).not.toContain("Could not check MacBook");
  expect(renderer.root.findAllByProps({ "data-testid": "assistant-needs-you-stale" })).toHaveLength(
    0,
  );

  const disclosure = () =>
    renderer.root
      .findByProps({ "data-testid": "assistant-needs-you-row" })
      .findAllByType("button")
      .find((button) => button.props["aria-expanded"] !== undefined)!;
  await act(async () => disclosure().props.onClick());
  const detailsId = disclosure().props["aria-controls"];
  const initial = hometrace.assistant!.statuses![0]!;
  source.projects = [
    cp,
    {
      ...hometrace,
      assistant: {
        ...hometrace.assistant!,
        statuses: [
          {
            ...initial,
            detail: "Review the revised follow-up.",
            decision: { ...initial.decision!, openedAt: "2026-11-23T21:25:00.000Z" },
          },
        ],
      },
    },
  ];
  await update();
  expect(disclosure().props["aria-controls"]).toBe(detailsId);
  expect(renderedText(renderer.toJSON())).toContain("Review the revised follow-up.");

  // The browser disconnects, but its versioned snapshot is still newer than the mini's cache.
  source.peerPhase = "offline";
  await update();
  assertCountAndRow("Hometrace");
  expect(disclosure().props["aria-controls"]).toBe(detailsId);
  expect(renderedText(renderer.toJSON())).not.toContain("Old cleared question");
  expect(renderedText(renderer.toJSON())).toContain("Last known question, machine unavailable");
  expect(renderedText(renderer.toJSON())).toContain("Could not check MacBook");
  expect(renderer.root.findAllByProps({ "data-testid": "assistant-needs-you-stale" })).toHaveLength(
    1,
  );
  const staleButtons = renderer.root
    .findAllByProps({ "data-testid": "assistant-needs-you-row" })[0]!
    .findAllByType("button")
    .filter((button) => button.props["aria-expanded"] === undefined);
  expect(staleButtons).toHaveLength(2);
  expect(staleButtons.every((button) => button.props.disabled)).toBe(true);

  // An empty but newer complete client snapshot is a tombstone for every old question on that machine.
  source.projects = [cp, { ...hometrace, assistant: { ...hometrace.assistant!, statuses: [] } }];
  source.sequences.set("macbook", 31);
  await update();
  assertCountAndRow(null);
  expect(renderedText(renderer.toJSON())).toContain("Some Projects could not be checked");
  expect(renderer.root.findAllByProps({ "data-testid": "assistant-needs-you-stale" })).toHaveLength(
    1,
  );

  // A recovered peer replaces its cached empty/old boards with its current source snapshot.
  const currentStatus = hometrace.assistant!.statuses![0]!;
  source.aggregate = {
    items: [
      {
        environmentId: hometrace.environmentId,
        projectId: hometrace.id,
        projectTitle: hometrace.title,
        machineLabel: "MacBook",
        coordinatorThreadId: hometrace.assistant!.coordinatorThreadId,
        status: { ...currentStatus, decision: currentStatus.decision! },
        stale: false,
      },
    ],
    machines: [
      { environmentId: cp.environmentId, label: "MacBook", state: "online", snapshotSequence: 32 },
    ],
  };
  await update();
  assertCountAndRow("Hometrace");
  expect(renderedText(renderer.toJSON())).not.toContain("Last known question");
  expect(renderedText(renderer.toJSON())).not.toContain("Some Projects could not be checked");
  expect(renderer.root.findAllByProps({ "data-testid": "assistant-needs-you-stale" })).toHaveLength(
    0,
  );
  await act(async () => renderer.unmount());
  registry.dispose();
});

it("falls back to connected Projects without an outage warning only when the aggregate RPC is absent", async () => {
  source.homePhase = "connected";
  source.peerPhase = "connected";
  source.reach = null;
  source.sequences = new Map();
  source.aggregate = { items: [], machines: [] };
  source.projects = [
    {
      id: "hometrace",
      title: "Hometrace",
      environmentId: "macbook",
      assistant: {
        coordinatorThreadId: "hometrace-coordinator",
        statuses: [
          {
            id: "review",
            title: "Review",
            state: "needs-you",
            updatedAt: "2026-11-23T21:21:00.000Z",
            decision: {
              question: "Review the inspection?",
              recommendation: "Review",
              openedAt: "2026-11-23T21:21:00.000Z",
            },
          },
        ],
      },
    } as unknown as EnvironmentProject,
  ];
  source.failure = Cause.die("Unknown request tag: server.assistantNeedsYou");
  function Harness() {
    const state = useAssistantNeedsYouState();
    return (
      <>
        <SidebarAssistantRow isActive />
        <AssistantOverview
          assistant={{ assistant: { statuses: [] } } as unknown as EnvironmentProject}
          needsYou={state.items}
          needsYouStatus={state}
        />
      </>
    );
  }
  const registry = AtomRegistry.make();
  const view = () => (
    <RegistryContext.Provider value={registry}>
      <Harness />
    </RegistryContext.Provider>
  );
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(view());
  });
  const assertWarning = (count: number) =>
    expect(
      renderer.root.findAllByProps({ "data-testid": "assistant-needs-you-stale" }),
    ).toHaveLength(count);
  const update = () =>
    act(async () => {
      for (const refresh of source.refreshers) refresh(registry);
      renderer.update(view());
    });
  assertWarning(0);
  expect(renderedText(renderer.toJSON())).not.toContain("Could not refresh questions");
  expect(renderer.root.findAllByProps({ "data-testid": "assistant-needs-you-row" })).toHaveLength(
    1,
  );
  expect(renderer.root.findByProps({ "data-testid": "assistant-decision-count" }).children).toEqual(
    ["1"],
  );

  // A real failure, or an unknown tag for a different method, is still an outage.
  source.failure = Cause.die(new Error("Connection lost"));
  await update();
  assertWarning(1);
  expect(renderedText(renderer.toJSON())).toContain("Could not refresh questions");
  source.failure = Cause.die("Unknown request tag: server.anotherMethod");
  await update();
  assertWarning(1);

  source.failure = Cause.die(new Error("Unknown request tag: server.assistantNeedsYou"));
  await update();
  assertWarning(0);
  source.peerPhase = "connecting";
  await update();
  // Unsupported aggregation does not make a disconnected client snapshot fresh.
  assertWarning(1);
  expect(renderedText(renderer.toJSON())).toContain("Last known question");
  await act(async () => renderer.unmount());
  registry.dispose();
  source.failure = null;
});

it("collects all three actionable rows from a Project board, including legacy actions without decisions", async () => {
  source.homePhase = "connected";
  source.peerPhase = "connected";
  source.reach = null;
  source.failure = null;
  source.aggregate = { items: [], machines: [], boards: [] };
  const base = {
    title: "Follow up",
    summary: "Call the reviewer",
    updatedAt: "2026-12-01T12:00:00.000Z",
    state: "needs-you",
  };
  source.projects = [
    {
      id: "demo",
      title: "Demo",
      environmentId: "macbook",
      assistant: {
        coordinatorThreadId: "coord",
        statuses: [
          { ...base, id: "first" },
          { ...base, id: "second", kind: "your-move", action: "Review the photos" },
          {
            ...base,
            id: "third",
            decision: { openedAt: base.updatedAt, question: "Ship?", recommendation: "Ship" },
          },
          { ...base, id: "waiting", state: "queued", kind: "waiting", waitingOn: "Inspector" },
        ],
      },
    },
  ] as unknown as EnvironmentProject[];
  function Harness() {
    const state = useAssistantNeedsYouState();
    return (
      <>
        <SidebarAssistantRow isActive />
        <output>
          {state.items.length} decide · {state.moves.length} actions
        </output>
      </>
    );
  }
  const registry = AtomRegistry.make();
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <RegistryContext.Provider value={registry}>
        <Harness />
      </RegistryContext.Provider>,
    );
  });
  expect(renderedText(renderer.toJSON())).toContain("1 decide · 2 actions");
  expect(renderer.root.findByProps({ "data-testid": "assistant-decision-count" }).children).toEqual(
    ["1"],
  );
  await act(async () => renderer.unmount());
  registry.dispose();
});
