import {
  EnvironmentId,
  ProjectId,
  type AssistantStatusBoard as StatusBoard,
} from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { AssistantNeedsYouState } from "./useAssistantNeedsYou";

const source = vi.hoisted(() => ({ todayCount: 0 }));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("~/composerHandleContext", () => ({ useComposerHandleContext: () => null }));
vi.mock("~/icons", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/icons")>()),
  MemoryIcon: () => null,
}));
vi.mock("../ProjectMark", () => ({ ProjectMark: () => null }));
vi.mock("../ui/scroll-area", () => ({
  ScrollArea: (props: { children: React.ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../status/ProjectStatusPanel", () => ({ useMinuteNow: () => Date.now() }));
vi.mock("../status/DecisionDeck", () => ({ DecisionDeck: () => null }));
vi.mock("../status/YourMoveActions", () => ({ YourMoveActions: () => null }));
vi.mock("../status/useAllProjectDecisions", () => ({
  decisionEntryKey: (entry: { id: string }) => entry.id,
  useDecisionEntryActions: () => ({ answer: vi.fn(), other: vi.fn() }),
}));
vi.mock("../status/SummaryPages", () => ({
  PageBody: (props: { children: React.ReactNode }) => <div>{props.children}</div>,
  PageHeading: () => null,
  SummaryInlineBack: () => null,
  summaryPillClassName: "",
  useSummaryPages: () => ({
    page: null,
    open: vi.fn(),
    back: vi.fn(),
    inlineBack: false,
    backLabel: null,
  }),
}));
vi.mock("./AssistantTodayTasks", () => ({
  useAssistantTodayTaskCount: () => source.todayCount,
  AssistantTodayTasks: () => <p>Today</p>,
}));
vi.mock("./useAssistant", () => ({
  useAssistantHomeEnvironment: () => ({ label: "Mac mini" }),
}));

const { AssistantStatusBoard, unreachableMachineLabels } = await import("./AssistantStatusBoard");

const env = EnvironmentId.make("mini");

function board(overrides: Partial<StatusBoard> = {}): StatusBoard {
  return {
    environmentId: env,
    projectId: "p1",
    projectTitle: "Hometrace",
    coordinatorThreadId: "t1",
    machineLabel: "Mac mini",
    statuses: [],
    ...overrides,
  } as unknown as StatusBoard;
}

function state(overrides: Partial<AssistantNeedsYouState> = {}): AssistantNeedsYouState {
  return {
    boards: [],
    moves: [],
    items: [],
    loading: false,
    failed: false,
    machines: [],
    refresh: () => {},
    liveEnvironmentIds: new Set([env]),
    ...overrides,
  };
}

let renderer: ReactTestRenderer | null = null;
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
  source.todayCount = 0;
});

function render(props: {
  state: AssistantNeedsYouState;
  memories?: number;
  tasks?: boolean;
}): string {
  act(() => {
    renderer = create(
      <AssistantStatusBoard
        projects={[]}
        state={props.state}
        threadKey={null}
        tasks={props.tasks ? { onOpen: () => {} } : null}
        memoryInbox={{ count: props.memories ?? 0, onOpen: () => {} }}
      />,
    );
  });
  return textOf(renderer!.toJSON());
}

function textOf(node: unknown): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  const children = (node as { children?: unknown[] }).children ?? [];
  return children.map(textOf).join(" ");
}

describe("AssistantStatusBoard empty states", () => {
  it("shows no sections and no helper text when nothing is there", () => {
    const text = render({ state: state(), tasks: true });
    expect(text.trim()).toBe("");
    expect(text).not.toContain("No Projects with a coordinator");
    expect(text).not.toContain("Your move");
    expect(text).not.toContain("Projects");
  });

  it("keeps only Projects when nothing needs you", () => {
    const text = render({ state: state({ boards: [board()] }), tasks: true });
    expect(text).toContain("Projects");
    expect(text).toContain("Hometrace");
    expect(text).not.toContain("Your move");
    expect(text).not.toContain("Today");
    expect(text).not.toContain("No Projects with a coordinator");
  });

  it("shows one line for an unreachable machine instead of an empty list", () => {
    const text = render({
      state: state({
        liveEnvironmentIds: new Set(),
        machines: [
          {
            environmentId: EnvironmentId.make("office-1"),
            label: "Office-1",
            state: "offline",
          } as unknown as AssistantNeedsYouState["machines"][number],
        ],
      }),
    });
    expect(text).toContain("Can’t reach Office-1 right now.");
    expect(text).not.toContain("No Projects with a coordinator");
  });

  it("names the machine of a last known Project, like the phone, but never a live one", () => {
    const office = EnvironmentId.make("office-2");
    const input = state({
      boards: [
        board({
          environmentId: office,
          projectId: ProjectId.make("p2"),
          machineLabel: "Office-2",
          stale: true,
        }),
        board({ projectId: ProjectId.make("p3"), machineLabel: "Mac mini", stale: true }),
      ],
    });
    expect(unreachableMachineLabels(input, "Mac mini")).toEqual(["Office-2"]);
    const text = render({ state: input });
    expect(text).toContain("Can’t reach Office-2 right now.");
    expect(text).toContain("last known");
  });

  it("lists memories last in Your move", () => {
    const text = render({ state: state({ boards: [board()] }), memories: 2 });
    expect(text).toContain("Your move");
    expect(text).toContain("Review 2 memories");
    expect(text.indexOf("Your move")).toBeLessThan(text.indexOf("Projects"));
  });
});
