import { useCompletedTaskVisibility } from "./useCompletedTaskVisibility";
import { useTasksKeyboard } from "./useTasksKeyboard";
import {
  allTasks,
  backlogTasks,
  committedTasks,
  completedToday,
  filterTasksByProject,
  formatTaskDayTitle,
  formatTaskPeriodTitle,
  formatTaskRange,
  formatUpcomingOffset,
  decodeTaskHighlight,
  proposedTasksForView,
  proposedTasksOnDate,
  taskIntentFor,
  todayTasks,
  upcomingTasks,
  dayDropHome,
  homeForMove,
  type TaskBacklogFilter,
  type TaskLifecycleThread,
} from "@t3tools/client-runtime/state/projects";
import {
  projectSourceLabel,
  findGlobalAssistantProject,
  taskPeriodFor,
  type Task,
  type TaskHome,
  type TaskHorizon,
  type TaskIntent,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { CheckIcon, ChevronDownIcon, PlusIcon } from "~/icons";
import { useDroppable } from "@dnd-kit/core";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isElectron } from "../../env";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  taskRangeCommandForIndex,
  taskRangeIndexFromCommand,
} from "../../keybindings";
import { isTerminalFocused } from "../../lib/terminalFocus";
import { cn } from "../../lib/utils";
import { selectTaskProjectOptions } from "@t3tools/client-runtime/state/assistants";
import { useProjects, useThreadShells } from "../../state/entities";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useTaskEnvironmentStatus, useTaskToday, useTasks } from "../../state/tasks";
import { useTaskSync } from "../../state/taskSync";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Kbd } from "../ui/kbd";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useHandToAssistant, useHasAssistant } from "./handToAssistant";
import { useTasksAskStore } from "./askAssistantStore";
import { TasksAskBox, TasksAskPanel } from "./TasksAskAssistant";
import { TaskBulkBar } from "./TaskBulkBar";
import { openTaskQuickAdd } from "./QuickAddDialog";
import {
  AddTaskRow,
  ProposedTasks,
  TaskDragPreview,
  TaskGroup,
  TaskList,
  TasksSectionLabel,
  useExpandedTask,
} from "./TaskList";
import { TASK_RANGE_DROP, TaskDayDropZone, TaskDragProvider } from "./taskDrag";
import type { TaskRowContext } from "./TaskRow";
import { TaskSyncChip, taskSyncIndicator } from "./TaskSyncIndicator";
import {
  defaultHomeForView,
  dropLabelForView,
  dropTargetForView,
  TASK_VIEW_LABEL as VIEW_LABEL,
  TASK_VIEWS,
  type TasksSearch,
  type TasksView,
} from "./tasksRange";
import { useOptimisticTaskHomes } from "./useOptimisticTaskHomes";
import { useTaskSelection } from "./useTaskSelection";
import { useTaskActions } from "./useTaskActions";

export { TASK_VIEWS, type TasksSearch, type TasksView } from "./tasksRange";

/** Search params with cleared keys left out, so URLs stay short. */
function tasksSearch(search: TasksSearch, patch: TasksSearch): TasksSearch {
  const next = { ...search, ...patch };
  return {
    ...(next.project !== undefined ? { project: next.project } : {}),
    ...(next.filter !== undefined ? { filter: next.filter } : {}),
  };
}

function ProjectFilterMenu(props: {
  readonly value: string | null;
  readonly onChange: (value: string | null) => void;
}) {
  const projects = selectTaskProjectOptions(useProjects());
  const selected =
    props.value === "none"
      ? "No project"
      : (projects.find((project) => project.id === props.value)?.title ?? "All projects");
  const item = (value: string | null, label: string) => (
    <MenuItem key={value ?? "all"} onClick={() => props.onChange(value)}>
      <span className="flex w-full items-center gap-2">
        <CheckIcon
          aria-hidden
          className={cn("size-3.5", props.value === value ? "opacity-100" : "opacity-0")}
        />
        {label}
      </span>
    </MenuItem>
  );
  return (
    <Menu>
      <MenuTrigger className="inline-flex h-[30px] cursor-pointer items-center gap-1.5 rounded-full border border-(--border-strong) px-3 text-[0.8125rem] font-medium text-(--text-2) hover:bg-(--hover)">
        {selected}
        <ChevronDownIcon aria-hidden className="size-3 text-muted-foreground" />
      </MenuTrigger>
      <MenuPopup align="end" className="w-48">
        {item(null, "All projects")}
        <MenuSeparator />
        {projects.map((project) => item(project.id, projectSourceLabel(project)))}
        {item("none", "No project")}
      </MenuPopup>
    </Menu>
  );
}

function IntentEditor(props: {
  readonly intent: TaskIntent | undefined;
  readonly placeholder: string;
  readonly className?: string;
  readonly onSave: (text: string) => void;
}) {
  // Keyed on the stored text by callers, so a remote edit resets it.
  const [value, setValue] = useState(props.intent?.text ?? "");
  return (
    <textarea
      aria-label={props.placeholder}
      placeholder={props.placeholder}
      rows={1}
      maxLength={80}
      className={cn(
        "w-full resize-none bg-transparent outline-none [field-sizing:content] placeholder:text-muted-foreground/60",
        props.className,
      )}
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.shiftKey) {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
      onBlur={() => {
        if (value.trim() !== (props.intent?.text ?? "")) props.onSave(value);
      }}
    />
  );
}

function AsideSection(props: { readonly title?: string; readonly children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      {props.title !== undefined ? (
        <h3 className="text-[length:var(--fs-secondary)] font-medium text-(--text-3)">
          {props.title}
        </h3>
      ) : null}
      {props.children}
    </section>
  );
}

/**
 * Today, Week, Month, Year, then Upcoming and All tasks: one switcher at the
 * top of the view. The first four are drop targets, so dragging a task onto a
 * tab moves its home; Ctrl+1 to Ctrl+6 switch while the view is open.
 */
function RangeTabs(props: {
  readonly view: TasksView;
  readonly today: string;
  readonly counts: Partial<Record<TasksView, number>>;
  readonly shortcutFor: (index: number) => string | null;
  readonly onSelect: (view: TasksView) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label="Task ranges"
      className="-ms-[13px] flex flex-wrap items-center gap-0.5"
    >
      {TASK_VIEWS.map((entry, index) => (
        <RangeTab
          key={entry}
          entry={entry}
          selected={entry === props.view}
          today={props.today}
          count={props.counts[entry] ?? 0}
          shortcut={props.shortcutFor(index)}
          onSelect={() => props.onSelect(entry)}
        />
      ))}
    </div>
  );
}

/** One range tab; Today, Week, Month and Year take dragged tasks (TaskDragProvider). */
function RangeTab(props: {
  readonly entry: TasksView;
  readonly selected: boolean;
  readonly today: string;
  readonly count: number;
  readonly shortcut: string | null;
  readonly onSelect: () => void;
}) {
  const { entry } = props;
  const { setNodeRef, isOver: dropping } = useDroppable({
    id: `${TASK_RANGE_DROP}:${entry}`,
    data: { type: TASK_RANGE_DROP, view: entry },
    disabled: dropTargetForView(entry) === null,
  });
  const label = props.count > 0 ? `${VIEW_LABEL[entry]} · ${props.count} open` : VIEW_LABEL[entry];
  const tooltip = dropping
    ? dropLabelForView(entry, props.today)
    : props.shortcut !== null
      ? `${label} ${props.shortcut}`
      : label;
  const tab = (
    <button
      ref={setNodeRef}
      type="button"
      role="tab"
      aria-selected={props.selected}
      aria-label={label}
      className={cn(
        "group/range inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border-0 px-[13px] text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring",
        props.selected
          ? "bg-(--selected) text-foreground"
          : "text-(--text-2) hover:bg-(--hover) hover:text-foreground",
        dropping && "outline-1 -outline-offset-1 outline-dashed outline-primary",
      )}
      onClick={props.onSelect}
    >
      {VIEW_LABEL[entry]}
      {props.count > 0 ? (
        <span
          aria-hidden
          className={cn("tabular-nums", props.selected ? "text-(--text-2)" : "text-(--text-3)")}
        >
          {props.count}
        </span>
      ) : null}
    </button>
  );
  return tooltip !== null ? (
    <Tooltip open={dropping ? true : undefined}>
      <TooltipTrigger render={tab} />
      <TooltipPopup side="bottom">{tooltip}</TooltipPopup>
    </Tooltip>
  ) : (
    tab
  );
}

export function TasksPage(props: { readonly view: TasksView; readonly search: TasksSearch }) {
  const { view, search } = props;
  const navigate = useNavigate();
  const today = useTaskToday();
  const { environmentId, tasks: serverTaskRecords, intents } = useTasks();
  const taskEnvironmentStatus = useTaskEnvironmentStatus();
  const projects = useProjects();
  const threads = useThreadShells() as ReadonlyArray<TaskLifecycleThread>;
  const actions = useTaskActions(environmentId);
  const { tasks: allTaskRecords, move: moveTask } = useOptimisticTaskHomes(
    serverTaskRecords,
    actions,
  );
  const handToAssistant = useHandToAssistant();
  const hasAssistant = useHasAssistant();
  const tagForAsk = useTasksAskStore((state) => state.tag);
  const requestAskFocus = useTasksAskStore((state) => state.requestFocus);
  const askPanelOpen = useTasksAskStore((state) => state.panelOpen);
  const sync = taskSyncIndicator(useTaskSync().status);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const quickAddShortcut = shortcutLabelForCommand(keybindings, "tasks.quickAdd");
  const { expandedId, toggle, open: openTask } = useExpandedTask();
  const [showCompleted, setShowCompleted] = useCompletedTaskVisibility(view);
  // A link that names an excluded Project (the Assistant, an archived Project)
  // falls back to All projects, in the filter and in the URL.
  const projectFilterExcluded =
    search.project !== undefined &&
    search.project !== "none" &&
    projects.some((project) => project.id === search.project) &&
    !selectTaskProjectOptions(projects).some((project) => project.id === search.project);
  const projectFilter = projectFilterExcluded ? null : (search.project ?? null);
  useEffect(() => {
    if (!projectFilterExcluded) return;
    void navigate({
      to: "/tasks/$view",
      params: { view },
      search: tasksSearch(search, { project: undefined }),
      replace: true,
    });
  }, [projectFilterExcluded, navigate, search, view]);
  const tasks = useMemo(
    () => filterTasksByProject(allTaskRecords, projectFilter, projects),
    [allTaskRecords, projectFilter, projects],
  );
  const visibleTasks = useMemo(() => {
    if (view === "today")
      return [...todayTasks(tasks, today), ...(showCompleted ? completedToday(tasks, today) : [])];
    if (view === "week" || view === "month" || view === "year")
      return [
        ...committedTasks(tasks, view, today),
        ...(showCompleted ? committedTasks(tasks, view, today, "completed") : []),
      ];
    if (view === "upcoming") {
      const done = upcomingTasks(tasks, today, 7, "completed");
      return upcomingTasks(tasks, today).flatMap((group, index) => [
        ...group.tasks,
        ...(showCompleted ? (done[index]?.tasks ?? []) : []),
      ]);
    }
    const result = allTasks(tasks, search.filter ?? "all");
    return search.filter === "completed"
      ? result.done
      : [...result.open, ...result.recurring, ...(showCompleted ? result.done : [])];
  }, [tasks, today, view, showCompleted, search.filter]);
  const orderedIds = useMemo(() => visibleTasks.map((task) => task.id as string), [visibleTasks]);
  const selection = useTaskSelection(orderedIds);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [moveRequest, setMoveRequest] = useState<{ id: string; sequence: number } | null>(null);
  const [bulkMoveRequest, setBulkMoveRequest] = useState(0);
  const selectedTasks = visibleTasks.filter((task) => selection.selectedIds.has(task.id));
  const deleteSelection = () => {
    for (const task of selectedTasks) void actions.delete(task);
  };
  useTasksKeyboard({
    expandedId,
    selectedIds: selectedTasks.map((task) => task.id),
    hoveredId,
    orderedIds,
    isBlocked: isCommandPaletteOpen,
    onExpand: toggle,
    onClear: selection.clear,
    onDelete: (ids) => {
      for (const task of visibleTasks) if (ids.includes(task.id)) void actions.delete(task);
    },
    onMoveSelection: () => setBulkMoveRequest((current) => current + 1),
    onNew: openTaskQuickAdd,
    onMove: (id) => setMoveRequest((current) => ({ id, sequence: (current?.sequence ?? 0) + 1 })),
    ...(hasAssistant
      ? { onAsk: (id: string | null) => (id === null ? requestAskFocus() : tagForAsk(id)) }
      : {}),
  });
  const context: TaskRowContext = {
    environmentId,
    today,
    actions,
    projects,
    onHandToAssistant: (task) => void handToAssistant(task),
    ...(hasAssistant ? { onAskAbout: (task: Task) => tagForAsk(task.id) } : {}),
  };
  const askContext = { view, tasks: serverTaskRecords };
  const askBoxShown = hasAssistant && !askPanelOpen && selectedTasks.length === 0;
  const add = (home: TaskHome) => (title: string) =>
    actions.create({
      title,
      home,
      ...(projectFilter !== null && projectFilter !== "none"
        ? { links: { projectId: projectFilter as never } }
        : {}),
    });
  const goTo = (next: TasksView, patch: TasksSearch = {}) =>
    void navigate({
      to: "/tasks/$view",
      params: { view: next },
      search: tasksSearch({ ...search, filter: undefined }, patch),
    });
  const setFilter = (project: string | null) =>
    void navigate({
      to: "/tasks/$view",
      params: { view },
      search: tasksSearch(search, { project: project ?? undefined }),
    });

  // Ctrl+1 to Ctrl+6 (Alt elsewhere than a Mac) switch ranges while Tasks is
  // open. They are their own commands, so a remapped binding still works and
  // Cmd+1 and Cmd+2 stay the global Assistant and Tasks shortcuts.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || isCommandPaletteOpen()) return;
      const command = resolveShortcutCommand(event, keybindings, {
        context: { terminalFocus: isTerminalFocused() },
      });
      const index = taskRangeIndexFromCommand(command ?? "");
      const next = index === null ? undefined : TASK_VIEWS[index];
      if (next === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      void navigate({
        to: "/tasks/$view",
        params: { view: next },
        search: projectFilter === null ? {} : { project: projectFilter },
      });
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [keybindings, navigate, projectFilter]);

  // A proposal block highlights its rows. An Assistant card link also opens task details.
  const { highlight, expand } = search;
  const mainRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const ids = expand ? [expand] : decodeTaskHighlight(highlight);
    const root = mainRef.current;
    if (ids.length === 0 || root === null) return;
    if (expand) openTask(expand);
    const rows = ids.flatMap((id) => [
      ...root.querySelectorAll<HTMLElement>(`[data-task-id="${CSS.escape(id)}"]`),
    ]);
    rows[0]?.scrollIntoView({ block: "center", behavior: "smooth" });
    for (const row of rows) row.dataset.highlighted = "true";
    const timer = window.setTimeout(() => {
      for (const row of rows) delete row.dataset.highlighted;
      void navigate({
        to: "/tasks/$view",
        params: { view },
        search: tasksSearch(search, {}),
        replace: true,
      });
    }, 2400);
    return () => {
      window.clearTimeout(timer);
      for (const row of rows) delete row.dataset.highlighted;
    };
    // Runs once per highlight request, not on every search change.
  }, [expand, highlight, openTask, view]);

  const shortcutFor = (index: number) => {
    const command = taskRangeCommandForIndex(index);
    return command === null ? null : shortcutLabelForCommand(keybindings, command);
  };

  const onDropOnRange = (task: Task, target: string) => {
    const move = dropTargetForView(target as TasksView);
    if (move === null) return;
    void moveTask(task, homeForMove(move, task.home, today));
  };

  const onDropOnDay = (task: Task, date: string) => {
    const home = dayDropHome(task, date, today);
    if (home !== null) void moveTask(task, home);
  };

  const list = (
    items: ReadonlyArray<Task>,
    label: string,
    reorderable = true,
    hidePeriod = false,
  ) => (
    <TaskList
      tasks={items}
      context={context}
      threads={threads}
      expandedId={expandedId}
      onToggle={(id) => {
        setMoveRequest(null);
        toggle(id);
      }}
      selectedIds={selection.selectedIds}
      onSelectClick={(id, event) => {
        if (
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey &&
          selection.selectedIds.size > 1 &&
          selection.selectedIds.has(id)
        )
          return;
        selection.handleRowClick(id, event);
      }}
      onHover={setHoveredId}
      moveRequest={moveRequest}
      reorderable={reorderable}
      hidePeriod={hidePeriod}
      label={label}
    />
  );

  const weekIntent = taskIntentFor(intents, "week", today);
  const saveIntent = (horizon: TaskHorizon) => (text: string) =>
    void actions.setIntent(horizon, taskPeriodFor(horizon, today).startsOn, text);

  let title = VIEW_LABEL[view];
  let body: ReactNode;
  const completedSection = (done: ReadonlyArray<Task>, label = "Completed") =>
    done.length > 0 ? (
      <>
        <button
          type="button"
          aria-expanded={showCompleted}
          className="mt-5 mb-1 cursor-pointer rounded-sm text-[length:var(--fs-secondary)] font-medium text-(--text-3) hover:text-foreground"
          onClick={() => setShowCompleted((value) => !value)}
        >
          {showCompleted ? "Completed" : "Show completed"} · {done.length}
        </button>
        {showCompleted ? <TaskGroup>{list(done, label, false)}</TaskGroup> : null}
      </>
    ) : null;
  let aside: ReactNode = null;
  if (environmentId === null) {
    body = (
      <p className="pt-10 text-muted-foreground text-sm">
        Tasks need a Control Plane server that supports them. Update this Mac's server, or connect
        to one that has your Tasks.
      </p>
    );
  } else if (view === "today") {
    const open = todayTasks(tasks, today);
    const done = completedToday(tasks, today);
    const proposals = proposedTasksForView(tasks, "today", today);
    const firstRun = allTaskRecords.length === 0;
    if (firstRun) {
      body = (
        <div>
          <div className="pt-4">
            <TaskGroup>
              <AddTaskRow onAdd={add({ kind: "date", date: today })} />
            </TaskGroup>
          </div>
          {quickAddShortcut ? (
            <p className="flex items-center gap-2 pt-3 text-muted-foreground text-sm">
              <Kbd>{quickAddShortcut}</Kbd> from anywhere
            </p>
          ) : null}
        </div>
      );
    } else {
      body = (
        <div>
          {open.length === 0 && proposals.length === 0 ? (
            <p className="py-6 text-muted-foreground text-sm">Nothing on today's plate.</p>
          ) : null}
          <TaskGroup>
            {list(open, "Today")}
            <AddTaskRow onAdd={add({ kind: "date", date: today })} />
          </TaskGroup>
          {completedSection(done, "Completed today")}
        </div>
      );
      aside = (
        <>
          <AsideSection title="This week's intent">
            <IntentEditor
              key={weekIntent?.text ?? ""}
              intent={weekIntent}
              placeholder="Set this week's intent"
              className="text-sm leading-[1.4375rem]"
              onSave={saveIntent("week")}
            />
          </AsideSection>
          <ProposedTasks tasks={proposals} context={context} />
        </>
      );
    }
  } else if (view === "week" || view === "month" || view === "year") {
    const horizon: TaskHorizon = view;
    const period = taskPeriodFor(horizon, today);
    title = formatTaskPeriodTitle(horizon, period.startsOn);
    const committed = committedTasks(tasks, horizon, today);
    const backlog = backlogTasks(tasks, horizon);
    const proposedHere = proposedTasksForView(tasks, horizon, today);
    const intent = taskIntentFor(intents, horizon, today);
    const parent: TaskHorizon | null =
      horizon === "week" ? "month" : horizon === "month" ? "year" : null;
    body = (
      <>
        <p className="pt-1 text-muted-foreground text-sm">
          {formatTaskRange(period.startsOn, period.endsOn)}
        </p>
        <IntentEditor
          key={`${period.startsOn}:${intent?.text ?? ""}`}
          intent={intent}
          placeholder={`Set this ${horizon}'s intent`}
          className="pt-4 text-sm"
          onSave={saveIntent(horizon)}
        />
        <TasksSectionLabel>Committed</TasksSectionLabel>
        <TaskGroup>
          {list(committed, "Committed", true, true)}
          <AddTaskRow onAdd={add({ kind: "period", horizon, ...period })} />
        </TaskGroup>
        {completedSection(committedTasks(tasks, horizon, today, "completed"))}
      </>
    );
    aside = (
      <>
        {parent !== null ? (
          <AsideSection title={`This ${parent}'s intent`}>
            <IntentEditor
              key={taskIntentFor(intents, parent, today)?.text ?? ""}
              intent={taskIntentFor(intents, parent, today)}
              placeholder={`Set this ${parent}'s intent`}
              className="text-sm leading-[1.4375rem]"
              onSave={saveIntent(parent)}
            />
          </AsideSection>
        ) : null}
        <ProposedTasks tasks={proposedHere} context={context} />
        <AsideSection>
          <Link
            to="/tasks/$view"
            params={{ view: "all" }}
            search={{ filter: horizon }}
            className="py-0.5 text-muted-foreground text-sm hover:text-foreground"
          >
            {VIEW_LABEL[view]} backlog · {backlog.length}
          </Link>
        </AsideSection>
      </>
    );
  } else if (view === "upcoming") {
    const groups = upcomingTasks(tasks, today);
    const completedGroups = upcomingTasks(tasks, today, 7, "completed");
    body = (
      <>
        <p className="pt-1 text-muted-foreground text-sm">Next 7 days</p>
        <div className="flex flex-col gap-3 pt-5">
          {groups.map((group) => (
            <TaskDayDropZone
              key={group.date}
              date={group.date}
              label={formatTaskDayTitle(group.date)}
              className="rounded-xl transition-colors data-[day-drop-over=true]:outline-dashed data-[day-drop-over=true]:outline-primary data-[day-drop-over=true]:bg-primary/5"
            >
              {group.tasks.length === 0 ? (
                <details
                  onToggle={(event) => {
                    if (event.currentTarget.open)
                      event.currentTarget.querySelector("input")?.focus();
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape" || !event.currentTarget.open) return;
                    event.stopPropagation();
                    event.currentTarget.open = false;
                    event.currentTarget.querySelector("summary")?.focus();
                  }}
                >
                  <summary className="flex cursor-pointer list-none flex-wrap items-baseline gap-x-2 rounded-md py-1.5 text-[length:var(--fs-secondary)] text-(--text-3) hover:bg-(--hover) focus-visible:outline-2 focus-visible:outline-ring">
                    <span className="font-medium">{formatTaskDayTitle(group.date)}</span>
                    <span className="text-xs">{formatUpcomingOffset(group.date, today)}</span>
                    <span className="ms-auto">
                      Nothing planned · <span className="text-(--text-2)">+ Add</span>
                    </span>
                  </summary>
                  <TaskGroup>
                    <AddTaskRow onAdd={add({ kind: "date", date: group.date })} />
                  </TaskGroup>
                </details>
              ) : (
                <>
                  <div className="flex items-baseline gap-2">
                    <TasksSectionLabel>{formatTaskDayTitle(group.date)}</TasksSectionLabel>
                    <span className="text-muted-foreground text-xs">
                      {formatUpcomingOffset(group.date, today)}
                    </span>
                    <span className="ms-auto text-muted-foreground text-xs">
                      {group.tasks.length} {group.tasks.length === 1 ? "task" : "tasks"}
                    </span>
                  </div>
                  <TaskGroup>
                    {list(group.tasks, formatTaskDayTitle(group.date), true, true)}
                    <AddTaskRow onAdd={add({ kind: "date", date: group.date })} />
                  </TaskGroup>
                </>
              )}
              {completedSection(
                completedGroups.find((entry) => entry.date === group.date)?.tasks ?? [],
              )}
            </TaskDayDropZone>
          ))}
        </div>
      </>
    );
    aside = (
      <>
        <AsideSection title="This week's intent">
          <IntentEditor
            key={weekIntent?.text ?? ""}
            intent={weekIntent}
            placeholder="Set this week's intent"
            className="text-sm leading-[1.4375rem]"
            onSave={saveIntent("week")}
          />
        </AsideSection>
        {groups.map(({ date }) => {
          const proposals = proposedTasksOnDate(tasks, date);
          return proposals.length > 0 ? (
            <ProposedTasks
              key={date}
              title={`Proposed · ${formatTaskDayTitle(date)}`}
              tasks={proposals}
              context={context}
            />
          ) : null;
        })}
      </>
    );
  } else {
    const filter: TaskBacklogFilter = search.filter ?? "all";
    const { open, recurring, done, completed } = allTasks(tasks, filter);
    const filters: ReadonlyArray<{ readonly value: TaskBacklogFilter; readonly label: string }> = [
      { value: "all", label: "All" },
      { value: "week", label: "Week backlog" },
      { value: "month", label: "Month backlog" },
      { value: "year", label: "Year backlog" },
      { value: "recurring", label: "Recurring" },
      { value: "completed", label: `Completed · ${completed}` },
    ];
    const addHome = defaultHomeForView("all", search, today);
    const proposedHere = proposedTasksForView(tasks, "all", today, filter);
    if (proposedHere.length > 0) aside = <ProposedTasks tasks={proposedHere} context={context} />;
    body = (
      <>
        <div role="tablist" aria-label="Backlog filter" className="flex flex-wrap gap-1.5 pt-4">
          {filters.map((entry) => (
            <button
              key={entry.value}
              role="tab"
              type="button"
              aria-selected={filter === entry.value}
              className={cn(
                "h-7 cursor-pointer rounded-full border px-3 text-xs",
                filter === entry.value
                  ? "border-transparent bg-accent font-medium text-foreground"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
              onClick={() =>
                void navigate({
                  to: "/tasks/$view",
                  params: { view: "all" },
                  search: tasksSearch(search, {
                    filter: entry.value === "all" ? undefined : entry.value,
                  }),
                })
              }
            >
              {entry.label}
            </button>
          ))}
        </div>
        <div className="pt-3">
          {filter === "completed" ? (
            done.length === 0 ? (
              <p className="py-6 text-muted-foreground text-sm">Nothing completed yet.</p>
            ) : (
              <TaskGroup>{list(done, "Completed", false)}</TaskGroup>
            )
          ) : (
            <>
              {filter !== "recurring" ? (
                <TaskGroup>
                  {list(open, "Tasks", filter !== "all")}
                  <AddTaskRow onAdd={add(addHome)} />
                </TaskGroup>
              ) : null}
              {recurring.length > 0 ? (
                <>
                  {filter === "all" ? <TasksSectionLabel>Recurring</TasksSectionLabel> : null}
                  <TaskGroup>{list(recurring, "Recurring")}</TaskGroup>
                </>
              ) : null}
              {completedSection(done)}
            </>
          )}
        </div>
      </>
    );
  }

  return (
    <SidebarInset className="min-h-0 overflow-hidden overscroll-y-none bg-(--surface) text-foreground isolate">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-(--surface) text-foreground">
        <TaskDragProvider
          tasks={allTaskRecords}
          onDropOnRange={onDropOnRange}
          onDropOnDay={onDropOnDay}
          onDropOnSidebar={(task) =>
            void moveTask(task, homeForMove({ kind: "today" }, task.home, today))
          }
          renderOverlay={(task) => <TaskDragPreview task={task} />}
        >
          <div className="flex min-h-0 flex-1">
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
              <WorkspacePageHeader electron={isElectron} className="justify-end gap-1.5">
                <div className="no-drag flex items-center gap-1.5">
                  {environmentId !== null ? <TaskSyncChip indicator={sync} /> : null}
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          className="inline-flex size-8 cursor-pointer items-center justify-center rounded-full text-(--text-2) outline-none hover:bg-(--hover) hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => openTaskQuickAdd()}
                        >
                          <PlusIcon aria-hidden className="size-[18px]" />
                          <span className="sr-only">Add task</span>
                        </button>
                      }
                    />
                    <TooltipPopup>
                      {quickAddShortcut ? `Add task (${quickAddShortcut})` : "Add task"}
                    </TooltipPopup>
                  </Tooltip>
                  <ProjectFilterMenu value={projectFilter} onChange={setFilter} />
                </div>
              </WorkspacePageHeader>
              <ScrollArea className="min-h-0 flex-1">
                <div
                  ref={mainRef}
                  className={cn(
                    "mx-auto flex w-full max-w-[772px] flex-col gap-[18px] px-8 pt-7",
                    askBoxShown ? "pb-44" : selectedTasks.length > 0 ? "pb-28" : "pb-16",
                  )}
                >
                  <h1 className="m-0 text-[28px] leading-9 font-medium tracking-[-0.02em]">
                    {title}
                  </h1>
                  <RangeTabs
                    view={view}
                    today={today}
                    counts={{
                      today: todayTasks(tasks, today).length,
                      week: committedTasks(tasks, "week", today).length,
                      month: committedTasks(tasks, "month", today).length,
                      year: committedTasks(tasks, "year", today).length,
                    }}
                    shortcutFor={shortcutFor}
                    onSelect={(next) =>
                      goTo(next, projectFilter === null ? {} : { project: projectFilter })
                    }
                  />
                  <div className="min-w-0 pt-1.5">
                    {environmentId !== null &&
                    !taskEnvironmentStatus.connected &&
                    taskEnvironmentStatus.phase !== null ? (
                      <p
                        role="status"
                        data-testid="tasks-reconnecting"
                        className="mb-4 text-muted-foreground text-sm"
                      >
                        {taskEnvironmentStatus.remoteLabel ?? "This Mac's server"} is reconnecting.
                        Showing the last synced Tasks; changes will fail until it is back.
                      </p>
                    ) : null}
                    {body}
                  </div>
                  {aside !== null ? (
                    <aside className="flex min-w-0 flex-col gap-9 pt-9">{aside}</aside>
                  ) : null}
                </div>
              </ScrollArea>
              {selectedTasks.length > 0 ? (
                <TaskBulkBar
                  count={selectedTasks.length}
                  moveProps={{
                    home: selectedTasks[0]!.home,
                    openRequest: bulkMoveRequest,
                    today,
                    onMove: (target) => {
                      for (const task of selectedTasks)
                        void actions.move(task, homeForMove(target, task.home, today));
                    },
                    onPickDate: (date) => {
                      for (const task of selectedTasks)
                        void actions.move(task, { kind: "date", date });
                    },
                  }}
                  canHandToAssistant={Boolean(findGlobalAssistantProject(projects))}
                  onHandToAssistant={() => void handToAssistant(selectedTasks)}
                  onDelete={deleteSelection}
                  onClear={selection.clear}
                />
              ) : hasAssistant ? (
                <TasksAskBox {...askContext} />
              ) : null}
            </div>
            {hasAssistant ? <TasksAskPanel {...askContext} /> : null}
          </div>
        </TaskDragProvider>
      </div>
    </SidebarInset>
  );
}
