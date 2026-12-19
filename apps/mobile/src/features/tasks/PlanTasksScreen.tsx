import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/unstable/reactivity";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { selectTaskProjectOptions } from "@t3tools/client-runtime/state/assistants";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  allTasks,
  backlogTasks,
  committedTasks,
  completedToday,
  filterTasksByProject,
  formatTaskPeriodTitle,
  formatTaskRange,
  formatTaskShortDate,
  formatTaskWeekday,
  formatTaskDayTitle,
  homeForMove,
  decodeTaskHighlight,
  proposedTasksForView,
  proposedTasksOnDate,
  taskAgentState,
  taskCounts,
  taskIntentFor,
  dayDropHome,
  todayTasks,
  upcomingTasks,
  type TaskBacklogFilter,
  type TaskLifecycleProject,
} from "@t3tools/client-runtime/state/projects";
import {
  recommendationReplyText,
  findGlobalAssistantProject,
  taskPeriodFor,
  TASK_INTENT_MAX,
  type ProjectStatus,
  type Task,
  taskDaysBetween,
  type TaskHorizon,
  type ThreadId,
} from "@t3tools/contracts";
import { allTasksSections } from "./taskRowMeta";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/AppText";
import { ControlPillMenu } from "../../components/ControlPill";
import { cn } from "../../lib/cn";
import type { Preferences } from "../../persistence/mobile-preferences";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { useThreadShells } from "../../state/entities";
import { AssistantMark } from "../assistant/AssistantMark";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { statusReplyTagFor } from "../status/projectStatus.logic";
import { prepareStatusReply } from "../status/ProjectStatusRouteScreen";
import { sendThreadMessage } from "../status/statusReplyStore";
import { PlanTaskRow, type PlanTaskRowContext } from "./PlanTaskRow";
import { ReorderableTaskRows, type TaskDropTargets } from "./ReorderableTaskRows";
import { CHECK_OFF_LINGER_MS, withLingeringTasks } from "./taskCheckOff";
import { autoScrollDelta, dayDropTarget, planTaskReorder } from "./taskReorder";
import { ProposedTasks } from "./ProposedTasks";
import { useOptimisticTaskHomes } from "./useOptimisticTaskHomes";
import { useHandToAssistant } from "./taskHandoff";
import {
  SectionLabel,
  symbol,
  UndoBanner,
  useTaskPalette,
  useUndoNotice,
  BARE_INPUT_STYLE,
} from "./taskUi";
import { cloudTaskStore } from "./cloudTasks";
import { useMobileTaskStore, useTaskToday } from "./useMobileTasks";
import { GlassRoundButton, PhoneHeader } from "../../components/PhoneHeader";
import { isIPhone } from "../../lib/isIPhone";
import {
  PHONE_TAB_BAR_PILL_GAP,
  PhoneBottomBand,
  PhoneTabBar,
  PhoneTopBand,
  usePhoneTabBarInset,
} from "../layout/PhoneTabBar";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { HOME_SEARCH_PILL_HEIGHT } from "../home/HomeSearchPill";
import { TasksAddPill } from "./TasksAddPill";
import type { AskContext } from "./askAssistant";
import { useAskSession } from "./askAssistantStore";
import { AskAssistantComposer } from "./AskAssistantComposer";
import { AskAssistantSheet } from "./AskAssistantSheet";
import { useAskAssistant } from "./useAskAssistant";

// Fork-owned. Personal tasks on phone and iPad: Today, Week, Month, Year,
// Upcoming and All tasks in one view switched by a chip row (the same model as
// desktop), with select mode, Move, quick add, hand to agent, and long-press
// drag onto a range chip. Named "Plan" in code so it is never confused with
// the thread list's old "tasks".

export type PlanTasksView = "today" | TaskHorizon | "upcoming" | "all";

type PlanTasksParams =
  | {
      readonly view?: PlanTasksView;
      /** Task ids to light up briefly, comma separated (from a chat's proposal block). */
      readonly highlight?: string;
    }
  | undefined;

const HIGHLIGHT_MS = 2400;

const RANGES: ReadonlyArray<{ readonly view: PlanTasksView; readonly label: string }> = [
  { view: "today", label: "Today" },
  { view: "week", label: "Week" },
  { view: "month", label: "Month" },
  { view: "year", label: "Year" },
  { view: "upcoming", label: "Upcoming" },
  { view: "all", label: "All tasks" },
];

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** Drop-target keys for Upcoming's day cards (range chips use their view name). */
const DAY_TARGET_PREFIX = "day:";

/** The bubble over a range chip while a task hovers it. */
function dropLabel(view: PlanTasksView, today: string): string | null {
  switch (view) {
    case "today":
      return "Move to today";
    case "week":
      return "Move to this week";
    case "month":
      return `Move to ${MONTHS[Number(today.slice(5, 7)) - 1]}`;
    case "year":
      return `Move to ${today.slice(0, 4)}`;
    default:
      return null;
  }
}

const WIDE_LAYOUT_MIN_WIDTH = 700;

type ProjectFilter = string | "none" | null;

export function PlanTasksScreen({ route }: StaticScreenProps<PlanTasksParams>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const tabBarInset = usePhoneTabBarInset();
  /** Height of the phone header and range chips that sit over the top of the list. */
  const [chromeHeight, setChromeHeight] = useState(0);
  const { width } = useWindowDimensions();
  const workspace = useAdaptiveWorkspaceLayout();
  const { usesSplitView } = workspace.layout;
  // The pane's own width: beside the iPad sidebar it is narrower than the window.
  const [paneWidth, setPaneWidth] = useState(width);
  const wide = paneWidth >= WIDE_LAYOUT_MIN_WIDTH;
  const today = useTaskToday();
  const { tasks: storeTasks, intents, projects, actions, available, source } = useMobileTaskStore();
  const { tasks, move: moveTask } = useOptimisticTaskHomes(storeTasks, actions.move);
  const threads = useThreadShells();
  const handToAssistant = useHandToAssistant();
  const askAssistant = useAskAssistant();
  const askSession = useAskSession();
  /** The ask composer's chip while it is open; undefined when closed. */
  const [asking, setAsking] = useState<AskContext | null | undefined>(undefined);
  const undo = useUndoNotice();
  const showUndo = undo.show;

  const [view, setViewState] = useState<PlanTasksView>(route.params?.view ?? "today");
  const [dropHover, setDropHover] = useState<string | null>(null);
  const chipFrames = useRef(
    new Map<string, { x: number; y: number; width: number; height: number }>(),
  );
  // Store window frames at scroll offset zero. Ordinary scrolling only updates the offset.
  const dayRefs = useRef(new Map<string, View | null>());
  const dayFrames = useRef(
    new Map<string, { x: number; y: number; width: number; height: number }>(),
  );
  const scrollMetrics = useRef({ offset: 0, content: 0, viewport: 0, top: 0 });
  const dayMeasurement = useRef(0);
  const measureDays = useCallback(() => {
    const generation = ++dayMeasurement.current;
    const { offset } = scrollMetrics.current;
    for (const [date, node] of dayRefs.current) {
      node?.measureInWindow((x, y, width, height) => {
        if (generation !== dayMeasurement.current || dayRefs.current.get(date) !== node) return;
        dayFrames.current.set(date, { x, y: y + offset, width, height });
      });
    }
  }, []);
  const [projectFilter, setProjectFilter] = useState<ProjectFilter>(null);
  const [backlogFilter, setBacklogFilter] = useState<TaskBacklogFilter>("all");
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  const showCompleted =
    AsyncResult.isSuccess(preferences) &&
    preferences.value.expandedCompletedTaskViews?.includes(view) === true;
  const toggleCompleted = () => {
    savePreferences(() => (current: Preferences) => {
      const expanded = current.expandedCompletedTaskViews ?? [];
      return {
        expandedCompletedTaskViews: expanded.includes(view)
          ? expanded.filter((key) => key !== view)
          : [...expanded, view],
      };
    });
  };
  const setView = useCallback((next: PlanTasksView) => setViewState(next), []);

  // Opened again from a chat (the screen may already be mounted): switch to
  // the asked range and light up the tasks it names for a moment.
  const paramView = route.params?.view;
  const paramHighlight = route.params?.highlight;
  const [highlightIds, setHighlightIds] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (paramView !== undefined) setView(paramView);
    const ids = decodeTaskHighlight(paramHighlight);
    setHighlightIds(new Set(ids));
    if (ids.length === 0) return;
    const timer = setTimeout(() => setHighlightIds(new Set()), HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [paramHighlight, paramView, setView]);

  // Pull to refresh: with Task Sync this pushes the phone's queued edits and
  // pulls now; tasks read through the Mac are already live, so the spinner
  // just confirms. Foreground and a timer sync too (cloudTasks.ts).
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    const minimum = new Promise((resolve) => setTimeout(resolve, 400));
    try {
      await Promise.all([
        source === "cloud"
          ? cloudTaskStore()
              .recheck(0)
              .catch(() => undefined)
          : undefined,
        minimum,
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [source]);

  // Opening Tasks rechecks whether Task Sync has been switched on (at most once a minute).
  useEffect(() => {
    void cloudTaskStore().recheck();
  }, []);

  const openThread = useCallback(
    (project: EnvironmentProject, threadId: ThreadId) => {
      const params = { environmentId: String(project.environmentId), threadId: String(threadId) };
      if (usesSplitView) navigation.navigate("Thread", params);
      else navigation.dispatch(StackActions.push("Thread", params));
    },
    [navigation, usesSplitView],
  );

  // Lucive mobile's check-off (taskCheckOff.ts): write now, keep the checked
  // row in its list for CHECK_OFF_LINGER_MS, then let the list drop it.
  const [lingering, setLingering] = useState<ReadonlySet<string>>(() => new Set());
  const lingerTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const linger = useCallback((taskId: string) => {
    setLingering((current) => new Set(current).add(taskId));
    const existing = lingerTimers.current.get(taskId);
    if (existing !== undefined) clearTimeout(existing);
    lingerTimers.current.set(
      taskId,
      setTimeout(() => {
        lingerTimers.current.delete(taskId);
        setLingering((current) => {
          const next = new Set(current);
          next.delete(taskId);
          return next;
        });
      }, CHECK_OFF_LINGER_MS),
    );
  }, []);
  useEffect(() => {
    const timers = lingerTimers.current;
    return () => timers.forEach(clearTimeout);
  }, []);
  /** What the open lists are built from: just-completed rows keep their place. */
  const listTasks = useMemo(() => withLingeringTasks(tasks, lingering), [tasks, lingering]);
  const taskById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);

  const context: PlanTaskRowContext = useMemo(
    () => ({
      today,
      actions,
      projects,
      onComplete: (task: Task) => {
        linger(task.id);
        void actions.setCompleted(task, true).then((ok) => {
          if (ok) showUndo(`Completed ${task.title}`, () => void actions.setCompleted(task, false));
        });
      },
      onMove: (task: Task, mode?: "schedule") =>
        navigation.navigate("TaskMove", { taskIds: task.id, ...(mode ? { mode } : {}) }),
      onEnterSelect: (task: Task) => {
        setSelecting(true);
        setSelectedIds(new Set([task.id]));
      },
      onHandToAssistant: (task: Task) => void handToAssistant([task]),
      onOpenStatus: (project: EnvironmentProject) =>
        navigation.navigate("ProjectStatus", {
          environmentId: String(project.environmentId),
          projectId: String(project.id),
        }),
      onAnswerStatus: (project: EnvironmentProject, status: ProjectStatus) => {
        const coordinatorId = project.assistant?.coordinatorThreadId;
        if (coordinatorId === undefined || status.decision === undefined) return;
        void sendThreadMessage({
          environmentId: project.environmentId,
          threadId: coordinatorId,
          text: recommendationReplyText(status, status.decision),
        });
      },
      onReplyStatus: (project: EnvironmentProject, status: ProjectStatus) => {
        const threadId = prepareStatusReply(project, statusReplyTagFor(status, "answer"));
        if (threadId !== null) openThread(project, threadId);
      },
      onOpenThread: openThread,
    }),
    [actions, handToAssistant, linger, navigation, openThread, projects, showUndo, today],
  );

  const lifecycleProjects = projects as ReadonlyArray<TaskLifecycleProject>;
  const visible = useCallback(
    (list: ReadonlyArray<Task>) => filterTasksByProject(list, projectFilter, projects),
    [projectFilter, projects],
  );

  /** Tasks-Open: a tap opens the task as a sheet, in place of the row growing. */
  const openTask = useCallback(
    (taskId: string) => navigation.navigate("TaskDetail", { taskId }),
    [navigation],
  );
  const toggleSelected = useCallback(
    (id: string) =>
      setSelectedIds((current) => {
        const next = new Set(current);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    [],
  );

  const [reordering, setReordering] = useState(false);
  // The day whose row is lifted: its section is raised above the others so the
  // row stays visible as it travels over them.
  const [liftedDate, setLiftedDate] = useState<string | null>(null);
  const scrollRef = useRef<ScrollView>(null);
  // The phone's header and chips cover the list's top `chromeHeight` points:
  // drag edges and drop targets measure from below them.
  const measureScroll = useCallback(() => {
    (scrollRef.current as unknown as View | null)?.measureInWindow((_x, y, _w, height) => {
      scrollMetrics.current.top = y + chromeHeight;
      scrollMetrics.current.viewport = height - chromeHeight;
    });
  }, [chromeHeight]);
  const setDragActive = useCallback(
    (active: boolean, task: Task | null) => {
      setReordering(active);
      setLiftedDate(active && task?.home.kind === "date" ? task.home.date : null);
      // The page can have scrolled since the cards last reported their frames.
      if (active) {
        measureDays();
        measureScroll();
      }
    },
    [measureDays, measureScroll],
  );
  /** Scrolls while a lifted row's finger is near the top or bottom edge. */
  const autoScroll = useCallback((y: number) => {
    const metrics = scrollMetrics.current;
    const delta = autoScrollDelta({ y, ...metrics });
    if (delta === 0) return 0;
    metrics.offset += delta;
    scrollRef.current?.scrollTo({ y: metrics.offset, animated: false });
    return delta;
  }, []);
  const reorder = useCallback(
    (list: ReadonlyArray<Task>, from: number, to: number) => {
      for (const assignment of planTaskReorder(list, from, to)) {
        const task = list.find((candidate) => candidate.id === assignment.id);
        if (task !== undefined)
          void actions.patch(task, { orderKey: assignment.orderKey as never });
      }
    },
    [actions],
  );

  const dropTargets: TaskDropTargets = {
    hitTest: (x, y, lifted) => {
      if (view === "upcoming") {
        const { top, viewport, offset } = scrollMetrics.current;
        const date = dayDropTarget(dayFrames.current, x, y, lifted, {
          top,
          bottom: top + viewport,
          offset,
        });
        if (date !== null) return `${DAY_TARGET_PREFIX}${date}`;
      }
      for (const [target, frame] of chipFrames.current) {
        if (dropLabel(target as PlanTasksView, today) === null) continue;
        if (
          x >= frame.x - 6 &&
          x <= frame.x + frame.width + 6 &&
          y >= frame.y - 12 &&
          y <= frame.y + frame.height + 12
        ) {
          return target;
        }
      }
      return null;
    },
    onHover: setDropHover,
    autoScroll: view === "upcoming" ? autoScroll : undefined,
    onDrop: (task, target) => {
      if (target.startsWith(DAY_TARGET_PREFIX)) {
        const home = dayDropHome(task, target.slice(DAY_TARGET_PREFIX.length), today);
        if (home !== null) void moveTask(task, home);
        return;
      }
      const move =
        target === "today"
          ? ({ kind: "today" } as const)
          : target === "week" || target === "month" || target === "year"
            ? ({ kind: "commit", horizon: target } as const)
            : null;
      if (move !== null) void moveTask(task, homeForMove(move, task.home, today));
    },
  };

  const renderList = (
    list: ReadonlyArray<Task>,
    options?: {
      /** The list already names a period or backlog home. */
      hideHome?: boolean;
      /** Rows already sit under their day's label (Upcoming). */
      hideDay?: boolean;
      repeatsAsText?: boolean;
      reorderable?: boolean;
    },
  ) => (
    <ReorderableTaskRows
      tasks={list}
      enabled={options?.reorderable === true && !selecting}
      onReorder={reorder}
      onDragActiveChange={setDragActive}
      dropTargets={!wide || view === "upcoming" ? dropTargets : undefined}
      renderRow={(listed) => {
        // A lingering row is listed as open but renders the real, checked task.
        const task = taskById.get(listed.id) ?? listed;
        return (
          <PlanTaskRow
            task={task}
            state={taskAgentState(task, threads, lifecycleProjects)}
            context={context}
            onOpen={openTask}
            selecting={selecting}
            selected={selectedIds.has(task.id)}
            onToggleSelected={toggleSelected}
            hideHome={options?.hideHome}
            hideDay={options?.hideDay}
            repeatsAsText={options?.repeatsAsText}
            highlighted={highlightIds.has(task.id)}
          />
        );
      }}
    />
  );

  /** Completed tasks show under their list when the ... menu turns them on. */
  const renderCompleted = (completed: ReadonlyArray<Task>) => {
    const done = visible(completed).filter((task) => !lingering.has(task.id));
    return showCompleted && done.length > 0 ? (
      <View>
        <SectionLabel count={done.length}>Completed</SectionLabel>
        {renderList(done)}
      </View>
    ) : null;
  };

  const openQuickAdd = (horizon: "today" | TaskHorizon | "backlog", date?: string) =>
    navigation.navigate("TaskQuickAdd", {
      horizon,
      ...(date ? { date } : {}),
      ...(horizon === "backlog" &&
      (backlogFilter === "week" || backlogFilter === "month" || backlogFilter === "year")
        ? { backlog: backlogFilter }
        : {}),
      ...(projectFilter !== null && projectFilter !== "none" ? { projectId: projectFilter } : {}),
    });
  /** Quick add from the header defaults to the range you are on. */
  const quickAddHorizon: "today" | TaskHorizon | "backlog" =
    view === "week" || view === "month" || view === "year"
      ? view
      : view === "all"
        ? "backlog"
        : "today";

  const counts = taskCounts(tasks, today);
  const selectedTasks = tasks.filter((task) => selectedIds.has(task.id));

  let title: string;
  let subtitle: string | null = null;
  let content: ReactNode;
  /** What the ... menu's Completed counts for the range on screen. */
  let completedCount = 0;
  switch (view) {
    case "today": {
      title = formatTaskDayTitle(today);
      const open = visible(todayTasks(listTasks, today));
      // Tasks-Today: one flat list. Late tasks sit at the top with their date
      // in grey, then today's. By date, not status: a late row just checked
      // off keeps its place.
      const isLate = (task: Task) => task.home.kind === "date" && task.home.date < today;
      const ordered = [...open.filter(isLate), ...open.filter((task) => !isLate(task))];
      const proposals = visible(proposedTasksForView(tasks, "today", today));
      const done = visible(completedToday(tasks, today));
      completedCount = done.length;
      content = (
        <>
          {ordered.length > 0 ? <View>{renderList(ordered, { reorderable: true })}</View> : null}
          {open.length === 0 && proposals.length === 0 && tasks.length > 0 ? (
            <View className="items-center gap-1 pt-28">
              <Text className="pb-3 text-[17px] text-foreground-muted">
                Nothing on today's plate.
              </Text>
              <TextLink label="View upcoming tasks" onPress={() => setView("upcoming")} />
              <TextLink label="View all tasks" onPress={() => setView("all")} />
            </View>
          ) : null}
          <ProposedTasks
            tasks={proposals}
            projects={projects}
            today={today}
            actions={actions}
            highlightIds={highlightIds}
          />
          {renderCompleted(done)}
        </>
      );
      break;
    }
    case "week":
    case "month":
    case "year": {
      const horizon: TaskHorizon = view;
      const period = taskPeriodFor(horizon, today);
      title =
        horizon === "week"
          ? `Week of ${formatTaskShortDate(period.startsOn)}`
          : formatTaskPeriodTitle(horizon, period.startsOn);
      const committed = visible(committedTasks(listTasks, horizon, today));
      const backlog = backlogTasks(tasks, horizon).length;
      const intent = taskIntentFor(intents, horizon, today);
      const proposals = visible(proposedTasksForView(tasks, horizon, today));
      const done = committedTasks(tasks, horizon, today, "completed");
      completedCount = visible(done).length;
      // Tasks-Week: the dates, then the intent as plain text you tap to edit, then the list.
      content = (
        <>
          <View className="px-5">
            <Text className="text-detail text-settings-section-title">
              {formatTaskRange(period.startsOn, period.endsOn)}
            </Text>
            <IntentLine
              key={`${horizon}:${period.startsOn}:${intent?.text ?? ""}`}
              value={intent?.text ?? ""}
              placeholder={`Set this ${horizon}'s intent`}
              onCommit={(text) => void actions.setIntent(horizon, period.startsOn, text)}
            />
          </View>
          <ProposedTasks
            tasks={proposals}
            projects={projects}
            today={today}
            actions={actions}
            highlightIds={highlightIds}
          />
          {committed.length > 0 ? (
            <View>{renderList(committed, { hideHome: true, reorderable: true })}</View>
          ) : null}
          {renderCompleted(done)}
          {backlog > 0 ? (
            <TextLink
              label={`${horizon[0]!.toUpperCase()}${horizon.slice(1)} backlog · ${backlog}`}
              align="left"
              onPress={() => {
                setView("all");
                setBacklogFilter(horizon);
              }}
            />
          ) : null}
        </>
      );
      break;
    }
    case "upcoming": {
      title = "Upcoming";
      subtitle = "Next 7 days";
      const completedGroups = upcomingTasks(tasks, today, 7, "completed");
      const groups = upcomingTasks(listTasks, today).map((group, index) => ({
        ...group,
        done: completedGroups[index]?.tasks ?? [],
        tasks: visible(group.tasks),
        proposals: visible(proposedTasksOnDate(tasks, group.date)),
      }));
      completedCount = groups.reduce((sum, group) => sum + visible(group.done).length, 0);
      content = (
        <>
          {groups.map((group) => (
            <DayDropZone
              key={group.date}
              date={group.date}
              title={
                taskDaysBetween(today, group.date) === 1
                  ? "Tomorrow"
                  : formatTaskWeekday(group.date)
              }
              weekday={formatTaskWeekday(group.date)}
              shortDate={formatTaskShortDate(group.date)}
              hovering={dropHover === `${DAY_TARGET_PREFIX}${group.date}`}
              lifted={liftedDate === group.date}
              dragging={reordering}
              refs={dayRefs.current}
              onMeasure={measureDays}
            >
              <ProposedTasks
                tasks={group.proposals}
                projects={projects}
                today={today}
                actions={actions}
                highlightIds={highlightIds}
                inline
              />
              {renderList(group.tasks, { reorderable: true, hideDay: true })}
              {renderCompleted(group.done)}
            </DayDropZone>
          ))}
        </>
      );
      break;
    }
    case "all": {
      title = "All tasks";
      const result = allTasks(visible(listTasks), backlogFilter);
      const proposals = visible(proposedTasksForView(tasks, "all", today, backlogFilter));
      completedCount = allTasks(visible(tasks), "completed").completed;
      const narrowed = backlogFilter !== "all" && backlogFilter !== "completed";
      content =
        backlogFilter === "completed" ? (
          <View>
            <SectionLabel count={result.done.length}>Completed</SectionLabel>
            {result.done.length > 0 ? (
              renderList(result.done)
            ) : (
              <Text className="px-5 pt-2 text-[15px] text-foreground-muted">
                Nothing completed yet.
              </Text>
            )}
          </View>
        ) : (
          <>
            {narrowed ? (
              <TextLink
                label="Show all tasks"
                align="left"
                onPress={() => setBacklogFilter("all")}
              />
            ) : null}
            <ProposedTasks
              showHome
              tasks={proposals}
              projects={projects}
              today={today}
              actions={actions}
              highlightIds={highlightIds}
            />
            {allTasksSections(result.open, result.recurring, today).map((section) => (
              <View key={section.key}>
                <SectionLabel count={section.tasks.length}>{section.label}</SectionLabel>
                {renderList(section.tasks, {
                  hideHome: true,
                  repeatsAsText: section.repeats,
                  // Rows of one home share an order; Scheduled spans days.
                  reorderable: section.label !== "Scheduled",
                })}
              </View>
            ))}
          </>
        );
      break;
    }
  }

  const filterLabel =
    projectFilter === null
      ? "All projects"
      : projectFilter === "none"
        ? "No project"
        : (projects.find((project) => project.id === projectFilter)?.title ?? "All projects");
  const completedShown = view === "all" ? backlogFilter === "completed" : showCompleted;

  const header = selecting ? (
    <View className="min-h-11 flex-row items-center px-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Cancel selection"
        onPress={() => {
          setSelecting(false);
          setSelectedIds(new Set());
        }}
        className="min-h-11 justify-center px-2"
      >
        <Text className="text-[17px] text-foreground">Cancel</Text>
      </Pressable>
      <Text className="ml-auto px-2 text-[17px] font-t3-bold text-foreground">
        {selectedIds.size} selected
      </Text>
    </View>
  ) : (
    // Tasks-Today: the title centered on one 44pt round button, 16pt from the
    // edge. The dots tab goes back to the Main screen, so there is no back button.
    <PhoneHeader
      title={wide ? undefined : "Tasks"}
      left={
        usesSplitView ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              workspace.panes.primarySidebarVisible ? "Hide thread sidebar" : "Show thread sidebar"
            }
            onPress={workspace.togglePrimarySidebar}
            className="size-11 items-center justify-center"
          >
            <SymbolView
              name="sidebar.left"
              size={19}
              tintColorClassName="accent-foreground"
              type="monochrome"
            />
          </Pressable>
        ) : undefined
      }
      right={
        <ControlPillMenu
          title="Tasks"
          actions={[
            { id: "select", title: "Select", image: "checkmark.circle" },
            {
              id: "project",
              title: "Project",
              subtitle: filterLabel,
              image: "folder",
              subactions: [
                {
                  id: "project:all",
                  title: "All projects",
                  state: projectFilter === null ? ("on" as const) : ("off" as const),
                },
                ...selectTaskProjectOptions(projects).map((project) => ({
                  id: `project:${project.id}`,
                  title: project.title,
                  state: projectFilter === project.id ? ("on" as const) : ("off" as const),
                })),
                {
                  id: "project:none",
                  title: "No project",
                  state: projectFilter === "none" ? ("on" as const) : ("off" as const),
                },
              ],
            },
            {
              id: "completed",
              title: "Completed",
              subtitle: String(completedCount),
              image: "checkmark",
              state: completedShown ? ("on" as const) : ("off" as const),
            },
            { id: "add-task", title: "Add a task", image: "plus" },
          ]}
          onPressAction={({ nativeEvent }) => {
            const event = nativeEvent.event;
            if (event === "add-task") openQuickAdd(quickAddHorizon);
            else if (event === "select") {
              setSelecting(true);
              setSelectedIds(new Set());
            } else if (event === "completed") {
              if (view === "all") setBacklogFilter(completedShown ? "all" : "completed");
              else toggleCompleted();
            } else if (event.startsWith("project:")) {
              const id = event.slice("project:".length);
              setProjectFilter(id === "all" ? null : id);
            }
          }}
        >
          <View
            accessible
            accessibilityRole="button"
            accessibilityLabel={`Select, filter and completed. ${filterLabel}`}
          >
            <GlassRoundButton label="Select, filter and completed">
              <SymbolView
                name={symbol("ellipsis", "more_vert")}
                size={20}
                tintColorClassName="accent-foreground"
                type="monochrome"
              />
            </GlassRoundButton>
            {projectFilter !== null ? (
              <View
                pointerEvents="none"
                className="absolute right-0.5 top-0.5 size-2.5 rounded-full bg-foreground"
              />
            ) : null}
          </View>
        </ControlPillMenu>
      }
    />
  );

  const heading = (
    <View className="px-5 pb-1 pt-2.5">
      <View className="flex-row items-center">
        <Text
          className="flex-1 text-[28px] leading-[34px] tracking-[-0.56px] font-t3-semibold text-foreground"
          accessibilityRole="header"
        >
          {title}
        </Text>
      </View>
      {subtitle !== null ? (
        <Text className="text-[16px] text-foreground-muted">{subtitle}</Text>
      ) : null}
    </View>
  );

  // iPhone: the tab bar sits under Tasks (Main screen stays lit and goes back to
  // it), with the Add a task pill above it. iPad keeps its sidebar.
  const tabs = isIPhone && !wide && !usesSplitView && !selecting;
  const showAddPill = !selecting && available;
  const addPillBottom = tabs
    ? tabBarInset + PHONE_TAB_BAR_PILL_GAP
    : Math.max(insets.bottom, 12) + 8;

  const main = (
    <View className="flex-1">
      <ScrollView
        ref={scrollRef}
        automaticallyAdjustKeyboardInsets={Platform.OS === "ios" && !Platform.isPad}
        scrollEnabled={!reordering}
        onScroll={(event) => {
          scrollMetrics.current.offset = event.nativeEvent.contentOffset.y;
        }}
        onContentSizeChange={(_width, height) => {
          scrollMetrics.current.content = height - chromeHeight;
        }}
        onLayout={measureScroll}
        scrollEventThrottle={16}
        refreshControl={
          selecting ? undefined : (
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void refresh()}
              progressViewOffset={chromeHeight}
            />
          )
        }
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{
          // Parts-Spec: 22pt between sections; the bottom clears the add pill.
          gap: 22,
          paddingTop: chromeHeight + 12,
          paddingBottom: showAddPill
            ? addPillBottom + HOME_SEARCH_PILL_HEIGHT + 24
            : insets.bottom + (selecting ? 72 : 48),
          maxWidth: wide ? 640 : undefined,
          width: "100%",
          alignSelf: "center",
        }}
      >
        {wide ? heading : null}
        {!available ? (
          <View className="items-center gap-1 px-6 pt-24">
            <Text className="text-center text-[17px] text-foreground-muted">
              Sign in to sync tasks
            </Text>
            <Text className="text-center text-[14px] text-foreground-tertiary">
              Control Plane account
            </Text>
          </View>
        ) : (
          content
        )}
      </ScrollView>
      {selecting ? (
        <SelectionBar
          count={selectedIds.size}
          bottomInset={insets.bottom}
          projects={projects}
          selectedTasks={selectedTasks}
          onMove={() => navigation.navigate("TaskMove", { taskIds: [...selectedIds].join(",") })}
          onHandToAssistant={() => {
            void handToAssistant(selectedTasks);
            setSelecting(false);
            setSelectedIds(new Set());
          }}
          onDelete={() => {
            for (const task of selectedTasks) void actions.delete(task);
            setSelecting(false);
            setSelectedIds(new Set());
          }}
        />
      ) : null}
      {showAddPill ? (
        <>
          {/* Tasks-Today: page color behind the pill and the tabs, nothing shows through. */}
          {tabs ? (
            <PhoneBottomBand pillBottom={addPillBottom} pillHeight={HOME_SEARCH_PILL_HEIGHT} />
          ) : null}
          <TasksAddPill
            bottom={addPillBottom}
            onPress={() => openQuickAdd(quickAddHorizon)}
            {...(askAssistant.available
              ? {
                  onAsk: () =>
                    setAsking({
                      kind: "view",
                      label: RANGES.find((range) => range.view === view)?.label ?? "Today",
                    }),
                }
              : {})}
          />
        </>
      ) : null}
      {tabs ? <PhoneTabBar current="main" onMainRoot={false} /> : null}
      {askSession !== null && !selecting ? (
        <AskAssistantSheet
          key={askSession.messageId}
          session={askSession}
          tasks={storeTasks}
          actions={actions}
          bottomInset={insets.bottom}
          onOpenChat={() => {
            const params = {
              environmentId: String(askSession.environmentId),
              threadId: String(askSession.threadId),
            };
            if (usesSplitView) navigation.navigate("Thread", params);
            else navigation.dispatch(StackActions.push("Thread", params));
          }}
          onAskAgain={() => setAsking(askSession.context)}
        />
      ) : null}
      {asking !== undefined ? (
        <AskAssistantComposer
          context={asking}
          onClose={() => setAsking(undefined)}
          onSend={askAssistant.send}
        />
      ) : null}
      <UndoBanner
        notice={undo.notice}
        onDismiss={undo.dismiss}
        bottomOffset={showAddPill ? addPillBottom + HOME_SEARCH_PILL_HEIGHT - insets.bottom : 0}
      />
    </View>
  );

  if (wide) {
    return (
      <View
        className="flex-1 bg-screen"
        style={{ paddingTop: insets.top }}
        onLayout={(event) => setPaneWidth(event.nativeEvent.layout.width)}
      >
        {header}
        <View className="flex-1 flex-row">
          <ViewsColumn view={view} counts={counts} onSelect={setView} />
          {main}
        </View>
      </View>
    );
  }

  // Phone: the list runs under the header and range chips. PhoneTopBand keeps
  // the page color solid to the middle of the chips (the Tasks-Today board's
  // band) and fades the list out below them; no opaque header, no line.
  const chipsMiddle = chromeHeight - CHIPS_PADDING_BOTTOM - CHIPS_HEIGHT / 2;
  const bandHeaderHeight = selecting
    ? chromeHeight
    : insets.top + 2 * Math.max(chipsMiddle - insets.top, 0);
  return (
    <View
      className="flex-1 bg-screen"
      onLayout={(event) => setPaneWidth(event.nativeEvent.layout.width)}
    >
      {main}
      {chromeHeight > 0 ? <PhoneTopBand headerHeight={bandHeaderHeight} /> : null}
      <View
        pointerEvents="box-none"
        // Without native glass PhoneTopBand draws nothing, so the chrome keeps its own page color.
        className={cn("absolute inset-x-0 top-0", !NATIVE_LIQUID_GLASS_SUPPORTED && "bg-screen")}
        style={{ paddingTop: usesSplitView ? insets.top : Math.max(54, insets.top) }}
        onLayout={(event) => setChromeHeight(event.nativeEvent.layout.height)}
      >
        {header}
        {!selecting ? (
          <RangeChips
            view={view}
            counts={counts}
            dropHover={dropHover}
            dropLabelFor={(target) => dropLabel(target, today)}
            frames={chipFrames.current}
            onSelect={(next) => {
              setView(next);
              if (next !== "all") setBacklogFilter("all");
            }}
          />
        ) : null}
      </View>
    </View>
  );
}

const CHIPS_HEIGHT = 36;
const CHIPS_PADDING_BOTTOM = 8;

function TextLink(props: {
  readonly label: string;
  readonly onPress: () => void;
  readonly align?: "left" | "center";
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      className={cn("min-h-11 justify-center", props.align === "left" ? "px-9 pt-2" : "px-4")}
    >
      <Text className="text-[15px] text-foreground-muted">{props.label}</Text>
    </Pressable>
  );
}

function IntentLine(props: {
  readonly value: string;
  readonly placeholder: string;
  readonly onCommit: (text: string) => void;
}) {
  const [value, setValue] = useState(props.value);
  return (
    <AppTextInput
      accessibilityLabel={props.placeholder}
      style={BARE_INPUT_STYLE}
      className="mt-1.5 min-h-0 rounded-none border-0 bg-transparent p-0 text-[20px] leading-[28px] font-t3-medium text-foreground"
      placeholder={props.placeholder}
      value={value}
      maxLength={TASK_INTENT_MAX}
      multiline
      submitBehavior="blurAndSubmit"
      onChangeText={setValue}
      onBlur={() => {
        if (value.trim() !== props.value.trim()) props.onCommit(value.trim());
      }}
    />
  );
}

/**
 * One day of Upcoming (Tasks-Upcoming): "Tomorrow" or the weekday, its date
 * at the right, then its tasks. Every day shows, empty or not, so any day can
 * take a drop. While a lifted task from another day hovers it, a dashed
 * outline and a "Move to {day}" label show where it will land.
 */
function DayDropZone(props: {
  readonly date: string;
  readonly title: string;
  /** "Tuesday": the drop label stays short enough for the header. */
  readonly weekday: string;
  readonly shortDate: string;
  readonly hovering: boolean;
  /** A row of this day is lifted: stack above the other days. */
  readonly lifted: boolean;
  /** Any row is lifted: the section must not clip a row passing over it. */
  readonly dragging: boolean;
  readonly refs: Map<string, View | null>;
  readonly onMeasure: () => void;
  readonly children: ReactNode;
}) {
  const palette = useTaskPalette();
  return (
    <View
      ref={(node) => {
        props.refs.set(props.date, node);
      }}
      // Never let Fabric flatten this view: overflow flips while a row is
      // lifted, and a flattened section re-parents the row mid-gesture, which
      // cancels the drag on iOS (the #110 bug).
      collapsable={false}
      onLayout={props.onMeasure}
      accessibilityLabel={props.hovering ? `Move to ${props.weekday}` : undefined}
      className="mx-2 rounded-2xl"
      style={{
        zIndex: props.lifted ? 50 : 0,
        overflow: props.dragging ? "visible" : "hidden",
        borderWidth: 1.5,
        borderStyle: props.hovering ? "dashed" : "solid",
        borderColor: props.hovering ? palette.accent : "transparent",
      }}
    >
      {props.hovering ? (
        <View
          pointerEvents="none"
          className="absolute inset-0 rounded-2xl"
          style={{ backgroundColor: palette.accent, opacity: 0.07 }}
        />
      ) : null}
      <View className="-mx-2">
        <SectionLabel
          trailing={
            props.hovering ? (
              <View
                className="rounded-full px-2.5 py-1"
                style={{ backgroundColor: palette.accent }}
              >
                <Text
                  className="text-[12px] font-t3-medium"
                  style={{ color: palette.accentForeground }}
                >
                  {`Move to ${props.weekday}`}
                </Text>
              </View>
            ) : (
              <Text className="text-detail text-foreground-muted">{props.shortDate}</Text>
            )
          }
        >
          {props.title}
        </SectionLabel>
        {props.children}
      </View>
    </View>
  );
}

/**
 * The range switcher, the same six ranges as desktop. Today through Year are
 * drop targets: long-press a task, drag it onto a chip, and it moves there.
 */
function RangeChips(props: {
  readonly view: PlanTasksView;
  readonly counts: ReturnType<typeof taskCounts>;
  readonly dropHover: string | null;
  readonly dropLabelFor: (view: PlanTasksView) => string | null;
  readonly frames: Map<string, { x: number; y: number; width: number; height: number }>;
  readonly onSelect: (view: PlanTasksView) => void;
}) {
  const palette = useTaskPalette();
  const refs = useRef(new Map<string, View | null>());
  const measure = () => {
    for (const [view, node] of refs.current) {
      node?.measureInWindow((x, y, width, height) => {
        props.frames.set(view, { x, y, width, height });
      });
    }
  };
  // Today through Year carry their open counts; Upcoming stays quiet.
  const countFor = (view: PlanTasksView) =>
    view === "today" || view === "week" || view === "month" || view === "year"
      ? props.counts[view]
      : 0;
  const hoverLabel =
    props.dropHover === null ? null : props.dropLabelFor(props.dropHover as PlanTasksView);
  const hoverFrame = props.dropHover === null ? undefined : props.frames.get(props.dropHover);
  return (
    <View style={{ zIndex: 20 }}>
      <ScrollView
        horizontal
        accessibilityRole="tablist"
        showsHorizontalScrollIndicator={false}
        onScroll={measure}
        scrollEventThrottle={64}
        onLayout={measure}
        contentContainerStyle={{
          gap: 2,
          paddingHorizontal: 16,
          paddingTop: 16,
          paddingBottom: CHIPS_PADDING_BOTTOM,
        }}
      >
        {RANGES.map((range) => {
          const active = props.view === range.view;
          const count = countFor(range.view);
          const hovering = props.dropHover === range.view;
          return (
            <Pressable
              key={range.view}
              ref={(node) => {
                refs.current.set(range.view, node);
              }}
              onLayout={measure}
              className={active ? "bg-thread-selected" : "bg-transparent"}
              hitSlop={{ top: 4, bottom: 4 }}
              accessibilityRole="tab"
              accessibilityLabel={count > 0 ? `${range.label}, ${count}` : range.label}
              accessibilityState={{ selected: active }}
              onPress={() => props.onSelect(range.view)}
              style={({ pressed }) => ({
                opacity: pressed ? 0.7 : 1,
                // Tasks-Today chips: 36pt, 14pt padding when on, 10 when off.
                height: CHIPS_HEIGHT,
                paddingHorizontal: active ? 14 : 10,
                borderRadius: 18,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                borderWidth: hovering ? 1 : 0,
                borderStyle: hovering ? "dashed" : "solid",
                borderColor: hovering ? palette.accent : "transparent",
              })}
            >
              <Text
                className={cn(
                  "text-[16px]",
                  active ? "text-foreground" : "text-foreground-secondary",
                )}
              >
                {range.label}
              </Text>
              {count > 0 ? (
                <Text
                  className={cn(
                    "text-[16px] tabular-nums",
                    active ? "text-foreground-secondary" : "text-foreground-muted",
                  )}
                >
                  {count}
                </Text>
              ) : null}
            </Pressable>
          );
        })}
      </ScrollView>
      {hoverLabel !== null && hoverFrame !== undefined ? (
        <View
          pointerEvents="none"
          className="absolute rounded-lg px-2.5 py-1.5"
          style={{
            top: 60,
            left: Math.max(8, hoverFrame.x - 24),
            backgroundColor: palette.selectedChip,
          }}
        >
          <Text className="text-[13px]" style={{ color: palette.selectedChipForeground }}>
            {hoverLabel}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function ViewsColumn(props: {
  readonly view: PlanTasksView;
  readonly counts: ReturnType<typeof taskCounts>;
  readonly onSelect: (view: PlanTasksView) => void;
}) {
  const entries: ReadonlyArray<{
    readonly view: PlanTasksView;
    readonly label: string;
    readonly count?: number;
  }> = [
    { view: "today", label: "Today", count: props.counts.today },
    { view: "week", label: "Week", count: props.counts.week },
    { view: "month", label: "Month", count: props.counts.month },
    { view: "year", label: "Year", count: props.counts.year },
  ];
  const item = (entry: { view: PlanTasksView; label: string; count?: number }) => {
    const active = props.view === entry.view;
    return (
      <Pressable
        key={entry.view}
        accessibilityRole="button"
        accessibilityLabel={entry.count ? `${entry.label}, ${entry.count}` : entry.label}
        accessibilityState={{ selected: active }}
        onPress={() => props.onSelect(entry.view)}
        className={cn("min-h-11 flex-row items-center rounded-xl px-3.5", active && "bg-secondary")}
      >
        <Text className={cn("flex-1 text-[17px] text-foreground", active && "font-t3-bold")}>
          {entry.label}
        </Text>
        {entry.count ? (
          <Text className="text-[15px] tabular-nums text-foreground-muted">{entry.count}</Text>
        ) : null}
      </Pressable>
    );
  };
  return (
    <View className="w-[248px] gap-1 border-r border-border px-3 pt-4">
      {entries.map(item)}
      <View className="mx-3 my-2 h-px bg-border" />
      {item({ view: "upcoming", label: "Upcoming" })}
      {item({ view: "all", label: "All tasks" })}
    </View>
  );
}

function SelectionBar(props: {
  readonly count: number;
  readonly bottomInset: number;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly selectedTasks: ReadonlyArray<Task>;
  readonly onMove: () => void;
  readonly onHandToAssistant: () => void;
  readonly onDelete: () => void;
}) {
  const palette = useTaskPalette();
  const hasAssistant = findGlobalAssistantProject(props.projects) !== undefined;
  const disabled = props.count === 0;
  return (
    <View
      className="absolute inset-x-0 bottom-0 flex-row items-center gap-2 border-t border-border bg-screen px-4 pt-3"
      style={{ paddingBottom: Math.max(props.bottomInset, 12) }}
    >
      <BarButton label="Move" icon="calendar" disabled={disabled} onPress={props.onMove} />
      {hasAssistant ? (
        <BarButton
          label="Hand to Assistant"
          leading={<AssistantMark size={15} />}
          disabled={disabled}
          onPress={props.onHandToAssistant}
        />
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Delete ${props.count}`}
        disabled={disabled}
        onPress={props.onDelete}
        className="ml-auto min-h-11 justify-center px-2"
        style={{ opacity: disabled ? 0.4 : 1 }}
      >
        <Text className="text-[17px] font-t3-medium" style={{ color: palette.accent }}>
          Delete {props.count}
        </Text>
      </Pressable>
    </View>
  );
}

function BarButton(props: {
  readonly label: string;
  readonly icon?: Parameters<typeof symbol>[0];
  readonly leading?: ReactNode;
  readonly disabled?: boolean;
  readonly onPress?: () => void;
}) {
  const palette = useTaskPalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => ({
        opacity: props.disabled ? 0.4 : pressed ? 0.7 : 1,
        minHeight: 44,
        paddingHorizontal: 16,
        borderRadius: 22,
        flexDirection: "row",
        alignItems: "center",
        gap: 7,
        backgroundColor: palette.chip,
      })}
    >
      {props.leading}
      {props.icon !== undefined ? (
        <SymbolView
          name={symbol(props.icon, "build")}
          size={15}
          tintColorClassName="accent-foreground"
          type="monochrome"
        />
      ) : null}
      <Text className="text-[16px] font-t3-medium text-foreground">{props.label}</Text>
    </Pressable>
  );
}
