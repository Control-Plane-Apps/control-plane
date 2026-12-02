import { act, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ mobile: false, navigate: vi.fn() }));
vi.mock("../../hooks/useMediaQuery", () => ({ useIsMobile: () => state.mobile }));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => state.navigate,
  Link: (props: { className: string; children: ReactNode }) => (
    <a className={props.className}>{props.children}</a>
  ),
}));
const cardFixture = vi.hoisted(() => ({
  task: {
    id: "weekly-review",
    status: "todo",
    title: "Review the weekly release checklist with each project coordinator",
    recurrence: { frequency: "weekly", interval: 1 },
    home: { kind: "date", date: "2026-11-15" },
  },
  setCompleted: vi.fn(),
}));
vi.mock("../../state/tasks", () => ({
  useTaskToday: () => "2026-11-16",
  useTasks: () => ({ environmentId: "env", tasks: [cardFixture.task] }),
}));
vi.mock("./useTaskActions", () => ({
  useTaskActions: () => ({ setCompleted: cardFixture.setCompleted }),
}));
vi.mock("@dnd-kit/sortable", () => ({
  useSortable: () => ({ setNodeRef: vi.fn(), setActivatorNodeRef: vi.fn() }),
}));
vi.mock("./taskDrag", () => ({ usePrefersReducedMotion: () => true, TASK_DRAG_TRANSITION: null }));
vi.mock("./TaskMenus", () => ({
  TaskMoveMenu: () => null,
  TaskReminderMenu: () => null,
  TaskRepeatMenu: () => null,
}));
vi.mock("../ui/menu", () => ({
  Menu: (props: { children: ReactNode }) => props.children,
  MenuItem: () => null,
  MenuPopup: (props: { children: ReactNode }) => props.children,
  MenuSeparator: () => null,
  MenuTrigger: () => null,
}));
vi.mock("../ui/tooltip", () => ({
  Tooltip: (props: { children: ReactNode }) => props.children,
  TooltipTrigger: (props: { render: ReactElement }) => props.render,
  TooltipPopup: () => null,
}));
const { TaskRow, CHECK_OFF_DELAY_MS } = await import("./TaskRow");
const { AssistantTodayTasks } = await import("../assistant/AssistantTodayTasks");
const { AssistantMark } = await import("../assistant/AssistantMark");
const { Link } = await import("@tanstack/react-router");
const { TaskMoveMenu, TaskRepeatMenu } = await import("./TaskMenus");
const { TooltipPopup, TooltipTrigger } = await import("../ui/tooltip");
const { MenuItem, MenuTrigger } = await import("../ui/menu");
type Props = ComponentProps<typeof TaskRow>;
const listeners = new Map<string, (event: unknown) => void>();
class Target {
  constructor(
    readonly inside = false,
    readonly portal = false,
  ) {}
  closest() {
    return this.portal ? this : null;
  }
}
let renderer: ReactTestRenderer | undefined;
const ASSISTANT_PROJECT = {
  id: "assistant-home",
  environmentId: "env",
  title: "Assistant",
  assistant: { coordinatorThreadId: "assistant-today", scope: "global" },
};
async function mount(
  expanded = false,
  extra: { projects?: unknown[]; task?: object; state?: object; selected?: boolean } = {},
) {
  vi.stubGlobal("Element", Target);
  vi.stubGlobal("document", {
    addEventListener: (key: string, listener: (event: unknown) => void) =>
      listeners.set(key, listener),
    removeEventListener: (key: string) => listeners.delete(key),
  });
  const onSelectClick = vi.fn();
  const onToggleExpanded = vi.fn();
  const patch = vi.fn();
  const handOff = vi.fn().mockResolvedValue(true);
  const onHandToAssistant = vi.fn();
  const props = {
    task: {
      id: "synthetic",
      title: "Synthetic task",
      status: "todo",
      home: { kind: "backlog", horizon: null },
      ...extra.task,
    },
    state: extra.state ?? { kind: "none" },
    expanded,
    selected: extra.selected,
    onSelectClick,
    onToggleExpanded,
    context: {
      environmentId: "env",
      today: "2026-11-16",
      projects: extra.projects ?? [],
      actions: { patch, handOff },
      onHandToAssistant,
    },
  } as unknown as Props;
  await act(async () => {
    renderer = create(<TaskRow {...props} />, {
      createNodeMock: () => ({ contains: (target: Target) => target.inside }),
    });
  });
  return {
    root: renderer!.root,
    onSelectClick,
    onToggleExpanded,
    patch,
    handOff,
    onHandToAssistant,
  };
}
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  state.mobile = false;
  listeners.clear();
  vi.unstubAllGlobals();
});

describe("TaskRow desktop interactions", () => {
  it("clamps a long title to two lines with the full title as the tooltip, wrapping the meta under it", async () => {
    const title = "Scan 3-5 rooms on Android + iPhone for room-scan test";
    const { root } = await mount(false, { task: { title } });
    const trigger = root.findByType(TooltipTrigger);
    expect(root.findByType(TooltipPopup).props.children).toBe(title);
    const button = trigger.props.render;
    const span = root.findByProps({ "data-task-title": true }).findAllByType("span")[0]!;
    expect(span.props.className).toContain("line-clamp-2");
    // Title and meta share a wrapping group, so a long title never gets a squeezed column.
    expect(root.findByType(TooltipTrigger).parent!.parent!.props.className).toContain("flex-wrap");
    expect(button.props["data-task-title"]).toBe(true);
  });
  it("keeps overdue recurrence out of the Assistant summary and checks off through the shared delay", async () => {
    vi.useFakeTimers();
    try {
      await act(async () => {
        renderer = create(<AssistantTodayTasks onOpenTasks={vi.fn()} />);
      });
      const root = renderer!.root;
      const link = root.findByType(Link);
      expect(link.props.search).toEqual({ expand: cardFixture.task.id });
      expect(link.props.className).toContain("truncate");
      expect(root.findByType(TooltipPopup).props.children).toBe(cardFixture.task.title);
      const markup = JSON.stringify(renderer!.toJSON());
      expect(markup).not.toMatch(/Weekly|Yesterday/);
      await act(async () =>
        root.findByProps({ role: "checkbox" }).props.onClick({ stopPropagation: vi.fn() }),
      );
      expect(root.findByProps({ role: "checkbox" }).props["aria-checked"]).toBe(true);
      expect(cardFixture.setCompleted).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CHECK_OFF_DELAY_MS);
      });
      expect(cardFixture.setCompleted).toHaveBeenCalledExactlyOnceWith(cardFixture.task, true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the due date and recurrence of the same task in its expanded details", async () => {
    const { root } = await mount(true, { task: cardFixture.task });
    expect(root.findByType(TaskMoveMenu).props.children).toContain("Yesterday");
    expect(root.findByType(TaskRepeatMenu).props.children).toContain("Weekly");
  });

  it.each([
    { handoff: { threadId: "assigned" }, linked: "assigned", removeLink: true },
    {
      handoff: { threadId: "assigned", machine: { id: "remote" } },
      linked: "assigned",
      removeLink: false,
    },
    { handoff: undefined, linked: "context-only", removeLink: true },
  ])(
    "can unlink threads from the expanded task menu, preserving independent links: %o",
    async ({ handoff, linked, removeLink }) => {
      const links = { projectId: "project", statusId: "workstream", threadId: linked };
      const { root, patch, handOff } = await mount(true, { task: { handoff, links } });
      const unlink = root
        .findAllByType(MenuItem)
        .find((item) => item.props.children === "Unlink agent thread");
      expect(unlink).toBeDefined();
      await act(async () => unlink!.props.onClick());
      expect(handOff).toHaveBeenCalledTimes(handoff ? 1 : 0);
      if (removeLink) {
        expect(patch).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
          links: { projectId: "project", statusId: "workstream" },
        });
      } else {
        expect(patch).not.toHaveBeenCalled();
      }
    },
  );
  it("pads a neutral selected surface inside the row", async () => {
    const { root } = await mount(false, { selected: true });
    const row = root.findByType("li");
    expect(row.props["data-selected"]).toBe(true);
    expect(row.props.className).not.toContain("bg-");
    const surface = row.findAllByType("div")[0]!;
    expect(surface.props.className).toContain("ps-(--task-content-start)");
    expect(surface.props.className).toContain("pe-2.5");
    expect(surface.props.className).toContain("rounded-[10px]");
    expect(surface.props.className).toContain("group-data-[selected=true]/task:bg-(--selected)");
    expect(surface.props.className).not.toContain("bg-primary");
  });
  it("replaces selection with the expanded card without a background on its wrapper", async () => {
    const { root } = await mount(true, { selected: true });
    const row = root.findByType("li");
    expect(row.props["data-selected"]).toBeUndefined();
    expect(row.props.className).not.toContain("bg-");
    const surface = row.findAllByType("div")[0]!;
    expect(surface.props.className).toContain("bg-(--surface-2)");
    expect(surface.props.className).not.toContain("selected");
    expect(surface.props.className).not.toContain("highlighted");
  });
  it("selects the title or row whitespace without expanding, then expands on double click", async () => {
    const { root, onSelectClick, onToggleExpanded } = await mount();
    const row = root.findByType("li");
    const event = { target: new Target(), stopPropagation: vi.fn() };
    row.props.onClick(event);
    root.findByProps({ "data-task-title": true }).props.onClick(event);
    expect(onSelectClick).toHaveBeenCalledTimes(2);
    expect(onToggleExpanded).not.toHaveBeenCalled();
    row.props.onDoubleClick(event);
    expect(onToggleExpanded).toHaveBeenCalledTimes(1);
    expect(onSelectClick).toHaveBeenCalledTimes(2);
  });
  it("keeps mobile tap-to-open", async () => {
    state.mobile = true;
    const { root, onSelectClick, onToggleExpanded } = await mount();
    root.findByProps({ "data-task-title": true }).props.onClick({ stopPropagation: vi.fn() });
    expect(onToggleExpanded).toHaveBeenCalledTimes(1);
    expect(onSelectClick).not.toHaveBeenCalled();
  });
  it("collapses outside the expanded box while leaving row and portaled menu interactions alone", async () => {
    const { onToggleExpanded } = await mount(true);
    listeners.get("click")?.({ target: new Target(true) });
    listeners.get("click")?.({ target: new Target(false, true) });
    expect(onToggleExpanded).not.toHaveBeenCalled();
    listeners.get("click")?.({ target: new Target() });
    expect(onToggleExpanded).toHaveBeenCalledTimes(1);
  });
  it("cancels a title edit on Escape without saving its draft on blur", async () => {
    const { root, patch } = await mount(true);
    const input = root.findByProps({ "aria-label": "Task title" });
    await act(async () => input.props.onChange({ target: { value: "Unsaved draft" } }));
    await act(async () =>
      input.props.onKeyDown({
        key: "Escape",
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        currentTarget: { blur: () => input.props.onBlur() },
      }),
    );
    expect(patch).not.toHaveBeenCalled();
    expect(input.props.value).toBe("Synthetic task");
  });
  it("shows a blank Project for legacy Assistant context while retaining both destinations", async () => {
    const status = {
      id: "check",
      state: "working",
      title: "Release review",
      decision: { question: "Ready?" },
    };
    const { root } = await mount(true, {
      projects: [
        { ...ASSISTANT_PROJECT, assistant: { ...ASSISTANT_PROJECT.assistant, statuses: [status] } },
      ],
      task: {
        links: { projectId: ASSISTANT_PROJECT.id, statusId: status.id },
        handoff: { threadId: "peer-review", kind: "agent", machine: { id: "remote" } },
      },
      state: { kind: "needs-you", status },
    });
    const menus = root.findAllByType(MenuTrigger);
    expect(menus.find((menu) => menu.props["aria-label"] === "Project")?.props.children).toContain(
      "Project",
    );
    expect(
      menus.find((menu) => menu.props["aria-label"] === "Link to a workstream")?.props.children,
    ).toContain("Release review");
    const buttons = root.findAllByType("button");
    buttons.find((button) => button.children.includes("Answer"))!.props.onClick();
    expect(state.navigate).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: { environmentId: "env", threadId: "assistant-today" } }),
    );
    buttons.find((button) => button.children.includes("Open thread"))!.props.onClick();
    expect(state.navigate).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: { environmentId: "remote", threadId: "peer-review" } }),
    );
  });
  it("offers one plain Hand to Assistant chip that sends the task, with no agent menu", async () => {
    const { root, onHandToAssistant } = await mount(true, { projects: [ASSISTANT_PROJECT] });
    const buttons = root.findAll(
      (node) => node.type === "button" && node.children.includes("Hand to Assistant"),
    );
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.findAllByType(AssistantMark)).toHaveLength(1);
    const text = JSON.stringify(renderer!.toJSON());
    expect(text).not.toContain("Hand to agent");
    expect(text).not.toContain("coordinator");
    buttons[0]!.props.onClick();
    expect(onHandToAssistant).toHaveBeenCalledWith(expect.objectContaining({ id: "synthetic" }));
  });
  it("reads Handed to Assistant once it is there, and hides without an Assistant", async () => {
    const handed = await mount(true, {
      projects: [ASSISTANT_PROJECT],
      task: { handoff: { kind: "coordinator", threadId: "assistant-today", at: "x" } },
    });
    const receipt = handed.root.find(
      (node) => node.type === "span" && node.children.includes("Handed to Assistant"),
    );
    expect(receipt.findAllByType(AssistantMark)).toHaveLength(1);
    expect(
      handed.root.findAll(
        (node) => node.type === "button" && node.children.includes("Hand to Assistant"),
      ),
    ).toHaveLength(0);
    await act(async () => renderer?.unmount());
    await mount(true);
    expect(JSON.stringify(renderer!.toJSON())).not.toContain("Assistant");
  });
});
