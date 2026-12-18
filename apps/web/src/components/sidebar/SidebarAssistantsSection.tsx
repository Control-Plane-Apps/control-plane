import { SidebarFinishedDot, SidebarWorkingDot } from "./SidebarWorkingDot";
import { useShallow } from "zustand/react/shallow";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  sectionAssistantAgents,
  type AssistantAgentSections,
  type AssistantEntry,
} from "@t3tools/client-runtime/state/assistants";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  countStatusesNeedingUser,
  type EnvironmentId,
  type ScopedProjectRef,
  type ServerConfig,
} from "@t3tools/contracts";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ChevronRightIcon, PlusIcon } from "~/icons";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";

import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import {
  resolveSectionExpanded,
  SIDEBAR_ASSISTANTS_SECTION_KEY,
  useUiStateStore,
} from "../../uiStateStore";
import {
  resolveSidebarTitleState,
  rollupSidebarTitleState,
} from "@t3tools/client-runtime/state/thread-status";
import { useAssistantProjectMenu } from "../assistants/useAssistantActions";
import { ProjectMark } from "../ProjectMark";
import { animateSidebarLayoutChanges, type SidebarSection } from "../Sidebar.logic";
import {
  assistantExpansionKey,
  isAssistantExpanded,
  orderAssistantModels,
  visibleAssistantAgentRows,
} from "./sidebarAssistants.logic";

// Fork-owned. The sidebar's Projects section: one row per Project, which is
// its coordinator, with the agents nested under it.

export interface SidebarAssistantModel {
  readonly entry: AssistantEntry<EnvironmentProject, EnvironmentThreadShell>;
  /** `assistantExpansionKey` of the Project. */
  readonly key: string;
  readonly coordinator: EnvironmentThreadShell | null;
  /** Scoped key of the coordinator thread, known even before its shell arrives. */
  readonly coordinatorKey: string;
  readonly agentKeys: ReadonlySet<string>;
  readonly sections: AssistantAgentSections<EnvironmentThreadShell>;
}

// Without Projects the section's state keeps one identity, so the sidebar's
// memos that read it do not rerun on every clock tick.
const EMPTY_MODELS: readonly SidebarAssistantModel[] = [];

/**
 * The Projects section's state: one model per Project with its agents
 * sectioned like threads (snoozed, settled, standing, active), plus the
 * section and per-Project expansion that jump order and rendering share.
 */
export function useSidebarAssistants(input: {
  readonly entries: readonly AssistantEntry<EnvironmentProject, EnvironmentThreadShell>[];
  readonly serverConfigs: ReadonlyMap<EnvironmentId, ServerConfig>;
  readonly environments: readonly Pick<EnvironmentPresentation, "connection" | "serverConfig">[];
  /** The sidebar's snooze clocks: sections are recomputed when either ticks. */
  readonly nowMinute: string;
  readonly snoozeWakeTick: number;
}) {
  const { entries, serverConfigs, nowMinute, snoozeWakeTick } = input;
  const assistantOrder = useUiStateStore((state) => state.assistantOrder);
  const unorderedModels = useMemo((): readonly SidebarAssistantModel[] => {
    void nowMinute;
    void snoozeWakeTick;
    if (entries.length === 0) return EMPTY_MODELS;
    // Snooze wakes are second-precise, like the Tasks classification.
    const now = new Date().toISOString();
    return entries.flatMap((entry) => {
      const { project } = entry;
      const coordinatorThreadId = project.assistant?.coordinatorThreadId;
      if (coordinatorThreadId === undefined) return [];
      const capabilities = serverConfigs.get(project.environmentId)?.environment.capabilities;
      return [
        {
          entry,
          key: assistantExpansionKey(project.environmentId, project.id),
          coordinator: entry.coordinator,
          coordinatorKey: scopedThreadKey(
            scopeThreadRef(project.environmentId, coordinatorThreadId),
          ),
          agentKeys: new Set(
            entry.agents.map((agent) =>
              scopedThreadKey(scopeThreadRef(agent.environmentId, agent.id)),
            ),
          ),
          sections: sectionAssistantAgents(entry.agents, {
            now,
            supportsSnooze: capabilities?.threadSnooze === true,
            supportsSettlement: capabilities?.threadSettlement === true,
          }),
        },
      ];
    });
  }, [entries, nowMinute, serverConfigs, snoozeWakeTick]);
  const models = useMemo(
    () => orderAssistantModels(unorderedModels, assistantOrder),
    [assistantOrder, unorderedModels],
  );
  const coordinatorKeys = useMemo(
    () => new Set(models.map((model) => model.coordinatorKey)),
    [models],
  );
  const canCreate = input.environments.some(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.assistants === true,
  );
  // Projects already in the shell stay listed while their environment reconnects.
  const visible = canCreate || models.length > 0;
  const sectionExpanded = useUiStateStore((state) =>
    resolveSectionExpanded(state.projectExpandedById, [SIDEBAR_ASSISTANTS_SECTION_KEY]),
  );
  const setProjectExpanded = useUiStateStore((state) => state.setProjectExpanded);
  const toggleSection = useCallback(
    () => setProjectExpanded(SIDEBAR_ASSISTANTS_SECTION_KEY, !sectionExpanded),
    [sectionExpanded, setProjectExpanded],
  );
  // One joined string, so toggling a Tasks folder does not re-render the sidebar.
  const expandedKeyList = useUiStateStore((state) =>
    models
      .filter((model) => isAssistantExpanded(state.projectExpandedById, model.key))
      .map((model) => model.key)
      .join("\0"),
  );
  const expandedKeys = useMemo(
    () => new Set(expandedKeyList.length === 0 ? [] : expandedKeyList.split("\0")),
    [expandedKeyList],
  );
  return {
    models,
    coordinatorKeys,
    canCreate,
    visible,
    sectionExpanded,
    toggleSection,
    expandedKeys,
  };
}

export function SidebarAssistantsSection(props: {
  readonly models: readonly SidebarAssistantModel[];
  readonly snapshotByKey: ReadonlyMap<string, SidebarProjectSnapshot>;
  /** From `useSidebarAssistants`, so rows and jump order agree. */
  readonly expandedKeys: ReadonlySet<string>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly routeThreadKey: string | null;
  readonly routeDraft: {
    readonly environmentId: string;
    readonly projectId: string;
  } | null;
  readonly onNewThread: (project: EnvironmentProject) => void;
  readonly onOpenCoordinator: (project: EnvironmentProject) => void;
  /** `useAssistantActions().rename`, shared with the sidebar's instance. */
  readonly onRenameProject: (projectRef: ScopedProjectRef, title: string) => unknown;
  readonly renderJumpHint: (coordinatorKey: string) => ReactNode;
  readonly renderDrafts: (snapshot: SidebarProjectSnapshot) => ReactNode;
  readonly renderThreadRow: (thread: EnvironmentThreadShell, section: SidebarSection) => ReactNode;
  /** Rows are draggable (the sidebar's DndContext owns the drag). */
  readonly sortable: boolean;
  /** True once after a drag, so the click that ends it does not open the Project. */
  readonly consumeDragSuppression: () => boolean;
  /** Alt+Arrow on a focused row: move it one place. */
  readonly onMove: (key: string, direction: -1 | 1) => void;
}) {
  const setProjectExpanded = useUiStateStore((state) => state.setProjectExpanded);
  const openProjectMenu = useAssistantProjectMenu();
  const [renamingKey, setRenamingKey] = useState<string | null>(null);

  const { onRenameProject } = props;
  const handleRename = useCallback(
    (project: EnvironmentProject, title: string) => {
      setRenamingKey(null);
      void onRenameProject(scopeProjectRef(project.environmentId, project.id), title);
    },
    [onRenameProject],
  );
  const handleContextMenu = useCallback(
    (model: SidebarAssistantModel, position: { x: number; y: number }) => {
      void openProjectMenu({
        project: model.entry.project,
        position,
        onRename: () => setRenamingKey(model.key),
      });
    },
    [openProjectMenu],
  );

  return (
    <>
      {props.models.map((model) => {
        const { project } = model.entry;
        const routeDraft = props.routeDraft;
        return (
          <SidebarAssistantRow
            key={model.key}
            model={model}
            snapshot={props.snapshotByKey.get(model.entry.projectKey) ?? null}
            expanded={props.expandedKeys.has(model.key)}
            environmentLabel={
              project.environmentId === props.primaryEnvironmentId
                ? null
                : (props.snapshotByKey.get(model.entry.projectKey)?.memberProjects[0]
                    ?.environmentLabel ?? null)
            }
            isActive={props.routeThreadKey === model.coordinatorKey}
            containsRoute={
              (props.routeThreadKey !== null && model.agentKeys.has(props.routeThreadKey)) ||
              (routeDraft !== null &&
                routeDraft.environmentId === project.environmentId &&
                routeDraft.projectId === project.id)
            }
            routeThreadKey={props.routeThreadKey}
            isRenaming={renamingKey === model.key}
            jumpHint={props.renderJumpHint(model.coordinatorKey)}
            onNewThread={props.onNewThread}
            onOpen={props.onOpenCoordinator}
            onContextMenu={handleContextMenu}
            onSetExpanded={setProjectExpanded}
            onRename={handleRename}
            onCancelRename={() => setRenamingKey(null)}
            renderDrafts={props.renderDrafts}
            renderThreadRow={props.renderThreadRow}
            sortable={props.sortable && props.models.length > 1}
            consumeDragSuppression={props.consumeDragSuppression}
            onMove={props.onMove}
          />
        );
      })}
    </>
  );
}

function SidebarAssistantRow(props: {
  readonly model: SidebarAssistantModel;
  readonly snapshot: SidebarProjectSnapshot | null;
  readonly expanded: boolean;
  readonly environmentLabel: string | null;
  readonly isActive: boolean;
  readonly containsRoute: boolean;
  readonly routeThreadKey: string | null;
  readonly isRenaming: boolean;
  readonly jumpHint: ReactNode;
  readonly onNewThread: (project: EnvironmentProject) => void;
  readonly onOpen: (project: EnvironmentProject) => void;
  readonly onContextMenu: (
    model: SidebarAssistantModel,
    position: { x: number; y: number },
  ) => void;
  readonly onSetExpanded: (key: string, expanded: boolean) => void;
  readonly onRename: (project: EnvironmentProject, title: string) => void;
  readonly onCancelRename: () => void;
  readonly renderDrafts: (snapshot: SidebarProjectSnapshot) => ReactNode;
  readonly renderThreadRow: (thread: EnvironmentThreadShell, section: SidebarSection) => ReactNode;
  readonly sortable: boolean;
  readonly consumeDragSuppression: () => boolean;
  readonly onMove: (key: string, direction: -1 | 1) => void;
}) {
  const { model, expanded, onSetExpanded } = props;
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: model.key,
    disabled: !props.sortable || props.isRenaming,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  const { project } = model.entry;
  const needsYouCount = countStatusesNeedingUser(project.assistant?.statuses);
  const { titleState, hasWorking } = useUiStateStore(
    useShallow((state) => {
      if (expanded) return { titleState: undefined, hasWorking: false };
      const threads = [...model.sections.standing, ...model.sections.active];
      if (model.coordinator) threads.push(model.coordinator);
      const threadState = (thread: EnvironmentThreadShell) => {
        const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        return resolveSidebarTitleState(
          thread,
          state.threadLastVisitedAtById[key],
          key === props.routeThreadKey,
          project,
        );
      };
      const states = threads.map(threadState);
      return {
        titleState: rollupSidebarTitleState(states),
        hasWorking:
          states.includes("working") ||
          [...model.sections.snoozed, ...model.sections.settled].some(
            (thread) => threadState(thread) === "working",
          ),
      };
    }),
  );
  // Each Project's agents sort in their own context, so a drag never shifts
  // another Project's rows. The sidebar's collision detection keeps the drop
  // inside the dragged agent's block.
  const agentSortableIds = useMemo(
    () =>
      [...model.sections.standing, ...model.sections.active]
        .filter((agent) => !agent.remoteAgent)
        .map((agent) => scopedThreadKey(scopeThreadRef(agent.environmentId, agent.id))),
    [model.sections.active, model.sections.standing],
  );

  // Opening an agent (or a draft in the Project) reveals it, like a Tasks
  // folder does; opening the coordinator leaves the agents as they are.
  const containedRouteRef = useRef(false);
  useEffect(() => {
    if (props.containsRoute && !containedRouteRef.current && !expanded) {
      onSetExpanded(model.key, true);
    }
    containedRouteRef.current = props.containsRoute;
  }, [expanded, model.key, onSetExpanded, props.containsRoute]);

  const handleClick = (event: ReactMouseEvent) => {
    if (props.consumeDragSuppression()) return;
    if ((event.target as HTMLElement).closest("button, input")) return;
    props.onOpen(project);
  };
  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    if (props.sortable && event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      props.onMove(model.key, event.key === "ArrowUp" ? -1 : 1);
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    props.onOpen(project);
  };

  // Only an open one-off agent stays listed here after settlement.
  const { rows } = expanded
    ? visibleAssistantAgentRows(model.sections, {
        settledCount: 0,
        routeThreadKey: props.routeThreadKey,
      })
    : { rows: [] };

  const projectLabel = (
    <span
      className="workbench-sidebar-project-title min-w-0 flex-1 truncate"
      data-state={titleState}
    >
      {project.title}
    </span>
  );

  return (
    <li
      ref={setNodeRef}
      className={cn("list-none", isDragging && "z-20 opacity-80")}
      data-testid="sidebar-assistant"
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      <div
        {...(props.sortable ? listeners : undefined)}
        role="button"
        tabIndex={0}
        aria-current={props.isActive ? "page" : undefined}
        aria-label={`Open ${project.title}`}
        aria-description={props.environmentLabel ?? undefined}
        aria-keyshortcuts={props.sortable ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
        className={cn(
          "group/assistant relative flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[var(--r-row)] pl-2.5 pr-[var(--sidebar-row-content-inset)] text-left workbench-sidebar-row-type leading-tight text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-ring",
          props.isActive || (!expanded && props.containsRoute)
            ? "bg-sidebar-row-active"
            : "hover:bg-sidebar-row-hover",
        )}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(model, { x: event.clientX, y: event.clientY });
        }}
      >
        <button
          type="button"
          data-testid="sidebar-assistant-toggle"
          aria-expanded={expanded}
          aria-label={`${expanded ? "Hide" : "Show"} agents in ${project.title}`}
          className="group/disclosure relative inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => onSetExpanded(model.key, !expanded)}
        >
          <ProjectMark
            project={project}
            className="size-5 group-hover/disclosure:opacity-0 group-focus-visible/disclosure:opacity-0"
          />
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "absolute size-3.5 opacity-0 group-hover/disclosure:opacity-100 group-focus-visible/disclosure:opacity-100",
              expanded && "rotate-90",
            )}
          />
        </button>
        {props.isRenaming ? (
          <AssistantRenameInput
            title={project.title}
            onCommit={(title) => props.onRename(project, title)}
            onCancel={props.onCancelRename}
          />
        ) : props.environmentLabel ? (
          <Tooltip>
            <TooltipTrigger render={projectLabel} />
            <TooltipPopup side="right">{props.environmentLabel}</TooltipPopup>
          </Tooltip>
        ) : (
          projectLabel
        )}
        {needsYouCount > 0 ? (
          <span
            aria-label={`${needsYouCount} need you`}
            className="workbench-sidebar-row-count shrink-0 group-hover/assistant:invisible group-focus-within/assistant:invisible"
          >
            {needsYouCount}
          </span>
        ) : null}
        {hasWorking ? (
          <SidebarWorkingDot
            announce
            className="group-hover/assistant:invisible group-focus-within/assistant:invisible"
          />
        ) : titleState === "finished" ? (
          <SidebarFinishedDot
            announce
            className="group-hover/assistant:invisible group-focus-within/assistant:invisible"
          />
        ) : null}
        <button
          type="button"
          aria-label={`New thread in ${project.title}`}
          className="absolute right-1.5 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-(--text-3) opacity-0 outline-none hover:text-(--text) focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover/assistant:opacity-100"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => props.onNewThread(project)}
        >
          <PlusIcon aria-hidden className="size-3.5" />
        </button>
        {props.jumpHint}
      </div>
      {expanded ? (
        <SortableContext items={agentSortableIds} strategy={verticalListSortingStrategy}>
          <ul className="flex flex-col gap-px">
            {props.snapshot !== null ? props.renderDrafts(props.snapshot) : null}
            {rows.map((row) => props.renderThreadRow(row.thread, row.section))}
          </ul>
        </SortableContext>
      ) : null}
    </li>
  );
}

function AssistantRenameInput(props: {
  readonly title: string;
  readonly onCommit: (title: string) => void;
  readonly onCancel: () => void;
}) {
  const [value, setValue] = useState(props.title);
  const settledRef = useRef(false);
  return (
    <input
      autoFocus
      value={value}
      aria-label="Project name"
      onChange={(event) => setValue(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter") {
          event.preventDefault();
          settledRef.current = true;
          props.onCommit(value);
        } else if (event.key === "Escape") {
          event.preventDefault();
          settledRef.current = true;
          props.onCancel();
        }
      }}
      onBlur={() => {
        if (!settledRef.current) props.onCommit(value);
      }}
      onClick={(event) => event.stopPropagation()}
      className="min-w-0 flex-1 rounded-sm border border-input bg-card px-1 text-[length:1em] font-medium leading-tight text-card-foreground outline-none focus:border-foreground"
    />
  );
}
