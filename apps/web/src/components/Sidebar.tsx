import "./sidebar/workbenchSidebar.css";
import { requestCustomSnooze } from "./CustomSnoozeDialog";
import { SidebarAssistantRow } from "./assistant/SidebarAssistantRow";
import { planProjectThreadReorder } from "./Sidebar.projectOrder";
import { useSupportsMultiplePullRequests } from "~/hooks/useSupportsMultiplePullRequests";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/shared/threadPullRequests";
import { useAtomValue } from "@effect/atom-react";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";
import {
  DndContext,
  closestCorners,
  pointerWithin,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import {
  restrictToFirstScrollableAncestor,
  restrictToParentElement,
  restrictToVerticalAxis,
} from "@dnd-kit/modifiers";
import { CSS } from "@dnd-kit/utilities";
import {
  canSnooze,
  effectiveSnoozed,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import { resolveSettledThreadTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { partitionAssistants } from "@t3tools/client-runtime/state/assistants";
import { orderProjectsByKey } from "@t3tools/client-runtime/state/project-order";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  isArchivedAssistant,
  isAssistantSettlementExempt,
  resolveEnvironmentMachineKind,
  type EnvironmentMachineKind,
  type ProjectIconOverride,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  AlarmClockIcon,
  AlarmClockOffIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  ClockIcon,
  EyeIcon,
  FolderIcon,
  FolderPlusIcon,
  GitBranchIcon,
  MessageCircleQuestionIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  SearchIcon,
  ShieldQuestionIcon,
  SquarePenIcon,
  TerminalIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { useParams, useRouter } from "@tanstack/react-router";

import { useRightPanelStore } from "../rightPanelStore";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isElectron } from "../env";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  shouldShowThreadJumpHintsForModifiers,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "../keybindings";
import { useShortcutModifierState } from "../shortcutModifierState";
import { useTerminalFocus } from "../hooks/useTerminalFocus";
import { isTerminalFocused } from "../lib/terminalFocus";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { isMacPlatform } from "~/lib/utils";
import { useOpenPrLink } from "../lib/openPullRequestLink";
import {
  clearRemovedProjectLocalState,
  releaseComposerDraftUploads,
} from "../lib/composerDraftUploads";
import { readLocalApi } from "../localApi";
import {
  isSameSidebarThreadRef,
  useSidebarPendingFileDropStore,
} from "../sidebarPendingFileDropStore";
import { getProjectOrderKey, selectProjectGroupingSettings } from "../logicalProject";
import {
  buildSidebarProjectSnapshots,
  type SidebarProjectGroupMember,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import {
  legacyProjectCwdPreferenceKey,
  resolveProjectExpanded,
  resolveSectionExpanded,
  SIDEBAR_ASSISTANTS_SECTION_KEY,
  SIDEBAR_PROJECTS_SECTION_KEY,
  SIDEBAR_REPOSITORIES_SECTION_KEY,
  useUiStateStore,
} from "../uiStateStore";
import { useSidebarSettledViewStore } from "../sidebarSettledViewStore";
import {
  getThreadKeysToDeselectAfterDelete,
  useThreadSelectionStore,
} from "../threadSelectionStore";
import { useThreadActions } from "../hooks/useThreadActions";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { startNewThreadFromContext } from "../lib/chatThreadActions";
import { useClientSettings, useUpdateClientSettings } from "../hooks/useSettings";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useNowMinute } from "../hooks/useNowMinute";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import {
  readThreadShell,
  readEnvironmentSupportsProjectReorder,
  useAllEnvironmentProjectSnapshotsReady,
  useShellCachesSettled,
  useThreadShells,
} from "../state/entities";
import { useProjectsWithOrderOverrides } from "../projectOrderOverrides";
import { useProjectOrderWriter } from "../hooks/useProjectOrderWriter";
import { environmentServerConfigsAtom, primaryServerKeybindingsAtom } from "../state/server";
import { projectEnvironment } from "../state/projects";
import { threadEnvironment } from "../state/threads";
import { vcsEnvironment } from "../state/vcs";
import { useEnvironmentQuery } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import {
  buildThreadRouteParams,
  resolveActiveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../threadRoutes";
import { formatRelativeTimeLabel, parseTimestampDate } from "../timestampFormat";
import type { SidebarThreadSummary } from "../types";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { cn } from "~/lib/utils";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import {
  buildProjectFolderActionMenuItems,
  buildRemoveProjectConfirmMessage,
  resolveProjectFolderMenuAction,
  routeBelongsToProjectMembers,
} from "./sidebarProjectActions.logic";
import { buildThreadActionMenuItems, resolveThreadActionMenuAgent } from "./threadActionMenu.logic";
import {
  animateSidebarLayoutChanges,
  applySidebarThreadDrop,
  buildBulkTitleRegenerationContextMenuItem,
  buildBulkUnpinContextMenuItem,
  deleteSelectedThreadEntries,
  formatWorkingDurationLabel,
  firstValidTimestampMs,
  flattenSidebarProjectFolderThreads,
  groupSidebarThreadsIntoProjectFolders,
  hasUnseenCompletion,
  isSidebarNestedLinkClick,
  isTrailingDoubleClick,
  orderItemsByPreferredIds,
  resolveAdjacentThreadId,
  resolveSidebarDropVerb,
  type SidebarDropVerb,
  resolveSidebarThreadStatus,
  searchSidebarThreads,
  shouldNavigateAfterThreadPark,
  shouldRecedeSidebarThread,
  resolveWorkingStartedAt,
  sidebarMarkerId,
  sortLogicalProjectsForSidebar,
  sortPinnedThreadsForSidebar,
  sortSettledThreadsForSidebar,
  sortThreadsForSidebar,
  useRetainedValue,
  useSidebarRowSubscriptionLease,
  useThreadJumpHintVisibility,
  type SidebarListItem,
  type SidebarListMarker,
  type SidebarSection,
} from "./Sidebar.logic";
import { resolveLocalCheckoutBranchMismatch } from "./BranchToolbar.logic";
import { SidebarDragLifecycle, SidebarPointerSensor } from "./Sidebar.pointer";
import { createSidebarListMotion } from "./Sidebar.motion";
import {
  ThreadPullRequestBadgeControl,
  ThreadPullRequestsMiniList,
  ThreadWorktreeIndicator,
  prStatusIndicator,
  resolveThreadPullRequestBadge,
  terminalStatusFromRunningIds,
  type TerminalStatusIndicator,
  useLinkedThreadPullRequest,
} from "./ThreadStatusIndicators";
import {
  resolveSnoozePresets,
  snoozeWakeDescription,
  snoozeWakeLabel,
  type SnoozePreset,
} from "./Sidebar.snooze";
import { ProjectFavicon, type ProjectFaviconProject } from "./ProjectFavicon";
import { makeWorkspaceFileDropHandlers } from "./chat/workspaceFileDrop";
import { ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";
import { getTriggerDisplayModelLabel } from "./chat/providerIconUtils";
import {
  deriveProviderEntriesByEnvironment,
  shouldShowInstanceBadge,
  type ProviderInstanceEntry,
} from "../providerInstances";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { MenuItem } from "./ui/menu";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { SidebarContent, SidebarGroup, useSidebar } from "./ui/sidebar";
import { SidebarChromeFooter, SidebarChromeHeader } from "./sidebar/SidebarChrome";
import {
  isSidebarSearchFieldVisible,
  SidebarThreadHeader,
  sidebarActionTooltip,
} from "./sidebar/SidebarThreadHeader";
import {
  SidebarAssistantsSection,
  useSidebarAssistants,
  useThreadGroupRollup,
} from "./sidebar/SidebarAssistantsSection";
import { planEntryArrange, planEntrySeed, type ArrangeEntry } from "./sidebar/projectArrange";
import {
  agentDropTargetFilter,
  indexAgentOrderSlots,
  planAgentOrderMove,
  type AgentOrderMove,
} from "./sidebar/assistantAgentOrder.logic";
import {
  assistantExpansionKey,
  flattenAssistantJumpOrder,
  selectableThreadKeys,
  settleableSelection,
  type SidebarRollupStatus,
} from "./sidebar/sidebarAssistants.logic";
import { creatorMicroJumpOrder } from "./creatorMicro/creatorMicroSlots.logic";
import { useCreatorMicroSlots } from "./creatorMicro/useCreatorMicroSlots";
import { AssistantStatusDot } from "./assistants/AssistantStatusDot";
import { openConvertToProject, openNewProject } from "./assistants/assistantDialogStore";
import { useAssistantActions } from "./assistants/useAssistantActions";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "./ui/tooltip";
import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
  useThreadHasUnsentDraft,
  type ComposerThreadDraftState,
  type DraftSessionState,
} from "../composerDraftStore";
import { SidebarTasksSection } from "./tasks/SidebarTasksSection";

// Settled-tail paging: recent history is the common lookup; the deep tail
// stays behind an explicit Show more.
const SETTLED_TAIL_INITIAL_COUNT = 10;
// Fresh keys deliberately reset both shelves to collapsed for existing users.
const SETTLED_SHELF_EXPANDED_KEY = "t3code:sidebar:settled-expanded";
const SNOOZED_SHELF_EXPANDED_KEY = "t3code:sidebar:snoozed-expanded";

function compactSidebarTimeLabel(label: string): string {
  if (label === "just now") return "now";
  return label.endsWith(" ago") ? label.slice(0, -4) : label;
}

function threadTimeLabel(thread: SidebarThreadSummary): string {
  const timestamp = thread.latestUserMessageAt ?? thread.updatedAt;
  return compactSidebarTimeLabel(formatRelativeTimeLabel(timestamp));
}

// Settled rows read "how long ago did this wrap up", matching their sort
// key: both go through resolveSettledThreadTimestamp so label and order can't
// disagree.
function settledTimeLabel(thread: SidebarThreadSummary): string {
  const timestamp = resolveSettledThreadTimestamp(thread);
  return timestamp === null ? "" : compactSidebarTimeLabel(formatRelativeTimeLabel(timestamp));
}

// Floats at the row's right edge, vertically centered, while the jump
// modifier is held. An overlay pill instead of an inline slot: the hint
// must neither displace the status/time label (holding ⌘ used to blank
// out "Working") nor shift any layout when it appears. pointer-events-none
// so it never swallows clicks meant for the settle/un-settle buttons it
// can overlap.
function JumpHintBadge(props: { label: string }) {
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute right-1.5 top-1/2 z-10 inline-flex h-5 -translate-y-1/2 items-center rounded-full border border-border/80 bg-background/95 px-1.5 font-mono text-[10px] font-medium tracking-tight text-foreground shadow-sm"
    >
      {props.label}
    </span>
  );
}

// Self-ticking so only this span re-renders each second, not the whole row.
function WorkingDuration(props: { startedAt: string | null }) {
  const startedMs = props.startedAt !== null ? Date.parse(props.startedAt) : Number.NaN;
  const [, setTick] = useState(0);
  useEffect(() => {
    if (Number.isNaN(startedMs)) return;
    const id = window.setInterval(() => setTick((tick) => tick + 1), 1_000);
    return () => window.clearInterval(id);
  }, [startedMs]);
  if (Number.isNaN(startedMs)) return null;
  return <span className="tabular-nums">{formatWorkingDurationLabel(Date.now() - startedMs)}</span>;
}

const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, ProviderInstanceEntry> = new Map();
// Collapsed shelves share one empty list so a route change alone does not
// give the sidebar list a new identity.
const EMPTY_THREADS: readonly EnvironmentThreadShell[] = [];
const EMPTY_ASSISTANT_IDS: string[] = [];

function terminalProcessLabel(count: number): string {
  return `${count} terminal ${count === 1 ? "process" : "processes"} running`;
}

function SidebarThreadTooltip({
  thread,
  project,
  projectDisplayName,
  environmentLabel,
  environmentMachine,
  providerEntry,
  showInstanceBadge,
  modelInstanceId,
  modelLabel,
  branchMismatch,
  terminalStatus,
  terminalProcessCount,
}: {
  thread: SidebarThreadSummary;
  project: ProjectFaviconProject | null;
  projectDisplayName: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  providerEntry: ProviderInstanceEntry | null;
  showInstanceBadge: boolean;
  modelInstanceId: string;
  modelLabel: string;
  branchMismatch: {
    threadBranch: string;
    currentBranch: string;
  } | null;
  terminalStatus: TerminalStatusIndicator | null;
  terminalProcessCount: number;
}) {
  const driverKind = providerEntry?.driverKind ?? null;
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(thread.environmentId);
  return (
    <TooltipPopup
      side="right"
      align="start"
      sideOffset={4}
      variant="glass"
      className="max-w-80 text-left whitespace-normal [&_[data-slot=tooltip-viewport]]:p-0"
    >
      <div className="flex min-w-0 max-w-80 flex-col gap-2 p-[var(--floating-content-inset)]">
        <div className="min-w-0 truncate text-xs leading-tight font-medium text-foreground">
          {thread.title}
        </div>
        <div className="grid gap-1.5 pl-0.5 text-xs text-muted-foreground">
          {projectDisplayName ? (
            <div className="flex min-w-0 items-center gap-2">
              {project ? <ProjectFavicon project={project} className="size-3 shrink-0" /> : null}
              <div className="min-w-0 truncate text-foreground/75">{projectDisplayName}</div>
            </div>
          ) : null}
          {environmentLabel ? (
            <div className="flex min-w-0 items-center gap-2">
              <EnvironmentMachineIcon
                kind={environmentMachine}
                className="size-3 shrink-0 stroke-muted-foreground"
              />
              <div className="min-w-0 truncate text-foreground/75">{environmentLabel}</div>
            </div>
          ) : null}
          {thread.branch ? (
            <div className="flex min-w-0 items-center gap-2">
              <GitBranchIcon className="size-3 shrink-0 stroke-muted-foreground" />
              <div className="min-w-0 truncate text-foreground/75">{thread.branch}</div>
            </div>
          ) : null}
          {branchMismatch ? (
            <div className="flex min-w-0 items-start gap-2 text-warning">
              <CircleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0 stroke-current" />
              <div className="min-w-0 flex-1 wrap-break-word leading-5">
                You're currently checked out on another branch.
              </div>
            </div>
          ) : null}
          {driverKind ? (
            <div className="flex min-w-0 items-center gap-2">
              <ProviderInstanceIcon
                driverKind={driverKind}
                displayName={
                  providerEntry?.displayName ?? thread.session?.providerName ?? modelInstanceId
                }
                accentColor={providerEntry?.accentColor}
                // Initials would swallow a size-3 glyph: accent dot, name in label.
                showBadge={showInstanceBadge && providerEntry?.accentColor !== undefined}
                badgeContent="none"
                badgeClassName="h-2 min-w-2 px-0"
                iconClassName="size-3 shrink-0 grayscale opacity-60"
              />
              <div className="min-w-0 truncate text-foreground/75">
                {showInstanceBadge && providerEntry
                  ? `${modelLabel} · ${providerEntry.displayName}`
                  : modelLabel}
              </div>
            </div>
          ) : null}
          {terminalStatus ? (
            <div className="flex min-w-0 items-center gap-2">
              <TerminalIcon
                aria-hidden
                className={cn("size-3 shrink-0", terminalStatus.colorClass)}
              />
              <div className="min-w-0 truncate text-foreground/75">
                {terminalProcessLabel(terminalProcessCount)}
              </div>
            </div>
          ) : null}
          {thread.session?.lastError ? (
            <div className="flex min-w-0 items-center gap-2 text-error-foreground">
              <CircleAlertIcon className="size-3 shrink-0 stroke-current" />
              <div className="min-w-0 truncate">Error occurred</div>
            </div>
          ) : null}
        </div>
        {supportsMultiplePullRequests && thread.pullRequests.length > 0 ? (
          <div className="border-t border-border/60 pt-2 pl-0.5 text-xs text-muted-foreground">
            <ThreadPullRequestsMiniList pullRequests={thread.pullRequests} />
          </div>
        ) : null}
      </div>
    </TooltipPopup>
  );
}

/**
 * Hover entry point for snooze: a clock button opening the preset menu.
 * Controlled by the row (which also uses the open state to pin its hover
 * actions while the menu is up).
 */
function SnoozePopoverButton(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSnooze: (preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  timestampFormat: TimestampFormat;
}) {
  const { open, onOpenChange, onSnooze, timestampFormat } = props;
  // Presets resolve at open time so "In 1 hour" is relative to the click,
  // not to when the row mounted.
  const presets = useMemo(
    () => (open ? resolveSnoozePresets(new Date(), timestampFormat) : []),
    [open, timestampFormat],
  );
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <button
                  type="button"
                  aria-label="Snooze thread"
                  onClick={(event) => event.stopPropagation()}
                  onDoubleClick={(event) => event.stopPropagation()}
                  className="inline-flex h-full cursor-pointer items-center gap-0.5 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                />
              }
            />
          }
        >
          <ClockIcon className="size-3" />
        </TooltipTrigger>
        <TooltipPopup>Snooze thread</TooltipPopup>
      </Tooltip>
      <PopoverPopup side="bottom" align="end" className="w-56" viewportClassName="p-1">
        {presets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onOpenChange(false);
              onSnooze(preset);
            }}
            className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground/90 hover:bg-accent hover:text-foreground"
          >
            <span className="flex-1">{preset.label}</span>
            <span className="font-mono text-[10px] text-muted-foreground/60 tabular-nums">
              {preset.whenLabel}
            </span>
          </button>
        ))}
        <div className="my-1 border-t border-border/60" />
        <button
          type="button"
          className="flex w-full cursor-pointer rounded-md px-2 py-1.5 text-left text-xs text-foreground/90 hover:bg-accent hover:text-foreground"
          onClick={async (event) => {
            event.stopPropagation();
            onOpenChange(false);
            const choice = await requestCustomSnooze();
            if (choice) onSnooze(choice);
          }}
        >
          Custom…
        </button>
      </PopoverPopup>
    </Popover>
  );
}

// Subset of useSortable applied to a thread row's root <li>. Listeners go
// on the whole row (no dedicated handle): the pointer sensor's distance
// constraint keeps plain clicks working, and we skip dnd-kit's aria
// attributes since there is no keyboard sensor and the row body already
// carries its own button semantics.
type SortableThreadRowBag = Pick<
  ReturnType<typeof useSortable>,
  "listeners" | "setNodeRef" | "transform" | "transition" | "isDragging"
>;

function SortableThreadRow(props: {
  id: string;
  disabled: boolean;
  children: (bag: SortableThreadRowBag) => ReactNode;
}) {
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: props.id,
    disabled: { draggable: props.disabled },
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  // dnd-kit memoizes each field but not the bag, so the memoized row would
  // rerender on every shell update without this.
  const bag = useMemo(
    () => ({ listeners, setNodeRef, transform, transition, isDragging }),
    [listeners, setNodeRef, transform, transition, isDragging],
  );
  return props.children(bag);
}

// Unsent work shares one look: the new-thread draft rows and thread rows
// with unsent composer text both use this tint and pen so they read alike.
const draftSurfaceClassName = "bg-warning/[0.04] hover:bg-warning/[0.08]";
const draftPenClassName = "size-3 shrink-0 text-warning-foreground";

// Structural list items — the section headers and the
// empty-section placeholders — take part in the sortable list so they shift
// with the rows and the gap can open on either side of them. They can't be
// picked up, and a marker is the sortable `over` when the pointer is on it,
// which resolveSidebarDropTarget turns into the section the gap sits in.
function SortableSidebarMarker(props: {
  marker: SidebarListMarker;
  className?: string;
  children?: ReactNode;
  "data-testid"?: string;
}) {
  const { setNodeRef, transform, transition } = useSortable({
    id: sidebarMarkerId(props.marker),
    disabled: { draggable: true },
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  return (
    <li
      ref={setNodeRef}
      data-thread-selection-safe
      data-testid={props["data-testid"]}
      className={cn("list-none", props.className)}
      style={{
        transform: CSS.Translate.toString(transform),
        // A newly revealed target must not slide from its hidden position.
        transition: props.marker.endsWith("-placeholder") ? "none" : transition,
        visibility: transform?.scaleY === 0 ? "hidden" : undefined,
      }}
    >
      {props.children}
    </li>
  );
}

// Empty targets stay measurable without reserving space at rest. The sorting
// strategy opens their hint space during a drag.
function SidebarSectionPlaceholder(props: {
  marker: "active-placeholder" | "settled-placeholder";
  label: string;
  showHint: boolean;
  isDropTarget: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className="relative mx-0.5 -mb-px h-0"
    >
      {props.showHint ? (
        <div
          className={cn(
            "absolute inset-x-0 top-0 flex h-9 items-center justify-center rounded-md border border-dashed border-sidebar-foreground/25 text-xs text-sidebar-foreground/80",
            props.isDropTarget && "border-primary/40 bg-primary/5 text-primary",
          )}
        >
          {props.label}
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

function SidebarDragBoundary(props: {
  marker: "pinned-header" | "pinned-divider";
  label: string;
  visible: boolean;
  isDropTarget: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className="pointer-events-none relative mx-0.5 -mb-px h-0"
    >
      {props.visible ? (
        <div className="sidebar-drag-boundary-label absolute inset-x-2 top-1 flex h-4 items-center gap-2">
          <span
            className={cn(
              "shrink-0 text-xs font-medium",
              props.isDropTarget ? "text-primary" : "text-sidebar-foreground/80",
            )}
          >
            {props.label}
          </span>
          <span
            aria-hidden
            className={cn(
              "h-px flex-1",
              props.isDropTarget ? "bg-primary/50" : "bg-sidebar-foreground/25",
            )}
          />
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

// Shelf headers stay visible and keep their measured height while dragging.
function SidebarSectionHeader(props: {
  marker: "snoozed-header" | "settled-header";
  label: string;
  className?: string;
  // While dragging, the settled header reads at full strength and takes the
  // accent while the lifted row is over it.
  dragging?: boolean;
  isDropTarget?: boolean;
  toggle: { expanded: boolean; onToggle: () => void };
}) {
  const snoozed = props.marker === "snoozed-header";
  const className = cn(
    "flex h-full w-full items-center gap-2 px-2 text-left text-xs font-medium",
    snoozed ? "text-info-foreground" : "text-sidebar-muted-foreground/60",
    props.dragging && "text-sidebar-foreground/80",
    props.isDropTarget && "text-primary",
  );
  const content = (
    <>
      <span className="shrink-0">{props.label}</span>
      <span
        aria-hidden
        className={cn(
          "h-px min-w-2 flex-1",
          snoozed ? "bg-info/20" : "bg-sidebar-border/60",
          props.dragging && "bg-sidebar-foreground/25",
          props.isDropTarget && "bg-primary/50",
        )}
      />
      <ChevronDownIcon
        aria-hidden
        className={cn(
          "size-3 shrink-0 transition-transform",
          props.toggle.expanded && "rotate-180",
        )}
      />
    </>
  );
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn("mx-0.5 h-8", props.className)}
    >
      <button
        type="button"
        onClick={props.toggle.onToggle}
        aria-expanded={props.toggle.expanded}
        data-testid={`sidebar-${snoozed ? "snoozed" : "settled"}-shelf-toggle`}
        className={cn(className, "cursor-pointer")}
      >
        {content}
      </button>
    </SortableSidebarMarker>
  );
}

// An unsent draft appears alongside its project's threads. All the draft's
// settings (model, env mode, branch, worktree) still travel with it:
// clicking is a plain navigation to /draft/$draftId, which touches nothing.
// While the draft is open the row renders a frozen snapshot (see
// SidebarDraftBlock); memoized so per-keystroke block re-renders skip it
// entirely.
const SidebarDraftRow = memo(function SidebarDraftRow(props: {
  draftId: DraftId;
  composer: ComposerThreadDraftState;
  isActive: boolean;
  onNavigate: (draftId: DraftId) => void;
  onDiscard: (draftId: DraftId) => void;
}) {
  const { composer, draftId, onDiscard, onNavigate } = props;
  const promptPreview =
    replaceComposerContextReferences(composer.prompt, (occurrence) => occurrence.label)
      .trim()
      .split("\n", 1)[0] ?? "";
  // images mirrors persistedAttachments once rehydration finishes; before
  // that only the persisted list is populated, hence max not sum.
  const attachmentCount =
    Math.max(composer.images.length, composer.persistedAttachments.length) +
    composer.files.length +
    composer.terminalContexts.length +
    composer.previewAnnotations.length +
    composer.reviewComments.length;
  const preview =
    promptPreview.length > 0
      ? promptPreview
      : `${attachmentCount} attachment${attachmentCount === 1 ? "" : "s"}`;
  const handleActivate = useCallback(() => onNavigate(draftId), [draftId, onNavigate]);
  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent) => {
      // Keys targeting the nested discard button belong to the button:
      // preventDefault here would swallow Space's synthesized click and
      // navigate instead of discarding.
      if ((event.target as HTMLElement).closest("button")) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        onNavigate(draftId);
      }
    },
    [draftId, onNavigate],
  );
  const handleDiscard = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      onDiscard(draftId);
    },
    [draftId, onDiscard],
  );
  return (
    <li className="list-none">
      <div
        role="button"
        tabIndex={0}
        aria-label={`Draft: ${preview}`}
        aria-current={props.isActive ? "page" : undefined}
        data-testid="sidebar-draft-row"
        className={cn(
          "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-[var(--r-row)] text-left text-sidebar-foreground outline-none select-none",
          props.isActive ? "bg-sidebar-row-active" : draftSurfaceClassName,
        )}
        onClick={handleActivate}
        onKeyDown={handleKeyDown}
      >
        <div className="flex h-8 min-w-0 items-center gap-2 px-2">
          <span className="flex size-4 shrink-0 items-center justify-center">
            <SquarePenIcon aria-hidden className={draftPenClassName} />
          </span>
          <span className="min-w-0 flex-1 truncate text-[length:1em] leading-tight">{preview}</span>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label="Discard draft"
                  onClick={handleDiscard}
                  className="pointer-events-none inline-flex cursor-pointer items-center rounded-md bg-transparent px-1 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:opacity-100"
                >
                  <XIcon className="size-3" />
                </button>
              }
            />
            <TooltipPopup side="top">Discard draft</TooltipPopup>
          </Tooltip>
        </div>
      </div>
    </li>
  );
});

interface SidebarDraftRowData {
  draftId: DraftId;
  session: DraftSessionState;
  composer: ComposerThreadDraftState;
}

// Draft sessions with user content live inside their logical project folder.
// Keep the content subscription here so typing never re-renders the whole sidebar.
const SidebarDraftBlock = memo(function SidebarDraftBlock(props: {
  project: SidebarProjectSnapshot;
  routeDraftId: string | null;
  onNavigateToDraft: (draftId: DraftId) => void;
}) {
  const draftThreadsByThreadKey = useComposerDraftStore((store) => store.draftThreadsByThreadKey);
  const draftsByThreadKey = useComposerDraftStore((store) => store.draftsByThreadKey);
  const clearDraftThread = useComposerDraftStore((store) => store.clearDraftThread);
  // The open draft's row is FROZEN at the moment the draft became the route:
  // it stays visible (like a thread row) but never repaints while the user
  // types. A draft that was never navigated away from has no snapshot to
  // freeze, so a fresh typing session shows no row at all. Captured
  // synchronously on route change (setState-during-render derived state) so
  // the row never flickers out for a frame between route change and capture.
  const [frozenActive, setFrozenActive] = useState<{
    routeDraftId: string | null;
    row: SidebarDraftRowData | null;
  }>({ routeDraftId: null, row: null });
  if (frozenActive.routeDraftId !== props.routeDraftId) {
    let row: SidebarDraftRowData | null = null;
    if (props.routeDraftId !== null) {
      const draftId = DraftId.make(props.routeDraftId);
      const store = useComposerDraftStore.getState();
      const session = store.getDraftSession(draftId);
      const composer = store.getComposerDraft(draftId);
      row =
        session && session.promotedTo == null && composer && composerDraftHasUserContent(composer)
          ? { draftId, session, composer }
          : null;
    }
    setFrozenActive({ routeDraftId: props.routeDraftId, row });
  }
  const drafts = useMemo(() => {
    const rows: SidebarDraftRowData[] = [];
    // Every non-promoted session with content gets a row, mapped or not:
    // new-thread surfaces mint fresh drafts and leave invested ones behind
    // unmapped, so the mapping only knows about the latest per project.
    for (const [draftKey, session] of Object.entries(draftThreadsByThreadKey)) {
      if (session.promotedTo != null) {
        continue;
      }
      if (
        !props.project.memberProjectRefs.some(
          (ref) =>
            ref.environmentId === session.environmentId && ref.projectId === session.projectId,
        )
      ) {
        continue;
      }
      if (draftKey === props.routeDraftId) {
        // Open draft: render the frozen entry snapshot, or nothing for a
        // draft that has never been left. Gated on the LIVE session above so
        // send/discard still removes the row immediately.
        if (frozenActive.routeDraftId === draftKey && frozenActive.row !== null) {
          rows.push(frozenActive.row);
        }
        continue;
      }
      const composer = draftsByThreadKey[draftKey];
      if (!composer || !composerDraftHasUserContent(composer)) {
        continue;
      }
      rows.push({ draftId: DraftId.make(draftKey), session, composer });
    }
    rows.sort((left, right) => right.session.createdAt.localeCompare(left.session.createdAt));
    return rows;
  }, [draftThreadsByThreadKey, draftsByThreadKey, frozenActive, props.routeDraftId, props.project]);
  const handleDiscard = useCallback(
    (draftId: DraftId) => {
      // The /draft/$draftId route redirects home on its own when the draft
      // it renders disappears, so discarding the open draft needs no
      // special-casing here.
      releaseComposerDraftUploads(draftId);
      clearDraftThread(draftId);
    },
    [clearDraftThread],
  );
  if (drafts.length === 0) {
    return null;
  }
  return (
    <>
      {drafts.map(({ composer, draftId }) => (
        <SidebarDraftRow
          key={draftId}
          draftId={draftId}
          composer={composer}
          isActive={draftId === props.routeDraftId}
          onNavigate={props.onNavigateToDraft}
          onDiscard={handleDiscard}
        />
      ))}
    </>
  );
});

// Verb and icon on the lifted row while it hovers over another section. Uses
// the same icons as the row actions and context menu so the drop reads as the
// action it performs.
const dropVerbBadge: Record<SidebarDropVerb, ReactNode> = {
  pin: (
    <>
      <PinIcon aria-hidden className="size-3" />
      Pin
    </>
  ),
  unpin: (
    <>
      <PinOffIcon aria-hidden className="size-3" />
      Unpin
    </>
  ),
  settle: (
    <>
      <CircleCheckIcon aria-hidden className="size-3" />
      Settle
    </>
  ),
  unsettle: (
    <>
      <Undo2Icon aria-hidden className="size-3" />
      Un-settle
    </>
  ),
  wake: (
    <>
      <AlarmClockOffIcon aria-hidden className="size-3" />
      Wake
    </>
  ),
};

const SidebarThreadRow = memo(function SidebarThreadRow(props: {
  thread: SidebarThreadSummary;
  variant: "card" | "slim";
  // Slim rows are either settled (action: un-settle) or merely quiet
  // (seen Ready threads — action: settle).
  variantAction: "settle" | "unsettle" | "unsnooze";
  // False on environments whose server predates thread.settle/unsettle:
  // the lifecycle affordances hide entirely rather than fail on click.
  settlementSupported: boolean;
  // Same contract for thread.snooze/unsnooze.
  snoozeSupported: boolean;
  // Pinned threads show the same pin marker in active, settled, and snoozed
  // rows. The marker can unpin the thread when the server supports pinning.
  pinningSupported: boolean;
  isPinned: boolean;
  // Present on rows whose server supports every drop outcome: dnd-kit
  // sortable bag applied to the row root so the whole row drags (the
  // pointer sensor's distance constraint keeps plain clicks working).
  sortable?: SortableThreadRowBag | undefined;
  dropVerb: SidebarDropVerb | null;
  // While dragging, the pin marker stays only for a pinned thread still over
  // the pinned section. Any other position shows the verb badge instead, and
  // the badge carries its own icon.
  dragOverPinned: boolean;
  // Compact wake countdown ("2h") for rows in the snoozed shelf.
  snoozeWakeLabelText: string | null;
  // When a snooze ended (timer or early wake); drives the Woke pill until
  // the user visits the thread.
  wokeAt: string | null;
  isActive: boolean;
  openPullRequestsInRightPanel: boolean;
  jumpLabel: string | null;
  currentEnvironmentId: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  project: EnvironmentProject | null;
  projectDisplayName: string | null;
  providerEntryByInstanceId: ReadonlyMap<string, ProviderInstanceEntry>;
  timestampFormat: TimestampFormat;
  onThreadClick: (event: ReactMouseEvent, threadRef: ScopedThreadRef) => void;
  onThreadActivate: (threadRef: ScopedThreadRef) => void;
  onStartRename: (threadRef: ScopedThreadRef, title: string) => void;
  onRenameTitleChange: (title: string) => void;
  onCommitRename: (threadRef: ScopedThreadRef, title: string, originalTitle: string) => void;
  onCancelRename: () => void;
  isRenaming: boolean;
  renamingTitle: string;
  onContextMenu: (threadRef: ScopedThreadRef, position: { x: number; y: number }) => void;
  onSettle: (threadRef: ScopedThreadRef) => void;
  onUnsettle: (threadRef: ScopedThreadRef) => void;
  onSnooze: (threadRef: ScopedThreadRef, preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  onUnsnooze: (threadRef: ScopedThreadRef) => void;
  onUnpin: (threadRef: ScopedThreadRef) => void;
  onAcknowledgeWoke: (threadRef: ScopedThreadRef, visitedAt: string) => void;
  /**
   * External files dropped onto this row. The row highlights while the drag
   * is over it; the callback opens the thread and hands the files to its
   * composer. Absent when the sidebar cannot open server threads.
   */
  onFileDropThreads?: ((threadRef: ScopedThreadRef, files: File[]) => void) | undefined;
  /** Alt+Arrow on the focused row moves it one place. Only Project agents. */
  onMove?: ((threadRef: ScopedThreadRef, direction: -1 | 1) => void) | undefined;
  /** Workspace runs: a finished run shows a check instead of a quiet dot. */
  finishedMark?: boolean | undefined;
}) {
  const {
    isRenaming,
    onCancelRename,
    onCommitRename,
    onContextMenu,
    onAcknowledgeWoke,
    onFileDropThreads,
    onRenameTitleChange,
    onSettle,
    onSnooze,
    onStartRename,
    onThreadActivate,
    onThreadClick,
    onUnsettle,
    onUnsnooze,
    onUnpin,
    openPullRequestsInRightPanel,
    renamingTitle,
    thread,
    variant,
    variantAction,
  } = props;
  const threadRef = useMemo(
    () => scopeThreadRef(thread.environmentId, thread.id),
    [thread.environmentId, thread.id],
  );
  const threadKey = scopedThreadKey(threadRef);
  const { leaseLiveStatus, rowRef } = useSidebarRowSubscriptionLease(props.isActive);
  const isRegeneratingTitle = thread.titleRegeneration != null;
  const lastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const openPrLink = useOpenPrLink();
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const terminalStatus = terminalStatusFromRunningIds(runningTerminalIds);
  const terminalProcessCount = runningTerminalIds.length;
  // Unsent composer text on this thread. The open thread shows its own
  // composer, so the marker only decorates rows you have navigated away from.
  const hasUnsentDraft = useThreadHasUnsentDraft(threadRef) && !props.isActive;
  const clearComposerContent = useComposerDraftStore((store) => store.clearComposerContent);
  const handleDiscardDraftClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      releaseComposerDraftUploads(threadRef);
      clearComposerContent(threadRef);
    },
    [clearComposerContent, threadRef],
  );

  const gitCwd = thread.worktreePath ?? props.project?.workspaceRoot ?? null;
  const linkedPullRequestStatus = useLinkedThreadPullRequest(
    thread.environmentId,
    thread.linkedPullRequest,
    leaseLiveStatus,
    thread.pullRequests,
    thread.branchPullRequest,
  );
  const gitStatus = useEnvironmentQuery(
    leaseLiveStatus && (thread.branch != null || thread.worktreePath !== null) && gitCwd !== null
      ? vcsEnvironment.status({
          environmentId: thread.environmentId,
          input: { cwd: gitCwd },
        })
      : null,
  );
  const visibleGitStatus = useRetainedValue(
    JSON.stringify([thread.environmentId, gitCwd]),
    gitStatus.data,
  );
  const pr = linkedPullRequestStatus?.pr ?? null;
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(thread.environmentId);
  const currentLinkedPr = supportsMultiplePullRequests
    ? resolveThreadCurrentPullRequestLink(thread.pullRequests)
    : null;

  // Same semantics as the legacy sidebar (never-visited counts as read):
  // switching sidebars must not light up every historical thread as unread.
  const isUnread = hasUnseenCompletion({ ...thread, lastVisitedAt });
  const status = resolveSidebarThreadStatus(thread);
  // A woken thread reappears at its original position (the sort is
  // deliberately static), so the pill has to carry the weight. Snoozing is
  // an explicit act, so the pill clears only when the user re-engages:
  // reading a completion-triggered wake, clicking the pill, sending a
  // message, settling, archiving, or a change request state that settles the
  // thread. Timer wakes survive a mere visit. An unparseable visit timestamp
  // counts as never-visited, so corrupt local data cannot eat the wake signal.
  const lastVisitedDate = lastVisitedAt === undefined ? null : parseTimestampDate(lastVisitedAt);
  const wokeAtDate = props.wokeAt === null ? null : parseTimestampDate(props.wokeAt);
  const isWoke =
    wokeAtDate !== null &&
    (lastVisitedDate === null || lastVisitedDate < wokeAtDate) &&
    thread.settledOverride !== "settled";
  // Background work always recedes when it is not selected: an unread parent
  // completion must not pull a still-working thread back into the foreground.
  // Ready and action-required rows keep their unread and wake prominence.
  const shouldRecede = shouldRecedeSidebarThread({
    status,
    isUnread,
    isWoke,
    isActive: props.isActive,
    isSelected,
  });
  // Status hues follow the system-wide convention set by sidebar v1 and the
  // mobile Live Activity/widgets (amber approval, indigo input, sky working)
  // so a thread reads the same color everywhere it surfaces.
  const topStatus =
    status === "working"
      ? {
          label: "Working",
          icon: "working" as const,
          // No shimmer: a label that animates forever is noise in a sidebar
          // full of them (and repaints every vsync on high-refresh displays).
          className: "text-info-foreground",
        }
      : status === "monitoring"
        ? {
            // Monitoring is calm background presence, not active progress
            // (monitoring-pill D6), so it keeps the label at full strength.
            label: "Monitoring",
            icon: "monitoring" as const,
            className: "text-foreground dark:text-white",
          }
        : status === "approval"
          ? {
              label: "Approval",
              icon: "approval" as const,
              className: "text-warning-foreground",
            }
          : status === "input"
            ? {
                label: "Input",
                icon: "input" as const,
                className: "text-attention-foreground",
              }
            : status === "failed"
              ? {
                  label: "Failed",
                  icon: "failed" as const,
                  className: "text-error-foreground",
                }
              : isWoke
                ? {
                    label: "Woke",
                    icon: "woke" as const,
                    className: "text-warning-foreground",
                  }
                : isUnread
                  ? {
                      label: "Done",
                      icon: "done" as const,
                      className: "text-success-foreground",
                    }
                  : null;
  const isWokeStatus = topStatus?.icon === "woke";

  const branchMismatch = resolveLocalCheckoutBranchMismatch({
    effectiveEnvMode: thread.worktreePath === null ? "local" : "worktree",
    activeWorktreePath: thread.worktreePath,
    activeThreadBranch: thread.branch,
    currentGitBranch: visibleGitStatus?.refName ?? null,
  });
  const prStatus = prStatusIndicator(pr, linkedPullRequestStatus?.sourceControlProvider);

  const modelInstanceId = thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
  const providerEntry = props.providerEntryByInstanceId.get(modelInstanceId) ?? null;
  const driverKind = providerEntry?.driverKind ?? null;
  const showInstanceBadge =
    providerEntry !== null &&
    shouldShowInstanceBadge(providerEntry, props.providerEntryByInstanceId.values());
  const selectedModel = providerEntry?.models.find(
    (model) => model.slug === thread.modelSelection.model,
  );
  const modelLabel = selectedModel
    ? getTriggerDisplayModelLabel(selectedModel)
    : thread.modelSelection.model;

  // The local environment is "this machine" and needs no marker; every other
  // one gets its machine glyph. With no local environment (the hosted app)
  // that is every thread, which is the point: the glyph is what tells rows on
  // different machines apart.
  const isRemote = thread.environmentId !== props.currentEnvironmentId;

  const detailsTooltip = (
    <SidebarThreadTooltip
      thread={thread}
      project={props.project}
      projectDisplayName={props.projectDisplayName}
      environmentLabel={props.environmentLabel}
      environmentMachine={props.environmentMachine}
      providerEntry={providerEntry}
      showInstanceBadge={showInstanceBadge}
      modelInstanceId={modelInstanceId}
      modelLabel={modelLabel}
      branchMismatch={branchMismatch}
      terminalStatus={terminalStatus}
      terminalProcessCount={terminalProcessCount}
    />
  );

  const handleClick = useCallback(
    (event: ReactMouseEvent) => {
      onThreadClick(event, threadRef);
    },
    [onThreadClick, threadRef],
  );
  const handleAcknowledgeWokeClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (props.wokeAt === null) return;
      onAcknowledgeWoke(threadRef, props.wokeAt);
    },
    [onAcknowledgeWoke, props.wokeAt, threadRef],
  );
  const handleContextMenu = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      onContextMenu(threadRef, { x: event.clientX, y: event.clientY });
    },
    [onContextMenu, threadRef],
  );
  const { onMove } = props;
  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent) => {
      if (event.target !== event.currentTarget) return;
      if (onMove && event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        event.preventDefault();
        const row = event.currentTarget as HTMLElement;
        onMove(threadRef, event.key === "ArrowUp" ? -1 : 1);
        // React may reinsert the row's node to reorder it, which drops focus.
        requestAnimationFrame(() => {
          if (row.isConnected && document.activeElement !== row) row.focus();
        });
        return;
      }
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      onThreadActivate(threadRef);
    },
    [onMove, onThreadActivate, threadRef],
  );
  const handleDoubleClick = useCallback(
    (event: ReactMouseEvent) => {
      if (isRenaming || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      if ((event.target as HTMLElement).closest("button, a, input")) return;
      event.preventDefault();
      onStartRename(threadRef, thread.title);
    },
    [isRenaming, onStartRename, thread.title, threadRef],
  );
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const fileDropHandlers = useMemo(
    () =>
      onFileDropThreads
        ? makeWorkspaceFileDropHandlers({
            setDragActive: setIsFileDragOver,
            addFiles: (files) => {
              onFileDropThreads(threadRef, files);
            },
            addFolders: () => {},
          })
        : null,
    [onFileDropThreads, threadRef],
  );
  // A drop lands on a child or outside the window entirely, so dragend is
  // the reset of last resort for the row's highlight.
  useEffect(() => {
    if (!isFileDragOver) return;
    const clearFileDrag = () => setIsFileDragOver(false);
    window.addEventListener("dragend", clearFileDrag);
    return () => window.removeEventListener("dragend", clearFileDrag);
  }, [isFileDragOver]);
  const renameCommittedRef = useRef(false);
  useEffect(() => {
    if (isRenaming) renameCommittedRef.current = false;
  }, [isRenaming]);
  const handleRenameKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter") {
        event.preventDefault();
        renameCommittedRef.current = true;
        onCommitRename(threadRef, renamingTitle, thread.title);
      } else if (event.key === "Escape") {
        event.preventDefault();
        renameCommittedRef.current = true;
        onCancelRename();
      }
    },
    [onCancelRename, onCommitRename, renamingTitle, thread.title, threadRef],
  );
  const handleRenameBlur = useCallback(() => {
    if (!renameCommittedRef.current) {
      onCommitRename(threadRef, renamingTitle, thread.title);
    }
  }, [onCommitRename, renamingTitle, thread.title, threadRef]);
  const handleSettleClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      onSettle(threadRef);
    },
    [onSettle, threadRef],
  );
  const handleUnsettleClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      onUnsettle(threadRef);
    },
    [onUnsettle, threadRef],
  );
  const handleUnsnoozeClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      onUnsnooze(threadRef);
    },
    [onUnsnooze, threadRef],
  );
  const handleUnpinClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      onUnpin(threadRef);
    },
    [onUnpin, threadRef],
  );
  const handleSnoozePreset = useCallback(
    (preset: Pick<SnoozePreset, "snoozedUntil">) => {
      onSnooze(threadRef, preset);
    },
    [onSnooze, threadRef],
  );
  // While the snooze popover is open the pointer leaves the row, which
  // would fade the hover actions out from under the open menu. Pin them and
  // suppress the row tooltip so its portal cannot overlap the popover.
  const [snoozeMenuOpenRaw, setSnoozeMenuOpen] = useState(false);
  // Snooze is offered only where it can succeed: capability-gated and never
  // on blocked-on-you work or queued turns (the server rejects both).
  const showSnoozeButton =
    props.snoozeSupported && canSnooze(thread, { now: new Date().toISOString() });
  // If the thread becomes blocked while the popover is open, the button
  // unmounts without firing onOpenChange(false). Deriving the flag keeps a
  // stale true from permanently hiding the status label / pinning the
  // hover actions, and the effect clears the raw state so the popover
  // doesn't resurrect if the button later remounts.
  const snoozeMenuOpen = snoozeMenuOpenRaw && showSnoozeButton;
  useEffect(() => {
    if (!showSnoozeButton) setSnoozeMenuOpen(false);
  }, [showSnoozeButton]);
  const handlePrClick = useCallback(
    (event: ReactMouseEvent<HTMLAnchorElement>) => {
      const url = pr?.url ?? currentLinkedPr?.url;
      if (!url) return;
      const openedInRightPanel = openPrLink(
        event,
        url,
        openPullRequestsInRightPanel ? threadRef : undefined,
      );
      if (openedInRightPanel && openPullRequestsInRightPanel && !props.isActive) {
        onThreadActivate(threadRef);
      }
    },
    [
      onThreadActivate,
      openPrLink,
      openPullRequestsInRightPanel,
      pr,
      currentLinkedPr,
      props.isActive,
      threadRef,
    ],
  );

  // All sidebar rows share one surface model. Live threads used to look
  // like elevated cards while settled threads were plain rows, leaving neither
  // a useful hierarchy nor a reliable hover cue. Status now lives in the row
  // content; surface is reserved for interaction (hover, multi-select, route).
  const rowSurfaceClassName = cn(
    "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-[var(--r-row)] text-left outline-none select-none",
    variantAction === "unsettle" && "[&:not(:hover):not(:focus-within)_*]:text-secondary-label/70",
    props.isActive
      ? "bg-sidebar-row-active text-sidebar-foreground"
      : isSelected
        ? "bg-sidebar-row-selected text-sidebar-foreground"
        : hasUnsentDraft
          ? cn(draftSurfaceClassName, "text-sidebar-foreground")
          : shouldRecede
            ? "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
            : "bg-transparent text-sidebar-foreground hover:bg-sidebar-row-hover",
    isFileDragOver && "ring-1 ring-inset ring-primary/70",
    // The hover tint must not clobber an active/selected row's own surface.
    isFileDragOver && !props.isActive && !isSelected && "bg-sidebar-row-hover",
    // The lifted row is an opaque card so the rows beneath it never show
    // through. The row tint is translucent in dark themes and the pointer
    // keeps the hover color applied, so both the tint and the solid sidebar
    // color are stacked as background images.
    props.sortable?.isDragging &&
      "bg-[linear-gradient(var(--sidebar-row-active),var(--sidebar-row-active)),linear-gradient(var(--sidebar),var(--sidebar))] text-sidebar-foreground opacity-100 shadow-lg",
  );
  // dnd-kit props for the row root. Same bag on both variants: every row in
  // the list translates around the gap as the drag passes it.
  const sortable = props.sortable;
  const sortableRootProps = sortable
    ? {
        ref: sortable.setNodeRef,
        style: {
          transform: CSS.Translate.toString(sortable.transform),
          transition: sortable.transition,
          // A zero-height boundary also makes dnd-kit scale the source to
          // zero. Only projected peers use scaleY as a visibility sentinel.
          visibility:
            !sortable.isDragging && sortable.transform?.scaleY === 0
              ? ("hidden" as const)
              : undefined,
        },
        ...sortable.listeners,
      }
    : {};
  const dragDestination =
    sortable?.isDragging && props.dropVerb !== null ? (
      <span
        role="status"
        className="pointer-events-none ml-auto inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border border-primary/40 bg-primary/10 px-1.5 text-[11px] font-medium text-primary"
      >
        {dropVerbBadge[props.dropVerb]}
      </span>
    ) : null;

  const title = isRenaming ? (
    <input
      autoFocus
      value={renamingTitle}
      aria-label="Thread title"
      onChange={(event) => onRenameTitleChange(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={handleRenameKeyDown}
      onBlur={handleRenameBlur}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className="min-w-0 flex-1 rounded-sm border border-input bg-card px-1 text-[length:1em] font-medium leading-tight text-card-foreground outline-none focus:border-foreground"
    />
  ) : (
    <span
      className={cn(
        "min-w-0 flex-1 text-[length:1em] leading-tight transition-opacity motion-reduce:transition-none",
        isUnread ? "font-semibold" : shouldRecede ? "font-normal" : "font-medium",
        variant === "card"
          ? cn(
              "truncate",
              shouldRecede
                ? "text-secondary-label"
                : isUnread || isWoke || status === "input"
                  ? "text-foreground"
                  : status === "failed"
                    ? "text-foreground/95"
                    : "text-foreground/90",
            )
          : cn(
              "truncate group-focus-within/sidebar-row:text-foreground group-hover/sidebar-row:text-foreground",
              props.isActive || isWoke || isUnread || status === "input"
                ? "text-foreground"
                : "text-[var(--text-2)]",
            ),
        (status === "input" || status === "approval") && "font-semibold text-(--text)",
        status === "failed" && "font-medium text-(--bad-text)",
        variant === "slim" && status === "working" && "workbench-sidebar-working",
        isRegeneratingTitle && "opacity-[0.55]",
      )}
    >
      {thread.title}
    </span>
  );

  // Stacks show their layer count; multiple unrelated links show their total count.
  // Plain clicks open T3; individual PR links also support opening the host in a new tab.
  const prBadgeShape = supportsMultiplePullRequests
    ? resolveThreadPullRequestBadge(thread.pullRequests)
    : null;
  const handlePrStackClick = useCallback(() => {
    useRightPanelStore.getState().open(threadRef, "pull-requests");
    if (!props.isActive) onThreadActivate(threadRef);
  }, [onThreadActivate, props.isActive, threadRef]);
  const prBadge =
    prBadgeShape?.kind === "stack" || pr || currentLinkedPr ? (
      <ThreadPullRequestBadgeControl
        variant="underline"
        badge={prBadgeShape}
        number={pr?.number ?? currentLinkedPr?.number}
        url={pr?.url ?? currentLinkedPr?.url}
        status={prStatus}
        onOpenStack={handlePrStackClick}
        onOpenPullRequest={handlePrClick}
      />
    ) : null;
  const terminalStatusIcon = terminalStatus ? (
    <span
      role="img"
      aria-label={terminalProcessLabel(terminalProcessCount)}
      data-testid={`sidebar-terminal-status-${thread.id}`}
      className={cn("inline-flex shrink-0 items-center justify-center", terminalStatus.colorClass)}
    >
      <TerminalIcon className={cn("size-3.5", terminalStatus.pulse && "animate-status-pulse")} />
    </span>
  ) : null;
  // Same pen the new-thread draft rows lead with, so both kinds of unsent
  // work read the same way in the list.
  const draftIndicator = hasUnsentDraft ? (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label="Unsent draft"
            data-testid={`sidebar-draft-indicator-${thread.id}`}
            className="inline-flex shrink-0 items-center"
          />
        }
      >
        <SquarePenIcon aria-hidden className={draftPenClassName} />
      </TooltipTrigger>
      <TooltipPopup side="top">Unsent draft</TooltipPopup>
    </Tooltip>
  ) : null;
  const showPin =
    props.isPinned && (!sortable?.isDragging || (props.dragOverPinned && props.dropVerb === null));
  const pinIndicator = showPin ? (
    props.pinningSupported && !sortable?.isDragging ? (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label="Unpin thread"
              onClick={handleUnpinClick}
              className="inline-flex cursor-pointer items-center rounded-sm text-muted-foreground/65 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            />
          }
        >
          <PinIcon aria-hidden className="size-3 shrink-0" />
        </TooltipTrigger>
        <TooltipPopup>Unpin thread</TooltipPopup>
      </Tooltip>
    ) : (
      <PinIcon
        aria-label="Pinned"
        role="img"
        className="size-3 shrink-0 text-muted-foreground/65"
      />
    )
  ) : null;

  if (variant === "slim") {
    return (
      <li
        data-thread-item
        {...sortableRootProps}
        {...(fileDropHandlers ?? {})}
        className={cn(
          // Matches the thread row so unrendered rows never shift the list when they paint.
          "list-none [content-visibility:auto] [contain-intrinsic-size:auto_30px]",
          sortable?.isDragging && "relative z-20",
        )}
      >
        <Tooltip disabled={sortable?.isDragging}>
          <TooltipTrigger
            render={
              <div
                ref={rowRef}
                role="button"
                tabIndex={0}
                data-testid="sidebar-row-slim"
                aria-busy={isRegeneratingTitle || undefined}
                aria-keyshortcuts={onMove ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
                className={cn(
                  rowSurfaceClassName,
                  "flex h-[var(--thread-row-h)] items-center gap-2 px-2 workbench-sidebar-thread-type",
                )}
                onClick={handleClick}
                onDoubleClick={handleDoubleClick}
                onKeyDown={handleKeyDown}
                onContextMenu={handleContextMenu}
              />
            }
          >
            <span
              role="img"
              aria-label={topStatus?.label ?? (props.finishedMark ? "Done" : "Ready")}
              className={cn(
                "flex size-4 shrink-0 items-center justify-center",
                shouldRecede &&
                  "opacity-50 group-focus-within/sidebar-row:opacity-100 group-hover/sidebar-row:opacity-100",
              )}
            >
              {props.finishedMark === true &&
              topStatus == null &&
              !isWoke &&
              !isUnread &&
              status !== "working" &&
              status !== "monitoring" ? (
                <CheckIcon
                  aria-hidden
                  className="size-3 text-success-foreground"
                  strokeWidth={2.6}
                />
              ) : (
                <span
                  className={cn(
                    "size-1.5 rounded-full",
                    status === "working" || status === "monitoring"
                      ? "bg-info"
                      : status === "approval" || isWoke
                        ? "bg-warning"
                        : status === "input"
                          ? "bg-attention"
                          : status === "failed"
                            ? "bg-error"
                            : isUnread
                              ? "bg-success"
                              : "bg-muted-foreground/40",
                    status === "working" && "animate-status-pulse",
                    status === "ready" && !isWoke && !isUnread && "opacity-0",
                  )}
                />
              )}
            </span>
            {draftIndicator}
            {title}
            {pinIndicator}
            {terminalStatusIcon}
            {isRegeneratingTitle ? (
              <span role="status" className="sr-only">
                Regenerating title
              </span>
            ) : null}
            {/* The PR badge stays outside the hover-fading slot: it must
              remain visible AND clickable while the row is hovered. Only
              the time/jump label yields to the settle affordance. */}
            {prBadge}
            {sortable?.isDragging ? (
              dragDestination
            ) : (
              <span className="relative ml-auto flex h-6 min-w-8 shrink-0 items-center justify-end">
                <span
                  className={cn(
                    "inline-flex justify-end tabular-nums text-secondary-label transition-opacity",
                    !isWoke && "group-hover/sidebar-row:opacity-0",
                  )}
                >
                  {variantAction === "unsnooze" && props.snoozeWakeLabelText !== null ? (
                    // Snoozed rows show when they come BACK, not when they were
                    // last touched — the return ticket is the row's whole story.
                    <span className="text-xs text-info-foreground tabular-nums">
                      {props.snoozeWakeLabelText}
                    </span>
                  ) : isWoke ? (
                    // A wake can land straight in the settled tail (e.g. PR
                    // merged while snoozed); the signal must survive the trip.
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-label="Dismiss Woke notification"
                            onClick={handleAcknowledgeWokeClick}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-xs font-medium text-warning-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <AlarmClockIcon aria-hidden className="size-3" />
                            <span role="status">Woke</span>
                          </button>
                        }
                      />
                      <TooltipPopup side="top">Dismiss Woke notification</TooltipPopup>
                    </Tooltip>
                  ) : (
                    <span className="workbench-sidebar-age-type text-[var(--text-3)]">
                      {variantAction === "unsettle"
                        ? settledTimeLabel(thread)
                        : threadTimeLabel(thread)}
                    </span>
                  )}
                </span>
                {variantAction === "unsnooze" ? (
                  !props.snoozeSupported ? null : (
                    <button
                      type="button"
                      aria-label="Wake thread now"
                      onClick={handleUnsnoozeClick}
                      className={cn(
                        "pointer-events-none absolute inset-y-0 right-0 -mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:opacity-100",
                        isWoke && "group-hover/sidebar-row:static",
                      )}
                    >
                      <AlarmClockOffIcon className="mb-px size-3" />
                    </button>
                  )
                ) : !props.settlementSupported ? null : variantAction === "unsettle" ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          aria-label="Un-settle thread"
                          onClick={handleUnsettleClick}
                          className={cn(
                            "pointer-events-none absolute inset-y-0 right-0 -mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:opacity-100",
                            isWoke && "group-hover/sidebar-row:static",
                          )}
                        />
                      }
                    >
                      <Undo2Icon className="mb-px size-3.5" />
                    </TooltipTrigger>
                    <TooltipPopup side="top">Un-settle thread</TooltipPopup>
                  </Tooltip>
                ) : (
                  <button
                    type="button"
                    aria-label="Settle thread"
                    onClick={handleSettleClick}
                    className={cn(
                      "pointer-events-none absolute inset-y-0 right-0 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-2 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:opacity-100",
                      isWoke && "group-hover/sidebar-row:static",
                    )}
                  >
                    <CheckIcon className="size-3" />
                  </button>
                )}
              </span>
            )}
            {props.jumpLabel ? <JumpHintBadge label={props.jumpLabel} /> : null}
          </TooltipTrigger>
          {detailsTooltip}
        </Tooltip>
      </li>
    );
  }

  const diff = latestTurnDiff(thread);

  return (
    <li
      data-thread-item
      {...sortableRootProps}
      {...(fileDropHandlers ?? {})}
      className={cn(
        // Matches the h-[4.875rem] content box; the py-0.5 padding is added on top.
        "list-none py-0.5 [content-visibility:auto] [contain-intrinsic-size:auto_78px]",
        sortable?.isDragging && "relative z-20",
      )}
    >
      <Tooltip disabled={snoozeMenuOpen || sortable?.isDragging}>
        <TooltipTrigger
          render={
            <div
              ref={rowRef}
              role="button"
              tabIndex={0}
              data-testid="sidebar-row-card"
              aria-busy={isRegeneratingTitle || undefined}
              aria-keyshortcuts={onMove ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
              className={rowSurfaceClassName}
              onClick={handleClick}
              onDoubleClick={handleDoubleClick}
              onKeyDown={handleKeyDown}
              onContextMenu={handleContextMenu}
            />
          }
        >
          <div className="relative z-10 h-[4.875rem] px-[var(--sidebar-row-content-inset)] py-[var(--sidebar-content-inset)]">
            <div className="flex h-5 min-w-0 items-center gap-1.5">
              {draftIndicator}
              {props.project ? (
                <ProjectFavicon project={props.project} className="size-5 shrink-0" />
              ) : null}
              {props.projectDisplayName ? (
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate text-secondary-label text-xs",
                    shouldRecede ? "font-normal" : "font-medium",
                  )}
                >
                  {props.projectDisplayName}
                </span>
              ) : (
                <span className="flex-1" />
              )}
              {pinIndicator}
              {/* The visible state owns this slot's width: status at rest,
                  actions on hover/keyboard focus or while the popover is open. Keeping
                  the hidden state out of flow lets the project label reclaim
                  space without either state overlapping it. */}
              {sortable?.isDragging ? (
                dragDestination
              ) : (
                <span className="group/sidebar-status-slot relative ml-auto flex h-5 min-w-8 shrink-0 items-stretch justify-end text-xs">
                  {/* Read-only status labels yield to the hover actions. Woke is
                    itself an action, so it stays pointer-enabled and visible
                    while the other controls appear beside it. */}
                  <span
                    className={cn(
                      isWokeStatus
                        ? "pointer-events-auto"
                        : "pointer-events-none group-has-[:focus-visible]/sidebar-status-slot:absolute group-has-[:focus-visible]/sidebar-status-slot:right-0 group-has-[:focus-visible]/sidebar-status-slot:opacity-0 group-hover/sidebar-row:absolute group-hover/sidebar-row:right-0 group-hover/sidebar-row:opacity-0",
                      "flex items-center self-center justify-self-end tabular-nums text-secondary-label transition-opacity",
                      snoozeMenuOpen && "pointer-events-none absolute right-0 opacity-0",
                    )}
                  >
                    {topStatus ? (
                      isWokeStatus ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                aria-label="Dismiss Woke notification"
                                onClick={handleAcknowledgeWokeClick}
                                className={cn(
                                  "inline-flex cursor-pointer items-center gap-1 rounded-sm font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring",
                                  topStatus.className,
                                )}
                              >
                                <AlarmClockIcon aria-hidden className="size-4 shrink-0" />
                                <span role="status">{topStatus.label}</span>
                              </button>
                            }
                          />
                          <TooltipPopup side="top">Dismiss Woke notification</TooltipPopup>
                        </Tooltip>
                      ) : (
                        <span
                          className={cn(
                            "inline-flex items-center gap-1 font-medium",
                            topStatus.className,
                          )}
                        >
                          {topStatus.icon === "working" ? (
                            <CircleDashedIcon aria-hidden className="size-4 shrink-0" />
                          ) : topStatus.icon === "input" ? (
                            <MessageCircleQuestionIcon aria-hidden className="size-4 shrink-0" />
                          ) : topStatus.icon === "approval" ? (
                            <ShieldQuestionIcon aria-hidden className="size-4 shrink-0" />
                          ) : topStatus.icon === "failed" ? (
                            <CircleAlertIcon aria-hidden className="size-4 shrink-0" />
                          ) : topStatus.icon === "monitoring" ? (
                            <EyeIcon aria-hidden className="size-4 shrink-0" />
                          ) : topStatus.icon === "done" ? (
                            <CircleCheckIcon aria-hidden className="size-4 shrink-0" />
                          ) : null}
                          {/* The label alone is the live region: a role="status"
                            wrapper around the ticking duration would make
                            screen readers announce every second. */}
                          <span role="status">{topStatus.label}</span>
                          {status === "working" ? (
                            <span aria-hidden>
                              <WorkingDuration startedAt={resolveWorkingStartedAt(thread)} />
                            </span>
                          ) : null}
                        </span>
                      )
                    ) : (
                      threadTimeLabel(thread)
                    )}
                  </span>
                  {props.settlementSupported || showSnoozeButton || hasUnsentDraft ? (
                    <span
                      className={cn(
                        // focus-visible, not focus-within: a mouse click leaves
                        // the Settle button focused, and a plain focus-within
                        // would keep the controls pinned over the status label
                        // once the pointer moves away (e.g. after a failed
                        // settle) instead of cross-fading back.
                        "pointer-events-none absolute inset-y-0 right-0 flex items-stretch opacity-0 transition-opacity has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:static has-[:focus-visible]:opacity-100 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:static group-hover/sidebar-row:opacity-100",
                        snoozeMenuOpen && "pointer-events-auto static opacity-100",
                      )}
                    >
                      {hasUnsentDraft ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                aria-label="Discard draft"
                                onClick={handleDiscardDraftClick}
                                className="inline-flex cursor-pointer items-center rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                              />
                            }
                          >
                            <XIcon className="size-3.5" />
                          </TooltipTrigger>
                          <TooltipPopup side="top">Discard draft</TooltipPopup>
                        </Tooltip>
                      ) : null}
                      {showSnoozeButton ? (
                        <SnoozePopoverButton
                          open={snoozeMenuOpen}
                          onOpenChange={setSnoozeMenuOpen}
                          onSnooze={handleSnoozePreset}
                          timestampFormat={props.timestampFormat}
                        />
                      ) : null}
                      {props.settlementSupported ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                aria-label="Settle thread"
                                onClick={handleSettleClick}
                                className="-mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                              />
                            }
                          >
                            <CheckIcon className="size-3.5" />
                            Settle
                          </TooltipTrigger>
                          <TooltipPopup>Settle thread</TooltipPopup>
                        </Tooltip>
                      ) : null}
                    </span>
                  ) : null}
                </span>
              )}
            </div>
            <div className="mt-1 flex min-w-0">
              {title}
              {isRegeneratingTitle ? (
                <span role="status" className="sr-only">
                  Regenerating title
                </span>
              ) : null}
            </div>
            <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-secondary-label text-xs">
              {/* Always the branch. The plan step used to take this slot while
                  working, but it truncated to a half-sentence and dropped the
                  branch, so the row lost its most stable identifier. */}
              {thread.branch ? (
                <>
                  <ThreadWorktreeIndicator thread={thread} />
                  <span className="min-w-0 flex-1 truncate whitespace-nowrap text-muted-foreground/40">
                    {thread.branch}
                  </span>
                </>
              ) : (
                <span className="flex-1" />
              )}
              {terminalStatusIcon}
              {prBadge}
              {diff ? (
                <span className="shrink-0 font-mono">
                  <span className="text-diff-addition-foreground">+{diff.insertions}</span>{" "}
                  <span className="text-diff-deletion-foreground">−{diff.deletions}</span>
                </span>
              ) : null}
              <span
                aria-hidden
                className="pointer-events-none ml-auto inline-flex shrink-0 items-center gap-1"
              >
                {isRemote ? (
                  <span className="inline-flex shrink-0 items-center text-sidebar-muted-foreground/70">
                    <EnvironmentMachineIcon
                      aria-hidden
                      kind={props.environmentMachine}
                      className="size-3.5"
                    />
                  </span>
                ) : null}
                {driverKind ? (
                  <span className="inline-flex shrink-0 items-center">
                    <ProviderInstanceIcon
                      driverKind={driverKind}
                      displayName={
                        providerEntry?.displayName ??
                        thread.session?.providerName ??
                        modelInstanceId
                      }
                      accentColor={providerEntry?.accentColor}
                      showBadge={showInstanceBadge}
                      // Glyph dims, badge stays saturated; offset matches the composer trigger.
                      iconClassName="size-3.5 opacity-60"
                      badgeClassName="right-[-0.1875rem] bottom-[-0.1875rem] h-3 min-w-3 px-0.5 text-[7px]"
                    />
                  </span>
                ) : null}
              </span>
            </div>
          </div>
          {props.jumpLabel ? <JumpHintBadge label={props.jumpLabel} /> : null}
        </TooltipTrigger>
        {detailsTooltip}
      </Tooltip>
    </li>
  );
});

function latestTurnDiff(
  thread: SidebarThreadSummary,
): { insertions: number; deletions: number } | null {
  // Shells don't carry checkpoint summaries; diff stats render only when the
  // shell projection grows them. Kept as a seam so the row layout is ready.
  void thread;
  return null;
}

const SidebarSearchResultRow = memo(function SidebarSearchResultRow(props: {
  thread: SidebarThreadSummary;
  project: EnvironmentProject | null;
  projectDisplayName: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  providerEntryByInstanceId: ReadonlyMap<string, ProviderInstanceEntry>;
  isHighlighted: boolean;
  isRouteActive: boolean;
  resultId: string;
  onHighlight: () => void;
  onSelect: () => void;
  onFileDropThreads: (threadRef: ScopedThreadRef, files: File[]) => void;
}) {
  const { thread } = props;
  const threadRef = useMemo(
    () => scopeThreadRef(thread.environmentId, thread.id),
    [thread.environmentId, thread.id],
  );
  const { leaseLiveStatus, rowRef } = useSidebarRowSubscriptionLease(
    props.isHighlighted || props.isRouteActive,
  );
  // Same details tooltip as the regular rows: a search hit is still a thread,
  // and the hover card is how you disambiguate identically-titled results.
  const gitCwd = thread.worktreePath ?? props.project?.workspaceRoot ?? null;
  const gitStatus = useEnvironmentQuery(
    leaseLiveStatus && (thread.branch != null || thread.worktreePath !== null) && gitCwd !== null
      ? vcsEnvironment.status({
          environmentId: thread.environmentId,
          input: { cwd: gitCwd },
        })
      : null,
  );
  const visibleGitStatus = useRetainedValue(
    JSON.stringify([thread.environmentId, gitCwd]),
    gitStatus.data,
  );
  const branchMismatch = resolveLocalCheckoutBranchMismatch({
    effectiveEnvMode: thread.worktreePath === null ? "local" : "worktree",
    activeWorktreePath: thread.worktreePath,
    activeThreadBranch: thread.branch,
    currentGitBranch: visibleGitStatus?.refName ?? null,
  });
  const modelInstanceId = thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
  const providerEntry = props.providerEntryByInstanceId.get(modelInstanceId) ?? null;
  const showInstanceBadge =
    providerEntry !== null &&
    shouldShowInstanceBadge(providerEntry, props.providerEntryByInstanceId.values());
  const selectedModel = providerEntry?.models.find(
    (model) => model.slug === thread.modelSelection.model,
  );
  const modelLabel = selectedModel
    ? getTriggerDisplayModelLabel(selectedModel)
    : thread.modelSelection.model;
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const terminalStatus = terminalStatusFromRunningIds(runningTerminalIds);
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const fileDropHandlers = useMemo(
    () =>
      makeWorkspaceFileDropHandlers({
        setDragActive: setIsFileDragOver,
        addFiles: (files) => {
          props.onFileDropThreads(threadRef, files);
        },
        addFolders: () => {},
      }),
    [props.onFileDropThreads, threadRef],
  );
  useEffect(() => {
    if (!isFileDragOver) return;
    const clearFileDrag = () => setIsFileDragOver(false);
    window.addEventListener("dragend", clearFileDrag);
    return () => window.removeEventListener("dragend", clearFileDrag);
  }, [isFileDragOver]);
  return (
    <li role="presentation" className="list-none" {...fileDropHandlers}>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              ref={rowRef}
              id={props.resultId}
              type="button"
              role="option"
              // aria-activedescendant options: focus stays on the search input,
              // which owns all keyboard interaction for the listbox.
              tabIndex={-1}
              aria-selected={props.isHighlighted}
              aria-current={props.isRouteActive ? "page" : undefined}
              aria-label={
                props.projectDisplayName
                  ? `${thread.title}, ${props.projectDisplayName}`
                  : thread.title
              }
              onMouseMove={props.onHighlight}
              onClick={props.onSelect}
              className={cn(
                "flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-[length:1em] leading-tight outline-none",
                props.isHighlighted || props.isRouteActive
                  ? "bg-sidebar-row-active text-sidebar-foreground"
                  : "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                isFileDragOver && "ring-1 ring-inset ring-primary/70",
                isFileDragOver && !props.isRouteActive && "bg-sidebar-row-hover",
              )}
            />
          }
        >
          {props.project ? (
            <ProjectFavicon project={props.project} className="size-5 shrink-0" />
          ) : null}
          <span className="min-w-0 flex-1 truncate">{thread.title}</span>
          <span className="shrink-0 text-xs text-muted-foreground/55 tabular-nums">
            {threadTimeLabel(thread)}
          </span>
        </TooltipTrigger>
        <SidebarThreadTooltip
          thread={thread}
          project={props.project}
          projectDisplayName={props.projectDisplayName}
          environmentLabel={props.environmentLabel}
          environmentMachine={props.environmentMachine}
          providerEntry={providerEntry}
          showInstanceBadge={showInstanceBadge}
          modelInstanceId={modelInstanceId}
          modelLabel={modelLabel}
          branchMismatch={branchMismatch}
          terminalStatus={terminalStatus}
          terminalProcessCount={runningTerminalIds.length}
        />
      </Tooltip>
    </li>
  );
});

function sidebarProjectExpansionKeys(project: SidebarProjectSnapshot | null, projectKey: string) {
  if (project === null) return [projectKey];
  return [
    project.projectKey,
    ...project.memberProjects.map((member) => member.physicalProjectKey),
    ...project.memberProjects.map((member) => legacyProjectCwdPreferenceKey(member.workspaceRoot)),
  ];
}

// Clicking the title collapses the section. The chevron shows on hover and
// stays while collapsed, next to the section's one static rolled-up dot. The
// action shows on hover.
function SidebarListSectionHeader({
  title,
  actionLabel,
  onAction,
  collapsed,
  onToggleCollapsed,
  rollupStatus,
  children,
}: {
  title: string;
  actionLabel: string;
  onAction: (() => void) | null;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  rollupStatus: SidebarRollupStatus;
  children: ReactNode;
}) {
  return (
    <li className="list-none w-full" data-testid={`sidebar-section-${title.toLowerCase()}`}>
      <div className="group/section flex h-7 w-full items-center gap-0.5 px-2">
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-label={`${collapsed ? "Expand" : "Collapse"} ${title}`}
          className="flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onToggleCollapsed}
        >
          <span className="min-w-0 truncate text-[length:1em] font-normal leading-tight text-sidebar-muted-foreground/65 dark:text-sidebar-muted-foreground">
            {title}
          </span>
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-sidebar-muted-foreground/65 transition-[opacity,transform] duration-150",
              !collapsed && "rotate-90",
              collapsed
                ? "opacity-100"
                : "opacity-0 group-hover/section:opacity-100 group-focus-within/section:opacity-100",
            )}
          />
          {collapsed && rollupStatus !== null ? (
            <AssistantStatusDot status={rollupStatus} className="ml-auto mr-1" />
          ) : null}
        </button>
        {onAction !== null ? (
          <SidebarSectionIconButton label={actionLabel} onClick={onAction}>
            {children}
          </SidebarSectionIconButton>
        ) : null}
      </div>
    </li>
  );
}

function SidebarSectionIconButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            className={cn(
              "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none transition-opacity hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring",
              "opacity-0 pointer-events-none focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/section:pointer-events-auto group-hover/section:opacity-100",
            )}
            onClick={(event) => {
              event.stopPropagation();
              onClick();
            }}
            onPointerDown={(event) => event.stopPropagation()}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup side="right">{label}</TooltipPopup>
    </Tooltip>
  );
}

function SidebarSettledGroupLabel({ title }: { title: string }) {
  return (
    <li className="list-none" data-testid={`sidebar-settled-group-${title.toLowerCase()}`}>
      <div className="flex h-7 items-center px-2">
        <span className="truncate text-[length:1em] leading-tight text-sidebar-muted-foreground/65 dark:text-sidebar-muted-foreground">
          {title}
        </span>
      </div>
    </li>
  );
}

const SidebarProjectFolderBlock = memo(function SidebarProjectFolderBlock({
  project,
  projectKey,
  displayName,
  leadingIcon,
  containsActiveThread,
  rollupThreads,
  branch,
  runCount,
  sortable = false,
  consumeToggleSuppression,
  onNewThreadInProject,
  onProjectContextMenu,
  children,
}: {
  project: SidebarProjectSnapshot | null;
  projectKey: string;
  displayName: string;
  /** Replaces the folder glyph, e.g. a Project's favicon. */
  leadingIcon?: ReactNode;
  containsActiveThread: boolean;
  /** Threads a collapsed folder rolls up into its dot. */
  rollupThreads: readonly EnvironmentThreadShell[];
  /** The branch the folder's latest run is on. */
  branch?: string | null | undefined;
  /** Runs inside, shown while collapsed. */
  runCount?: number | undefined;
  sortable?: boolean;
  consumeToggleSuppression?: () => boolean;
  onNewThreadInProject?: ((project: SidebarProjectSnapshot) => void) | undefined;
  onProjectContextMenu?: (
    project: SidebarProjectSnapshot,
    position: { x: number; y: number },
  ) => void;
  children: ReactNode;
}) {
  const preferenceKeys = useMemo(
    () => sidebarProjectExpansionKeys(project, projectKey),
    [project, projectKey],
  );
  const expanded = useUiStateStore((state) =>
    resolveProjectExpanded(state.projectExpandedById, preferenceKeys),
  );
  const setProjectExpanded = useUiStateStore((state) => state.setProjectExpanded);
  const rollupStatus = useThreadGroupRollup(rollupThreads, !expanded);
  const wasActiveRef = useRef(false);
  const showNewThread = project !== null && onNewThreadInProject !== undefined;
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({
      id: projectKey,
      disabled: !sortable,
      animateLayoutChanges: animateSidebarLayoutChanges,
    });

  useEffect(() => {
    if (containsActiveThread && !wasActiveRef.current && !expanded) {
      setProjectExpanded(preferenceKeys, true);
    }
    wasActiveRef.current = containsActiveThread;
  }, [containsActiveThread, expanded, preferenceKeys, setProjectExpanded]);

  return (
    <li
      ref={setNodeRef}
      className={cn("list-none", isDragging && "z-20 opacity-80")}
      data-testid="sidebar-project-folder"
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
      }}
    >
      <div
        ref={sortable ? setActivatorNodeRef : undefined}
        className={cn(
          "group/folder flex h-8 w-full items-center rounded-md text-sidebar-foreground hover:bg-sidebar-row-hover",
          sortable && "cursor-grab active:cursor-grabbing",
        )}
        {...(sortable ? listeners : undefined)}
        onContextMenu={
          project !== null && onProjectContextMenu !== undefined
            ? (event) => {
                event.preventDefault();
                event.stopPropagation();
                onProjectContextMenu(project, { x: event.clientX, y: event.clientY });
              }
            : undefined
        }
      >
        <button
          type="button"
          data-testid="sidebar-project-folder-toggle"
          aria-expanded={expanded}
          aria-label={`${expanded ? "Collapse" : "Expand"} ${displayName}`}
          className={cn(
            "flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-[length:1em] leading-tight outline-none focus-visible:ring-2 focus-visible:ring-ring",
            sortable ? "cursor-grab active:cursor-grabbing" : "cursor-pointer",
          )}
          onClick={() => {
            if (consumeToggleSuppression?.()) return;
            setProjectExpanded(preferenceKeys, !expanded);
          }}
          onMouseDown={(event) => {
            if (event.button === 0) event.preventDefault();
          }}
        >
          {leadingIcon ?? (
            <FolderIcon aria-hidden className="size-3.5 shrink-0 text-sidebar-muted-foreground" />
          )}
          <span className="min-w-0 flex-1 truncate">{displayName}</span>
          {branch ? (
            <span className="max-w-24 shrink-0 truncate font-mono text-[11px] text-sidebar-muted-foreground">
              {branch}
            </span>
          ) : null}
          {rollupStatus !== null ? <AssistantStatusDot status={rollupStatus} /> : null}
          {!expanded && runCount !== undefined && runCount > 0 ? (
            <span className="shrink-0 text-sidebar-muted-foreground text-xs tabular-nums">
              {runCount}
            </span>
          ) : null}
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-[var(--sidebar-icon-color)] transition-transform duration-150",
              expanded && "rotate-90",
            )}
          />
        </button>
        {showNewThread ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  data-testid="sidebar-project-folder-new-thread"
                  aria-label={`New thread in ${displayName}`}
                  className="mr-0.5 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 outline-none pointer-events-none transition-opacity hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover/folder:pointer-events-auto group-hover/folder:opacity-100"
                  onClick={() => {
                    if (project === null || onNewThreadInProject === undefined) return;
                    onNewThreadInProject(project);
                  }}
                  onPointerDown={(event) => event.stopPropagation()}
                />
              }
            >
              <PlusIcon aria-hidden className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup side="right">New thread in {displayName}</TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
      {expanded ? <ul className="flex flex-col gap-px pl-4">{children}</ul> : null}
    </li>
  );
});

export default function Sidebar() {
  const projects = useProjectsWithOrderOverrides();
  const writeProjectOrder = useProjectOrderWriter();
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const reorderProjects = useUiStateStore((store) => store.reorderProjects);
  const reorderAssistants = useUiStateStore((store) => store.reorderAssistants);
  const setProjectExpanded = useUiStateStore((store) => store.setProjectExpanded);
  const updateSettings = useUpdateClientSettings();
  const [folderOrderLocked, setFolderOrderLocked] = useState(false);
  const threads = useThreadShells();
  // Hold the list until every environment's cached shell has landed so launch
  // paints all Projects once instead of one environment at a time.
  const shellCachesSettled = useShellCachesSettled();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebar();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const confirmThreadArchive = useClientSettings((s) => s.confirmThreadArchive);
  const sidebarProjectSortOrder = useClientSettings((s) => s.sidebarProjectSortOrder);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    confirmAndUnpinThread,
    reorderPinnedThread,
    reorderActiveThread,
    archiveThread,
    deleteThread,
  } = useThreadActions();
  const updateThreadMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const deleteProject = useAtomCommand(projectEnvironment.delete, {
    reportFailure: false,
  });
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{ path: string }>({
    onCopy: ({ path }) => {
      toastManager.add({
        type: "success",
        title: "Path copied",
        description: path,
      });
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to copy path",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    },
  });
  const { copyToClipboard: copyBranchToClipboard } = useCopyToClipboard<{ branch: string }>({
    target: "branch name",
    onCopy: ({ branch }) => {
      toastManager.add({
        type: "success",
        title: "Branch copied",
        description: branch,
      });
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to copy branch",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    },
  });
  const { copyToClipboard: copyThreadIdToClipboard } = useCopyToClipboard<{ threadId: ThreadId }>({
    onCopy: ({ threadId }) => {
      toastManager.add({
        type: "success",
        title: "Thread ID copied",
        description: threadId,
      });
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to copy thread ID",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    },
  });
  const newThreadContext = useHandleNewThread();
  const assistantActions = useAssistantActions();
  const openAddProjectCommandPalette = useCallback(
    () => openCommandPalette({ open: "add-project" }),
    [],
  );
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const setSelectionAnchor = useThreadSelectionStore((s) => s.setAnchor);
  const toggleThreadSelection = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const markThreadUnread = useUiStateStore((s) => s.markThreadUnread);
  const markThreadVisited = useUiStateStore((s) => s.markThreadVisited);
  const acknowledgeWoke = useCallback(
    (threadRef: ScopedThreadRef, visitedAt: string) => {
      markThreadVisited(scopedThreadKey(threadRef), visitedAt);
    },
    [markThreadVisited],
  );
  const routeTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeThreadRef = useMemo(
    () => resolveActiveThreadRouteRef(routeTarget, routeDraftThread),
    [routeDraftThread, routeTarget],
  );
  const routeThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;
  const routeTargetRef = useRef(routeTarget);
  routeTargetRef.current = routeTarget;
  // Post-settle navigation validates against the CURRENT route, not the one
  // captured when the settle started: if the user navigated elsewhere while
  // the command was in flight, completing it must not yank them away.
  const routeThreadKeyRef = useRef(routeThreadKey);
  routeThreadKeyRef.current = routeThreadKey;

  const environmentLabelById = useMemo(
    () =>
      new Map(
        environments.map((environment) => [environment.environmentId, environment.label] as const),
      ),
    [environments],
  );
  const environmentMachineById = useMemo(
    () =>
      new Map(
        environments.map(
          (environment) =>
            [
              environment.environmentId,
              resolveEnvironmentMachineKind(environment.serverConfig),
            ] as const,
        ),
      ),
    [environments],
  );
  // Projects render in their own section; Tasks sees plain workspaces and
  // their threads only, so no Project thread can land in a folder or "Other".
  const assistantPartition = useMemo(
    () => partitionAssistants(projects, threads, primaryEnvironmentId),
    [primaryEnvironmentId, projects, threads],
  );
  const { workspaceProjects, workspaceThreads } = assistantPartition;
  // Folders arranged on any client (synced `orderKey`) lead; the rest keep this client's
  // saved order, which is also what seeds the synced order the first time.
  const orderedProjects = useMemo(
    () =>
      orderProjectsByKey(workspaceProjects, (keyless) =>
        orderItemsByPreferredIds({
          items: keyless,
          preferredIds: projectOrder,
          getId: getProjectOrderKey,
          getPreferenceIds: (project) => [
            getProjectOrderKey(project),
            legacyProjectCwdPreferenceKey(project.workspaceRoot),
          ],
        }),
      ),
    [projectOrder, workspaceProjects],
  );
  const useManualProjectOrder = sidebarProjectSortOrder === "manual" || folderOrderLocked;
  const unsortedProjectGroups = useMemo(
    () =>
      buildSidebarProjectSnapshots({
        projects: useManualProjectOrder ? orderedProjects : workspaceProjects,
        settings: projectGroupingSettings,
        primaryEnvironmentId,
        resolveEnvironmentLabel: (environmentId) => environmentLabelById.get(environmentId) ?? null,
      }),
    [
      environmentLabelById,
      orderedProjects,
      primaryEnvironmentId,
      projectGroupingSettings,
      useManualProjectOrder,
      workspaceProjects,
    ],
  );
  // Projects never group, so each snapshot is one Project; drafts and the
  // row's environment label read it. Built from `projects` alone, so thread
  // events keep the snapshots (and the draft blocks' memos) stable.
  const assistantProjects = useMemo(
    () => projects.filter((project) => project.assistant != null && !isArchivedAssistant(project)),
    [projects],
  );
  const assistantGroups = useMemo(
    () =>
      buildSidebarProjectSnapshots({
        projects: assistantProjects,
        settings: projectGroupingSettings,
        primaryEnvironmentId,
        resolveEnvironmentLabel: (environmentId) => environmentLabelById.get(environmentId) ?? null,
      }),
    [assistantProjects, environmentLabelById, primaryEnvironmentId, projectGroupingSettings],
  );
  const assistantGroupByKey = useMemo(
    () => new Map(assistantGroups.map((group) => [group.projectKey, group] as const)),
    [assistantGroups],
  );
  const assistantGroupsRef = useRef(assistantGroups);
  assistantGroupsRef.current = assistantGroups;
  const projectGroups = useMemo(
    () =>
      sortLogicalProjectsForSidebar(
        unsortedProjectGroups,
        threads,
        useManualProjectOrder ? "manual" : sidebarProjectSortOrder,
      ),
    [sidebarProjectSortOrder, threads, unsortedProjectGroups, useManualProjectOrder],
  );
  const projectGroupsRef = useRef(projectGroups);
  projectGroupsRef.current = projectGroups;
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  // Threads on non-primary environments (T3 Connect, hosted) resolve their
  // provider entry from their own environment's config: default instance ids
  // are driver slugs, so a flat map would collide across environments.
  const providerEntriesByEnvironment = useMemo(
    () =>
      deriveProviderEntriesByEnvironment(
        [...serverConfigs].map(
          ([environmentId, config]) => [environmentId, config.providers] as const,
        ),
      ),
    [serverConfigs],
  );
  // Rows read the project record for its icon and cwd. Group labels can include
  // a repository owner or a different title, so they travel separately.
  const projectByKey = useMemo(
    () => new Map(projects.map((project) => [`${project.environmentId}:${project.id}`, project])),
    [projects],
  );
  const projectDisplayNameByKey = useMemo(
    () =>
      new Map(
        [...projectGroups, ...assistantGroups].flatMap((group) =>
          group.memberProjects.map(
            (project) => [`${project.environmentId}:${project.id}`, group.displayName] as const,
          ),
        ),
      ),
    [assistantGroups, projectGroups],
  );

  const nowMinute = useNowMinute();
  // Snooze wake times are second-precise, so classifying with the quantized
  // minute would hold a woken thread on the shelf for up to a minute. The
  // tick is a plain counter bumped exactly at the next wake boundary (armed
  // below, after the partition knows the boundary); the partition reads a
  // fresh clock whenever it recomputes.
  const [snoozeWakeTick, bumpSnoozeWakeTick] = useState(0);

  // Project scope still lives in the UI store and thread context menu, so
  // Settings unmounts and app restarts keep a filter if one is set.
  const projectScopeKey = useUiStateStore((store) => store.sidebarProjectScopeKey);
  const setProjectScopeKey = useUiStateStore((store) => store.setSidebarProjectScopeKey);
  const scopedProjectGroup = useMemo(
    () =>
      projectScopeKey === null
        ? null
        : (projectGroups.find((project) => project.projectKey === projectScopeKey) ?? null),
    [projectGroups, projectScopeKey],
  );
  const scopedProjectKeys = useMemo(
    () =>
      scopedProjectGroup === null
        ? null
        : new Set(
            scopedProjectGroup.memberProjectRefs.map(
              (projectRef) => `${projectRef.environmentId}:${projectRef.projectId}`,
            ),
          ),
    [scopedProjectGroup],
  );
  // A persisted scope whose project is gone falls back to all projects, but
  // only after every catalog environment has a live project snapshot. Cached
  // or disconnected environments cannot establish that the project is gone.
  const allProjectSnapshotsReady = useAllEnvironmentProjectSnapshotsReady();
  useEffect(() => {
    if (projectScopeKey !== null && allProjectSnapshotsReady && scopedProjectGroup === null) {
      setProjectScopeKey(null);
    }
  }, [allProjectSnapshotsReady, projectScopeKey, scopedProjectGroup, setProjectScopeKey]);
  // Count-only subscription: the parent needs "are there draft rows" for the
  // empty state, while SidebarDraftBlock owns the per-keystroke content
  // subscription. Selecting a number keeps typing in a draft composer from
  // re-rendering the whole sidebar. Approximates the block's row filter
  // (every non-promoted session with content); it can overcount by one for
  // an open never-left draft, which only softens the empty state.
  const routeDraftIdForRows = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const visibleDraftSessionCount = useComposerDraftStore((store) => {
    let count = 0;
    for (const [draftKey, session] of Object.entries(store.draftThreadsByThreadKey)) {
      if (session.promotedTo != null) {
        continue;
      }
      if (!composerDraftHasUserContent(store.draftsByThreadKey[draftKey])) {
        continue;
      }
      if (
        scopedProjectKeys !== null &&
        !scopedProjectKeys.has(`${session.environmentId}:${session.projectId}`)
      ) {
        continue;
      }
      count += 1;
    }
    return count;
  });
  // Scope flips drop the selection: rows selected under the old scope may be
  // hidden now, and bulk actions must never count or touch invisible rows.
  useEffect(() => {
    clearSelection();
  }, [clearSelection, projectScopeKey]);

  const openProjectSettings = useCallback(
    (projectGroup: SidebarProjectSnapshot) => {
      if (isMobile) {
        setOpenMobile(false);
      }
      void router.navigate({
        to: "/projects/$projectKey",
        params: { projectKey: projectGroup.projectKey },
      });
    },
    [isMobile, router, setOpenMobile],
  );

  // Keep a dropped row at its destination while its server applies the
  // lifecycle command and any order-key writes. The next pickup waits for
  // this hold so a second drop cannot replace an unconfirmed placement.
  const [optimisticDrop, setOptimisticDrop] = useState<{
    readonly key: string;
    readonly sourceSection: SidebarSection;
    readonly section: "pinned" | "active" | "settled";
    readonly occurredAt: string;
    readonly clearsSnooze: boolean;
    /** Full destination order for pinned and active drops. */
    readonly order: readonly string[] | null;
    /** Destination order keys before the drop, to recognize concurrent writes. */
    readonly keysAtDrop: ReadonlyMap<string, string | null>;
    /** The keys this drop writes (one per planned assignment). The
        override holds until all of them appear in canonical state. */
    readonly assignedKeys: ReadonlyMap<string, string>;
  } | null>(null);
  const {
    pinnedThreads,
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads,
    snoozedThreads,
    settledThreads,
    snoozeNow,
  } = useMemo(() => {
    // Snooze classification uses a REAL clock, not the quantized minute:
    // wake times are second-precise and a woken thread must not linger on
    // the shelf for the rest of the minute. snoozeWakeTick re-runs this
    // memo exactly at the next wake boundary.
    void snoozeWakeTick;
    const preciseNow = new Date().toISOString();
    const visible = workspaceThreads.filter(
      (thread) =>
        thread.archivedAt === null &&
        (scopedProjectKeys === null ||
          scopedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`)),
    );
    const pinned: EnvironmentThreadShell[] = [];
    const active: EnvironmentThreadShell[] = [];
    const snoozed: EnvironmentThreadShell[] = [];
    const settled: EnvironmentThreadShell[] = [];
    const draggable = new Set<string>();
    const activeReorderable = new Set<string>();
    for (const thread of visible) {
      const capabilities = serverConfigs.get(thread.environmentId)?.environment.capabilities;
      // Threads on servers without the settlement capability (old server,
      // or descriptor not loaded yet) never classify as settled: the user
      // could neither un-settle nor pin them, so auto-settling them would
      // strand rows in a tail with no working affordances.
      const supportsSettlement = capabilities?.threadSettlement === true;
      const supportsSnooze = capabilities?.threadSnooze === true;
      const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      if (capabilities?.threadActiveReorder === true) activeReorderable.add(threadKey);
      // Older servers retain their existing drag actions. Active placement
      // additionally requires its own ordering capability at the drop target.
      if (capabilities?.threadPinning === true && capabilities.threadPinReorder === true) {
        draggable.add(threadKey);
      }
      if (optimisticDrop?.key === threadKey) {
        const projected = applySidebarThreadDrop(
          thread,
          optimisticDrop.section,
          optimisticDrop.occurredAt,
          optimisticDrop.assignedKeys.get(threadKey),
        );
        (optimisticDrop.section === "pinned"
          ? pinned
          : optimisticDrop.section === "settled"
            ? settled
            : active
        ).push(
          optimisticDrop.clearsSnooze
            ? projected
            : { ...projected, snoozedAt: thread.snoozedAt, snoozedUntil: thread.snoozedUntil },
        );
      } else if (supportsSnooze && effectiveSnoozed(thread, { now: preciseNow })) {
        // Snooze outranks settlement and pinning until the thread wakes.
        snoozed.push(thread);
      } else if (supportsSettlement && thread.settledOverride === "settled") {
        settled.push(thread);
      } else if (thread.pinnedAt != null) {
        pinned.push(thread);
      } else {
        active.push(thread);
      }
    }
    // One shared rule on every platform (see sortPinnedThreadsByOrderKey):
    // user-arranged keys first, keyless threads in creation order below.
    // Server capability only gates DRAGGING — it must not influence the
    // sort, or mixed-version fleets would render different pinned orders on
    // web and mobile from the same data.
    const sortedPinned = sortPinnedThreadsForSidebar(pinned);
    const sortedActive = sortThreadsForSidebar(active);
    return {
      pinnedThreads:
        optimisticDrop?.section !== "pinned" || optimisticDrop.order === null
          ? sortedPinned
          : orderItemsByPreferredIds({
              items: sortedPinned,
              preferredIds: optimisticDrop.order,
              getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
            }),
      draggableThreadKeys: draggable,
      activeReorderableThreadKeys: activeReorderable,
      activeThreads:
        optimisticDrop?.section !== "active" || optimisticDrop.order === null
          ? sortedActive
          : orderItemsByPreferredIds({
              items: sortedActive,
              preferredIds: optimisticDrop.order,
              getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
            }),
      // Soonest wake first: "what comes back next" is the shelf's question.
      snoozedThreads: snoozed.toSorted(
        (left, right) =>
          firstValidTimestampMs(left.snoozedUntil ?? null) -
          firstValidTimestampMs(right.snoozedUntil ?? null),
      ),
      settledThreads: sortSettledThreadsForSidebar(settled),
      snoozeNow: preciseNow,
    };
  }, [
    nowMinute,
    optimisticDrop,
    scopedProjectKeys,
    serverConfigs,
    snoozeWakeTick,
    workspaceThreads,
  ]);

  const {
    models: assistantModels,
    coordinatorKeys,
    canCreate: canCreateAssistants,
    visible: showAssistantsSection,
    sectionExpanded: assistantsSectionExpanded,
    toggleSection: toggleAssistantsSection,
    expandedKeys: expandedAssistantKeys,
    rollupStatus: assistantsRollupStatus,
  } = useSidebarAssistants({
    entries: assistantPartition.assistants,
    serverConfigs,
    environments,
    // The filter actually applied: a stale scope key filters nothing.
    workspaceFilterActive: scopedProjectGroup !== null,
    nowMinute,
    snoozeWakeTick,
  });
  const coordinatorKeysRef = useRef(coordinatorKeys);
  coordinatorKeysRef.current = coordinatorKeys;
  const tasksSectionExpanded = useUiStateStore((store) =>
    resolveSectionExpanded(store.projectExpandedById, [
      SIDEBAR_PROJECTS_SECTION_KEY,
      SIDEBAR_REPOSITORIES_SECTION_KEY,
    ]),
  );
  const tasksRollupThreads = useMemo(
    () => [...pinnedThreads, ...activeThreads],
    [activeThreads, pinnedThreads],
  );
  const tasksRollupStatus = useThreadGroupRollup(tasksRollupThreads, !tasksSectionExpanded);

  const threadSearchInputRef = useRef<HTMLInputElement>(null);
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [threadSearchOpen, setThreadSearchOpen] = useState(false);
  const [activeSearchResultIndex, setActiveSearchResultIndex] = useState(0);
  const isSearchingThreads = threadSearchQuery.trim().length > 0;
  const threadSearchFieldVisible = isSidebarSearchFieldVisible(threadSearchOpen, threadSearchQuery);
  const searchableThreads = useMemo(() => {
    const workspaceSearchThreads = [
      ...pinnedThreads,
      ...activeThreads,
      ...snoozedThreads,
      ...settledThreads,
    ];
    if (!showAssistantsSection) return workspaceSearchThreads;
    // Projects come first, as in the list. Search rows are click-only, so a
    // coordinator hit only navigates.
    return [
      ...assistantModels.flatMap(({ coordinator, sections }) => [
        ...(coordinator === null ? [] : [coordinator]),
        ...sections.standing,
        ...sections.active,
        ...sections.snoozed,
        ...sections.settled,
      ]),
      ...workspaceSearchThreads,
    ];
  }, [
    activeThreads,
    assistantModels,
    pinnedThreads,
    settledThreads,
    showAssistantsSection,
    snoozedThreads,
  ]);
  const threadSearchResults = useMemo(
    () => searchSidebarThreads(searchableThreads, threadSearchQuery),
    [searchableThreads, threadSearchQuery],
  );
  const threadSearchResultOrderKey = threadSearchResults
    .map((thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)))
    .join("\0");

  useEffect(() => {
    setActiveSearchResultIndex(0);
  }, [threadSearchResultOrderKey]);

  useEffect(() => {
    if (!isSearchingThreads) return;
    document
      .getElementById(`sidebar-thread-search-result-${activeSearchResultIndex}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeSearchResultIndex, isSearchingThreads, threadSearchResultOrderKey]);

  // Arm a timeout for the earliest upcoming wake so the shelf empties the
  // moment a snooze expires instead of on the next minute tick. Sorted
  // soonest-first, so entry 0 is the boundary.
  useEffect(() => {
    // Snoozed agents wake on the same timer as the Tasks shelf.
    const wakeTimes = [
      snoozedThreads[0],
      ...assistantModels.map((model) => model.sections.snoozed[0]),
    ].flatMap((thread) => {
      const wakeAtMs = thread?.snoozedUntil != null ? Date.parse(thread.snoozedUntil) : Number.NaN;
      return Number.isNaN(wakeAtMs) ? [] : [wakeAtMs];
    });
    if (wakeTimes.length === 0) return;
    const nextWakeAtMs = Math.min(...wakeTimes);
    // setTimeout delays are signed 32-bit: anything larger overflows and
    // fires immediately, turning a far-future wake (event-condition snoozes
    // synced from elsewhere) into a tight re-arm loop. Clamped, the timer
    // just re-arms every ~24.8 days until the wake is in range.
    const delayMs = Math.min(Math.max(0, nextWakeAtMs - Date.now()) + 50, 2_147_483_647);
    const id = window.setTimeout(() => bumpSnoozeWakeTick((tick) => tick + 1), delayMs);
    return () => window.clearTimeout(id);
  }, [assistantModels, snoozedThreads]);

  // The settled tail renders in pages: history shouldn't dominate the
  // sidebar, and the common lookups are recent. Expansion resets when the
  // filter context changes so a scope/search flip never inherits a deep
  // page state.
  const [settledVisibleCount, setSettledVisibleCount] = useState(SETTLED_TAIL_INITIAL_COUNT);
  const settledResetKey = projectScopeKey ?? "all";
  const lastSettledResetKeyRef = useRef(settledResetKey);
  if (lastSettledResetKeyRef.current !== settledResetKey) {
    lastSettledResetKeyRef.current = settledResetKey;
    setSettledVisibleCount(SETTLED_TAIL_INITIAL_COUNT);
  }
  const visibleSettledThreads = useMemo(() => {
    if (settledThreads.length <= settledVisibleCount) return settledThreads;
    const visible = settledThreads.slice(0, settledVisibleCount);
    // The open thread must never hide under "Show more": navigating into a
    // deep settled thread (search, deep link) pulls its row into the visible
    // tail so the highlight and the un-settle affordance stay reachable.
    if (routeThreadKey !== null) {
      const routeThread = settledThreads
        .slice(settledVisibleCount)
        .find(
          (thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === routeThreadKey,
        );
      if (routeThread !== undefined) visible.push(routeThread);
    }
    return visible;
  }, [routeThreadKey, settledThreads, settledVisibleCount]);
  const [settledShelfExpanded] = useLocalStorage(SETTLED_SHELF_EXPANDED_KEY, false, Schema.Boolean);
  const renderedSettledThreads = useMemo(() => {
    if (settledShelfExpanded) return visibleSettledThreads;
    if (routeThreadKey === null) return EMPTY_THREADS;
    const routeThread = visibleSettledThreads.find(
      (thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === routeThreadKey,
    );
    return routeThread === undefined ? EMPTY_THREADS : [routeThread];
  }, [routeThreadKey, settledShelfExpanded, visibleSettledThreads]);

  // The snoozed shelf is collapsed by default: out of the way, never gone.
  // Collapsed threads don't render (and so don't participate in jump
  // shortcuts or multi-select), matching the settled tail's paging model.
  const [snoozedShelfExpanded] = useLocalStorage(SNOOZED_SHELF_EXPANDED_KEY, false, Schema.Boolean);
  const visibleSnoozedThreads = useMemo(() => {
    if (snoozedShelfExpanded) return snoozedThreads;
    // The open thread must never vanish behind the collapsed shelf: a
    // snoozed thread reached by route (deep link, open before snoozing
    // elsewhere) keeps its row — with highlight and wake affordance — same
    // exception the settled tail's "Show more" makes.
    if (routeThreadKey === null) return EMPTY_THREADS;
    const routeThread = snoozedThreads.find(
      (thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === routeThreadKey,
    );
    return routeThread === undefined ? EMPTY_THREADS : [routeThread];
  }, [routeThreadKey, snoozedShelfExpanded, snoozedThreads]);

  const settledViewOpen = useSidebarSettledViewStore((store) => store.open);
  const setSettledViewOpen = useSidebarSettledViewStore((store) => store.setOpen);
  const toggleSettledView = useSidebarSettledViewStore((store) => store.toggle);
  const visibleProjectGroups = useMemo(
    () => (scopedProjectGroup !== null ? [scopedProjectGroup] : projectGroups),
    [projectGroups, scopedProjectGroup],
  );
  const projectFolders = useMemo(
    () =>
      groupSidebarThreadsIntoProjectFolders(visibleProjectGroups, [
        { section: "pinned", threads: pinnedThreads },
        { section: "active", threads: activeThreads },
        { section: "snoozed", threads: snoozedThreads },
        {
          section: "settled",
          threads: settledThreads.filter(
            (thread) =>
              routeThreadKey !== null &&
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === routeThreadKey,
          ),
        },
      ]),
    [
      activeThreads,
      pinnedThreads,
      routeThreadKey,
      settledThreads,
      snoozedThreads,
      visibleProjectGroups,
    ],
  );
  const settledProjectFolders = useMemo(
    () =>
      groupSidebarThreadsIntoProjectFolders(projectGroups, [
        {
          section: "settled",
          threads: settledThreads,
        },
      ]).filter((folder) => folder.entries.length > 0),
    [projectGroups, settledThreads],
  );
  // The settled view's Projects area: only Projects with settled agents.
  const settledAssistantModels = useMemo(
    () =>
      showAssistantsSection
        ? assistantModels.filter((model) => model.sections.settled.length > 0)
        : [],
    [assistantModels, showAssistantsSection],
  );
  // Rendered order: coordinators and their visible agents, then Tasks. A
  // collapsed section contributes nothing, so jump keys match visible rows.
  const assistantThreads = useMemo(
    () =>
      showAssistantsSection && assistantsSectionExpanded
        ? flattenAssistantJumpOrder(assistantModels, expandedAssistantKeys, routeThreadKey)
        : EMPTY_THREADS,
    [
      assistantModels,
      assistantsSectionExpanded,
      expandedAssistantKeys,
      routeThreadKey,
      showAssistantsSection,
    ],
  );
  // Rows the list motion does not track (they nest in the Projects section),
  // keyed so the motion re-measures when that section changes height.
  const assistantMotionKey = useMemo(
    () =>
      [
        showAssistantsSection,
        tasksSectionExpanded,
        ...assistantThreads.map((thread) =>
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        ),
      ].join("\0"),
    [assistantThreads, showAssistantsSection, tasksSectionExpanded],
  );
  const orderedThreads = useMemo(() => {
    if (isSearchingThreads) return threadSearchResults;
    if (settledViewOpen) {
      return [
        ...settledAssistantModels.flatMap((model) => model.sections.settled),
        ...flattenSidebarProjectFolderThreads(settledProjectFolders),
      ];
    }
    const folderThreads = tasksSectionExpanded
      ? flattenSidebarProjectFolderThreads(projectFolders)
      : EMPTY_THREADS;
    return assistantThreads.length === 0 ? folderThreads : [...assistantThreads, ...folderThreads];
  }, [
    assistantThreads,
    isSearchingThreads,
    projectFolders,
    settledAssistantModels,
    settledProjectFolders,
    settledViewOpen,
    tasksSectionExpanded,
    threadSearchResults,
  ]);
  // The Creator Micro 2 agent keys follow the first six thread jumps (Cmd+3..Cmd+8)
  // of the default view.
  const creatorMicroThreads = useMemo(
    () =>
      creatorMicroJumpOrder({
        assistantThreads,
        folderThreads: tasksSectionExpanded
          ? flattenSidebarProjectFolderThreads(projectFolders)
          : EMPTY_THREADS,
      }),
    [assistantThreads, projectFolders, tasksSectionExpanded],
  );
  const sortableFolderIds = useMemo(
    () =>
      settledViewOpen || !tasksSectionExpanded
        ? []
        : projectFolders
            .filter((folder) => folder.project !== null)
            .map((folder) => folder.projectKey),
    [projectFolders, settledViewOpen, tasksSectionExpanded],
  );
  // Projects reorder among themselves. Two or more, or there is nothing to move.
  // Publish this client's saved order once, the first time it meets a server without one.
  // Only after every environment is live (a cached snapshot could hide keys another client
  // already wrote), and never over an existing arrangement: seed writes are `ifKeyless`.
  const savedAssistantOrder = useUiStateStore((store) => store.assistantOrder);
  const seededProjectOrderRef = useRef(false);
  useEffect(() => {
    if (seededProjectOrderRef.current || !allProjectSnapshotsReady) return;
    if (savedAssistantOrder.length === 0 && projectOrder.length === 0) return;
    if (projects.some((project) => !serverConfigs.has(project.environmentId))) return;
    const toEntry = (project: EnvironmentProject): ArrangeEntry => ({
      id: `${project.environmentId}:${project.id}`,
      members: [
        {
          environmentId: project.environmentId,
          projectId: project.id,
          orderKey: project.orderKey,
          writable: readEnvironmentSupportsProjectReorder(project.environmentId),
        },
      ],
    });
    const writes = [
      ...(savedAssistantOrder.length > 0
        ? (planEntrySeed({
            entries: assistantModels.map((model) => toEntry(model.entry.project)),
          }) ?? [])
        : []),
      ...(projectOrder.length > 0
        ? (planEntrySeed({ entries: orderedProjects.map(toEntry) }) ?? [])
        : []),
    ];
    if (writes.length === 0) return;
    seededProjectOrderRef.current = true;
    void writeProjectOrder(writes, { ifKeyless: true });
  }, [
    allProjectSnapshotsReady,
    assistantModels,
    orderedProjects,
    projectOrder.length,
    projects,
    savedAssistantOrder.length,
    serverConfigs,
    writeProjectOrder,
  ]);
  const assistantSortableIds = useMemo(
    () =>
      settledViewOpen || !showAssistantsSection || !assistantsSectionExpanded
        ? EMPTY_ASSISTANT_IDS
        : assistantModels.length < 2
          ? EMPTY_ASSISTANT_IDS
          : assistantModels.map((model) => model.key),
    [assistantModels, assistantsSectionExpanded, settledViewOpen, showAssistantsSection],
  );
  const projectThreadRows = useMemo(
    () =>
      projectFolders.flatMap((folder) =>
        folder.entries.map(({ thread, section }) => ({
          key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          projectKey: folder.projectKey,
          section,
        })),
      ),
    [projectFolders],
  );
  const projectThreadRowByKey = useMemo(
    () => new Map(projectThreadRows.map((row) => [row.key, row])),
    [projectThreadRows],
  );
  const orderedThreadKeys = useMemo(
    () =>
      orderedThreads.map((thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      ),
    [orderedThreads],
  );
  // Rows call back into the click handler without carrying the ordered list as
  // a prop — a fresh array identity per shell update would defeat every row's
  // memoization. The ref keeps shift-range-select working against the list as
  // rendered at click time.
  const orderedThreadKeysRef = useRef(orderedThreadKeys);
  orderedThreadKeysRef.current = orderedThreadKeys;
  const threadByKey = useMemo(
    () =>
      new Map(
        orderedThreads.map(
          (thread) =>
            [scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), thread] as const,
        ),
      ),
    [orderedThreads],
  );
  // Handlers read these through refs: depending on per-update Map/Set
  // identities would give every row a fresh callback prop on each shell
  // event and defeat row memoization during streaming.
  const threadByKeyRef = useRef(threadByKey);
  threadByKeyRef.current = threadByKey;
  // handleNewThread is inherently unstable (depends on the projects list);
  // a ref keeps it out of attemptSettle's dependency array.
  const handleNewThreadRef = useRef(newThreadContext.handleNewThread);
  handleNewThreadRef.current = newThreadContext.handleNewThread;
  const settledThreadKeys = useMemo(
    () =>
      new Set(
        [...settledThreads, ...assistantModels.flatMap((model) => model.sections.settled)].map(
          (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        ),
      ),
    [assistantModels, settledThreads],
  );
  const settledThreadKeysRef = useRef(settledThreadKeys);
  settledThreadKeysRef.current = settledThreadKeys;
  const snoozedThreadKeys = useMemo(
    () =>
      new Set(
        [...snoozedThreads, ...assistantModels.flatMap((model) => model.sections.snoozed)].map(
          (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        ),
      ),
    [assistantModels, snoozedThreads],
  );
  const snoozedThreadKeysRef = useRef(snoozedThreadKeys);
  snoozedThreadKeysRef.current = snoozedThreadKeys;

  const jumpLabelByKey = useMemo(() => {
    const mapping = new Map<string, string>();
    for (const [index, threadKey] of orderedThreadKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(index);
      if (!jumpCommand) break;
      const label = shortcutLabelForCommand(keybindings, jumpCommand);
      if (label) mapping.set(threadKey, label);
    }
    return mapping;
  }, [keybindings, orderedThreadKeys]);
  const { showThreadJumpHints, updateThreadJumpHintsVisibility } = useThreadJumpHintVisibility();
  const assistantShortcutLabel = shortcutLabelForCommand(keybindings, "assistant.open");
  const tasksShortcutLabel = shortcutLabelForCommand(keybindings, "tasks.open");

  // Settled threads are live shells, so opening one is plain navigation:
  // history stays readable without un-settling, and sending a message or
  // starting a session un-settles server-side.
  const navigateToThread = useCallback(
    (threadRef: ScopedThreadRef) => {
      if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
        clearSelection();
      }
      setSelectionAnchor(scopedThreadKey(threadRef));
      if (isMobile) {
        setOpenMobile(false);
      }
      return router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      });
    },
    [clearSelection, isMobile, router, setOpenMobile, setSelectionAnchor],
  );
  useCreatorMicroSlots(creatorMicroThreads, navigateToThread);

  // Dropping files on a row opens that thread and attaches the files there.
  // The composer only accepts drops for its OWN thread, so when the row is
  // not the open thread we stash the files and let ChatView hand them over
  // once the navigation actually lands; if the route bounced (thread gone),
  // nothing will consume them, so clear instead of surprising the user later.
  const queuePendingFileDrop = useSidebarPendingFileDropStore((s) => s.queuePendingFileDrop);
  const clearPendingFileDrop = useSidebarPendingFileDropStore((s) => s.clearPendingFileDrop);
  const handleThreadFileDrop = useCallback(
    async (threadRef: ScopedThreadRef, files: File[]) => {
      // Queued, not replaced: a second drop before the thread opens keeps
      // both files, and the id lets cleanup below touch only this drop.
      const dropId = queuePendingFileDrop({ threadRef, files });
      // Key match alone is not "already there": during draft promotion the
      // resolved route key is the server thread while the URL is still the
      // draft route, and its composer would swallow the drop then discard it.
      const landedBefore =
        router.buildLocation({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        }).pathname === router.state.location.pathname;
      if (landedBefore) return;
      try {
        await navigateToThread(threadRef);
        // A newer drop may have arrived while the navigation was in flight;
        // clearing by id leaves those files untouched.
        const landed =
          router.buildLocation({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(threadRef),
          }).pathname === router.state.location.pathname;
        if (!landed) {
          clearPendingFileDrop(dropId);
        }
      } catch {
        // Navigation failed outright; nothing will consume this drop, but a
        // newer drop for the same thread may still be deliverable.
        clearPendingFileDrop(dropId);
      }
    },
    [clearPendingFileDrop, navigateToThread, queuePendingFileDrop, router],
  );

  const navigateToDraft = useCallback(
    (draftId: DraftId) => {
      // Unconditional: also drops a stale selection anchor left by
      // plain-click navigation, so a later shift-click starts fresh
      // instead of ranging from a row that is no longer the context.
      // (clearSelection no-ops when there is nothing to clear.)
      clearSelection();
      if (isMobile) {
        setOpenMobile(false);
      }
      void router.navigate({ to: "/draft/$draftId", params: { draftId } });
    },
    [clearSelection, isMobile, router, setOpenMobile],
  );

  const clearThreadSearch = useCallback(() => {
    setThreadSearchQuery("");
    setActiveSearchResultIndex(0);
  }, []);
  const selectThreadSearchResult = useCallback(
    (thread: EnvironmentThreadShell) => {
      clearThreadSearch();
      navigateToThread(scopeThreadRef(thread.environmentId, thread.id));
    },
    [clearThreadSearch, navigateToThread],
  );
  const handleThreadSearchKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      // IME composition (Japanese/Chinese input) uses the same keys; committing
      // a candidate must not move the highlight or navigate away mid-compose.
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape" && isSearchingThreads) {
        event.preventDefault();
        event.stopPropagation();
        clearThreadSearch();
        return;
      }
      if (event.key === "Escape" && threadSearchQuery.length === 0) {
        event.preventDefault();
        event.stopPropagation();
        setThreadSearchOpen(false);
        return;
      }
      if (threadSearchResults.length === 0) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveSearchResultIndex((index) => (index + 1) % threadSearchResults.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveSearchResultIndex(
          (index) => (index - 1 + threadSearchResults.length) % threadSearchResults.length,
        );
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const result = threadSearchResults[activeSearchResultIndex];
        if (result) selectThreadSearchResult(result);
      }
    },
    [
      activeSearchResultIndex,
      clearThreadSearch,
      isSearchingThreads,
      selectThreadSearchResult,
      threadSearchQuery,
      threadSearchResults,
    ],
  );
  const toggleThreadSearch = useCallback(() => {
    if (threadSearchFieldVisible) {
      clearThreadSearch();
      setThreadSearchOpen(false);
      return;
    }
    setThreadSearchOpen(true);
    requestAnimationFrame(() => threadSearchInputRef.current?.focus());
  }, [clearThreadSearch, threadSearchFieldVisible]);
  const handleThreadSearchBlur = useCallback((event: ReactFocusEvent<HTMLInputElement>) => {
    // The Search icon toggles the field itself; closing here would reopen it on click.
    const next = event.relatedTarget;
    if (next instanceof HTMLElement && next.closest('[data-testid="sidebar-search"]')) return;
    if (event.currentTarget.value.length === 0) setThreadSearchOpen(false);
  }, []);

  const [renamingThreadKey, setRenamingThreadKey] = useState<string | null>(null);
  const [renamingTitle, setRenamingTitle] = useState("");
  const startThreadRename = useCallback((threadRef: ScopedThreadRef, title: string) => {
    setRenamingThreadKey(scopedThreadKey(threadRef));
    setRenamingTitle(title);
  }, []);
  const cancelThreadRename = useCallback(() => setRenamingThreadKey(null), []);
  const commitThreadRename = useCallback(
    (threadRef: ScopedThreadRef, title: string, originalTitle: string) => {
      void (async () => {
        const trimmed = title.trim();
        setRenamingThreadKey(null);
        if (trimmed.length === 0) {
          toastManager.add({ type: "warning", title: "Thread title cannot be empty" });
          return;
        }
        if (trimmed === originalTitle) return;
        const result = await updateThreadMetadata({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, title: trimmed },
        });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to rename thread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [updateThreadMetadata],
  );

  const handleThreadClick = useCallback(
    (event: ReactMouseEvent, threadRef: ScopedThreadRef) => {
      if (isSidebarNestedLinkClick(event.target)) return;
      const isMac = isMacPlatform(navigator.platform);
      const isModClick = isMac ? event.metaKey : event.ctrlKey;
      const threadKey = scopedThreadKey(threadRef);
      if (isModClick) {
        event.preventDefault();
        toggleThreadSelection(threadKey);
        return;
      }
      if (event.shiftKey) {
        event.preventDefault();
        rangeSelectTo(
          threadKey,
          selectableThreadKeys(orderedThreadKeysRef.current, coordinatorKeysRef.current),
        );
        return;
      }
      if (isTrailingDoubleClick(event.detail)) {
        return;
      }
      navigateToThread(threadRef);
    },
    [navigateToThread, rangeSelectTo, toggleThreadSelection],
  );

  // A settle per thread at a time: double clicks and repeated menu picks
  // must not dispatch a second settle that fails and toasts a false error.
  const settlingThreadKeysRef = useRef(new Set<string>());
  // Parking the thread you're looking at (settle or snooze) moves you
  // forward: the next remaining card (never a settled or snoozed row, never
  // one leaving in the same batch), or a fresh draft in this project when it
  // was the last active one. Callers snapshot the plan BEFORE the command
  // mutates the partition; background parks never navigate (null plan).
  const planForwardNavigation = useCallback(
    (threadKey: string, coParkingKeys?: ReadonlySet<string>): (() => void) | null => {
      if (routeThreadKeyRef.current !== threadKey) return null;
      const shell = threadByKeyRef.current.get(threadKey);
      const orderedKeys = orderedThreadKeysRef.current;
      const settledKeys = settledThreadKeysRef.current;
      const snoozedKeys = snoozedThreadKeysRef.current;
      const currentIndex = orderedKeys.indexOf(threadKey);
      const nextCardKey =
        currentIndex === -1
          ? null
          : ([...orderedKeys.slice(currentIndex + 1), ...orderedKeys.slice(0, currentIndex)].find(
              (key) => !settledKeys.has(key) && !snoozedKeys.has(key) && !coParkingKeys?.has(key),
            ) ?? null);
      const nextThread = nextCardKey ? threadByKeyRef.current.get(nextCardKey) : null;
      return nextThread
        ? () => navigateToThread(scopeThreadRef(nextThread.environmentId, nextThread.id))
        : shell
          ? () =>
              void handleNewThreadRef.current(scopeProjectRef(shell.environmentId, shell.projectId))
          : () => void router.navigate({ to: "/" });
    },
    [navigateToThread, router],
  );

  const attemptSettle = useCallback(
    (threadRef: ScopedThreadRef, opts: { coSettlingKeys?: ReadonlySet<string> } = {}) => {
      void (async () => {
        const threadKey = scopedThreadKey(threadRef);
        if (settlingThreadKeysRef.current.has(threadKey)) return;
        settlingThreadKeysRef.current.add(threadKey);
        try {
          const navigateAfterSettle = planForwardNavigation(threadKey, opts.coSettlingKeys);
          const result = await settleThread(threadRef);
          if (result._tag === "Failure") {
            // Never navigate away from a thread that did not settle.
            if (!isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Failed to settle thread",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
            return;
          }
          // Only move forward if the user is still on the settled thread —
          // a navigation made during the await wins over ours.
          if (
            shouldNavigateAfterThreadPark({
              threadKey,
              currentThreadKey: routeThreadKeyRef.current,
              action: "settle",
              now: new Date().toISOString(),
              thread: readThreadShell(threadRef),
            })
          ) {
            navigateAfterSettle?.();
          }
        } finally {
          settlingThreadKeysRef.current.delete(threadKey);
        }
      })();
    },
    [planForwardNavigation, settleThread],
  );
  const attemptUnsettle = useCallback(
    (threadRef: ScopedThreadRef) => {
      void (async () => {
        const result = await unsettleThread(threadRef);
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to un-settle thread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [unsettleThread],
  );
  const attemptUnsnooze = useCallback(
    (threadRef: ScopedThreadRef) => {
      void (async () => {
        const result = await unsnoozeThread(threadRef);
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to wake thread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [unsnoozeThread],
  );
  const threadListRef = useRef<HTMLUListElement | null>(null);
  const listMotionRef = useRef<ReturnType<typeof createSidebarListMotion> | null>(null);
  const attachListMotionRef = useCallback((node: HTMLUListElement | null) => {
    threadListRef.current = node;
    listMotionRef.current?.dispose();
    listMotionRef.current = node === null ? null : createSidebarListMotion(node);
    listMotionRef.current?.update(false);
  }, []);

  // Hold the chosen section and order until every key write arrives. This
  // also covers first-time ordering, which assigns keys to keyless neighbors.
  // A failed write, concurrent reorder, or membership change releases the hold.
  const [dragState, setDragState] = useState<{
    readonly activeKey: string;
    readonly activeSection: SidebarSection;
    readonly occurredAt: string;
    readonly activationY: number | null;
    readonly targetSection: SidebarSection | null;
  } | null>(null);
  const dragTargetSection = dragState?.targetSection ?? null;
  const [folderDragActive, setFolderDragActive] = useState(false);
  const dragSensorRef = useRef<SidebarPointerSensor | null>(null);
  const finishThreadDrag = useCallback((started: boolean) => {
    dragSensorRef.current = null;
    if (started) {
      listMotionRef.current?.release();
      setDragState(null);
    }
  }, []);
  const attachDragSensor = useCallback((sensor: SidebarPointerSensor) => {
    dragSensorRef.current = sensor;
  }, []);
  const cancelThreadDrag = useCallback(() => {
    dragSensorRef.current?.cancel();
  }, []);
  const dndSensors = useSensors(
    useSensor(SidebarPointerSensor, {
      distance: 6,
      onAttach: attachDragSensor,
      onFinish: finishThreadDrag,
    }),
  );
  const sectionByThreadKey = useMemo(() => {
    const map = new Map<string, SidebarSection>();
    const add = (list: readonly EnvironmentThreadShell[], section: SidebarSection) => {
      for (const thread of list) {
        map.set(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), section);
      }
    };
    add(pinnedThreads, "pinned");
    add(activeThreads, "active");
    add(snoozedThreads, "snoozed");
    add(settledThreads, "settled");
    return map;
  }, [activeThreads, pinnedThreads, settledThreads, snoozedThreads]);
  const pinnedKeys = useMemo(
    () =>
      pinnedThreads.map((thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      ),
    [pinnedThreads],
  );
  const activeKeys = useMemo(
    () =>
      activeThreads.map((thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      ),
    [activeThreads],
  );
  useEffect(() => {
    if (optimisticDrop === null) return;
    const canonicalByKey = new Map(
      threads.map((thread) => [
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        thread,
      ]),
    );
    const thread = canonicalByKey.get(optimisticDrop.key);
    if (thread === undefined || thread.archivedAt !== null) {
      setOptimisticDrop(null);
      return;
    }
    const canonicalSection = effectiveSnoozed(thread, { now: new Date().toISOString() })
      ? "snoozed"
      : thread.settledOverride === "settled"
        ? "settled"
        : thread.pinnedAt != null
          ? "pinned"
          : "active";
    if (
      canonicalSection !== optimisticDrop.sourceSection &&
      canonicalSection !== optimisticDrop.section
    ) {
      setOptimisticDrop(null);
      return;
    }
    if (optimisticDrop.order === null) {
      // Settle also emits unpin/unsnooze events. Wait for the entire move
      // before releasing the projected fields and sort timestamps.
      if (
        canonicalSection === optimisticDrop.section &&
        thread.pinnedAt == null &&
        (!optimisticDrop.clearsSnooze || thread.snoozedUntil == null)
      ) {
        setOptimisticDrop(null);
      }
      return;
    }
    if (canonicalSection !== optimisticDrop.section) return;
    if (optimisticDrop.clearsSnooze && thread.snoozedUntil != null) return;
    const destinationKeys = optimisticDrop.section === "pinned" ? pinnedKeys : activeKeys;
    const canonicalDestination = destinationKeys.flatMap((key) => {
      const canonical = canonicalByKey.get(key);
      return canonical === undefined ? [] : [canonical];
    });
    const keyByThread = new Map(
      canonicalDestination.map((thread) => [
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        (optimisticDrop.section === "pinned" ? thread.pinOrderKey : thread.activeOrderKey) ?? null,
      ]),
    );
    const heldOrder = optimisticDrop.order;
    const heldKeys = new Set(heldOrder);
    const membershipChanged =
      destinationKeys.length !== heldOrder.length ||
      destinationKeys.some((key) => !heldKeys.has(key));
    const foreignKeyLanded = destinationKeys.some((threadKey) => {
      const currentKey = keyByThread.get(threadKey) ?? null;
      if (currentKey === (optimisticDrop.keysAtDrop.get(threadKey) ?? null)) return false;
      return currentKey !== optimisticDrop.assignedKeys.get(threadKey);
    });
    const allAssignmentsLanded = [...optimisticDrop.assignedKeys].every(
      ([threadKey, orderKey]) => keyByThread.get(threadKey) === orderKey,
    );
    if (membershipChanged || foreignKeyLanded || allAssignmentsLanded) {
      setOptimisticDrop(null);
    }
  }, [activeKeys, optimisticDrop, pinnedKeys, threads]);
  const attemptPin = useCallback(
    (threadRef: ScopedThreadRef) => {
      void (async () => {
        // Fresh pins take the top of the arranged run: pinThread computes a
        // key before the smallest key across ALL pinned shells — including
        // snoozed pins hidden from this list, whose keys are still part of
        // the run — so the new pin can't land beneath a hidden head.
        const result = await pinThread(threadRef);
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to pin thread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [pinThread],
  );
  const attemptUnpin = useCallback(
    (threadRef: ScopedThreadRef) => {
      void (async () => {
        const result = await confirmAndUnpinThread(threadRef);
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to unpin thread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [confirmAndUnpinThread],
  );

  const handleThreadDragStart = useCallback(
    (event: DragStartEvent) => {
      const activeKey = String(event.active.id);
      const activeSection = sectionByThreadKey.get(activeKey);
      if (activeSection === undefined) return;
      // Stop normal section motion before dnd-kit measures the picked-up row.
      listMotionRef.current?.suspend();
      setDragState({
        activeKey,
        activeSection,
        targetSection: activeSection,
        occurredAt: new Date().toISOString(),
        activationY:
          event.activatorEvent instanceof PointerEvent ? event.activatorEvent.clientY : null,
      });
    },
    [sectionByThreadKey],
  );
  // Include every visible row in the measured order. Older servers disable
  // pickup on their rows without changing where those rows render.
  const sidebarListItems = useMemo((): readonly SidebarListItem[] => {
    const rowsOf = (
      list: readonly EnvironmentThreadShell[],
      section: SidebarSection,
    ): SidebarListItem[] =>
      list.map((thread) => {
        const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        return { kind: "thread", key, section };
      });
    if (
      pinnedThreads.length +
        activeThreads.length +
        snoozedThreads.length +
        settledThreads.length ===
      0
    ) {
      return [];
    }
    const items: SidebarListItem[] = [{ kind: "marker", marker: "pinned-header" }];
    const pinnedRows = rowsOf(pinnedThreads, "pinned");
    items.push(...pinnedRows);
    items.push({ kind: "marker", marker: "pinned-divider" });
    const activeRows = rowsOf(activeThreads, "active");
    items.push({ kind: "marker", marker: "active-placeholder" });
    items.push(...activeRows);
    if (snoozedThreads.length > 0) {
      items.push({ kind: "marker", marker: "snoozed-header" });
      items.push(...rowsOf(visibleSnoozedThreads, "snoozed"));
    }
    items.push({ kind: "marker", marker: "settled-header" });
    const settledRows = rowsOf(renderedSettledThreads, "settled");
    items.push({ kind: "marker", marker: "settled-placeholder" });
    items.push(...settledRows);
    return items;
  }, [
    activeThreads,
    pinnedThreads,
    renderedSettledThreads,
    settledThreads.length,
    snoozedThreads.length,
    visibleSnoozedThreads,
  ]);
  useEffect(() => {
    if (
      dragState !== null &&
      !sidebarListItems.some((item) => item.kind === "thread" && item.key === dragState.activeKey)
    ) {
      cancelThreadDrag();
    }
  }, [cancelThreadDrag, dragState, sidebarListItems]);
  const listMotionPaused = dragState !== null || folderDragActive;
  // Every shell event rebuilds sidebarListItems, but rows only move when the
  // rendered order or a row's section changes. Keying the motion pass on that
  // keeps ordinary updates from forcing a layout read and animating rows
  // whose position drifted for other reasons.
  const sidebarListOrderKey = useMemo(
    () =>
      sidebarListItems
        .map((item) => (item.kind === "thread" ? `${item.key}:${item.section}` : item.marker))
        .join("\0"),
    [sidebarListItems],
  );
  const sidebarListHasRows = sidebarListItems.length + visibleDraftSessionCount > 0;
  useLayoutEffect(() => {
    // Drag release clears the baseline, so its commit cannot replay the
    // sortable preview; rows glide from their released positions instead.
    // Later thread actions can animate while writes settle.
    // Draft navigation can reveal a frozen row without changing the draft count.
    void sidebarListOrderKey;
    void assistantMotionKey;
    listMotionRef.current?.update(!listMotionPaused && sidebarListHasRows);
  }, [
    assistantMotionKey,
    listMotionPaused,
    routeDraftIdForRows,
    sidebarListHasRows,
    sidebarListOrderKey,
    visibleDraftSessionCount,
  ]);
  const handleThreadDragOver = useCallback((event: DragOverEvent) => {
    setDragState((current) => {
      if (current === null || current.activeKey !== String(event.active.id)) return current;
      const targetSection = event.over === null ? null : current.activeSection;
      return current.targetSection === targetSection ? current : { ...current, targetSection };
    });
  }, []);
  // Hidden and filtered threads keep their keys. Reserve those slots without
  // including the rows in the visible drop order or writing to them.
  const { pinnedKeysById, activeKeysById } = useMemo(
    () => ({
      pinnedKeysById: new Map(
        threads.map((thread) => [
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          thread.pinOrderKey ?? null,
        ]),
      ),
      activeKeysById: new Map(
        threads.map((thread) => [
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          thread.activeOrderKey ?? null,
        ]),
      ),
    }),
    [threads],
  );
  const handleThreadDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (event.over === null || optimisticDrop !== null) return;
      const activeKey = String(event.active.id);
      const plan = planProjectThreadReorder({
        activeKey,
        overKey: String(event.over.id),
        rows: projectThreadRows,
        pinnedOrder: pinnedKeys,
        activeOrder: activeKeys,
        pinnedKeysById,
        activeKeysById,
        pinnedReorderableKeys: draggableThreadKeys,
        activeReorderableKeys: activeReorderableThreadKeys,
      });
      if (plan === null) return;
      const drop = {
        key: activeKey,
        sourceSection: plan.section,
        section: plan.section,
        occurredAt: new Date().toISOString(),
        clearsSnooze: false,
        order: plan.order,
        keysAtDrop: plan.section === "active" ? activeKeysById : pinnedKeysById,
        assignedKeys: new Map(plan.assignments.map(({ id, orderKey }) => [id, orderKey])),
      };
      setOptimisticDrop(drop);
      void (async () => {
        for (const assignment of plan.assignments) {
          const thread = threadByKey.get(assignment.id);
          if (thread === undefined) {
            setOptimisticDrop((current) => (current === drop ? null : current));
            return;
          }
          const result = await (
            plan.section === "active" ? reorderActiveThread : reorderPinnedThread
          )(scopeThreadRef(thread.environmentId, thread.id), assignment.orderKey);
          if (result._tag === "Success") continue;
          // A late failure must not cancel a newer drop's preview.
          setOptimisticDrop((current) => (current === drop ? null : current));
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Failed to reorder threads",
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
          }
          return;
        }
      })();
    },
    [
      activeKeys,
      activeKeysById,
      activeReorderableThreadKeys,
      draggableThreadKeys,
      optimisticDrop,
      pinnedKeys,
      pinnedKeysById,
      projectThreadRows,
      reorderActiveThread,
      reorderPinnedThread,
      threadByKey,
    ],
  );
  // One snooze per thread at a time — same double-dispatch guard as settle.
  const snoozingThreadKeysRef = useRef(new Set<string>());
  const performSnooze = useCallback(
    async (
      threadRef: ScopedThreadRef,
      preset: Pick<SnoozePreset, "snoozedUntil">,
      opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
    ) => {
      const threadKey = scopedThreadKey(threadRef);
      if (snoozingThreadKeysRef.current.has(threadKey)) {
        return { status: "skipped" } as const;
      }
      snoozingThreadKeysRef.current.add(threadKey);
      try {
        // Snoozing the open thread moves you forward, same as settle —
        // both park the thread you're done with for now.
        const navigateAfterSnooze = planForwardNavigation(threadKey, opts.coSnoozingKeys);
        const result = await snoozeThread(threadRef, preset.snoozedUntil);
        if (result._tag === "Failure") {
          // Never navigate away from a thread that did not snooze.
          return isAtomCommandInterrupted(result)
            ? ({ status: "interrupted" } as const)
            : ({ status: "failure", error: squashAtomCommandFailure(result) } as const);
        }
        // Only move forward if the user is still on the snoozed thread —
        // a navigation made during the await wins over ours.
        if (
          shouldNavigateAfterThreadPark({
            threadKey,
            currentThreadKey: routeThreadKeyRef.current,
            action: "snooze",
            now: new Date().toISOString(),
            thread: readThreadShell(threadRef),
          })
        ) {
          navigateAfterSnooze?.();
        }
        return { status: "success" } as const;
      } finally {
        snoozingThreadKeysRef.current.delete(threadKey);
      }
    },
    [planForwardNavigation, snoozeThread],
  );
  const attemptSnooze = useCallback(
    (
      threadRef: ScopedThreadRef,
      preset: Pick<SnoozePreset, "snoozedUntil">,
      opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
    ) => {
      void (async () => {
        const outcome = await performSnooze(threadRef, preset, opts);
        if (outcome.status === "failure") {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to snooze thread",
              description:
                outcome.error instanceof Error ? outcome.error.message : "An error occurred.",
            }),
          );
          return;
        }
        if (outcome.status !== "success") return;
        // Snooze hides the row, so the toast is the only confirmation —
        // and the Undo is the escape hatch for a mis-click.
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: `Snoozed until ${snoozeWakeDescription(preset.snoozedUntil, new Date(), timestampFormat)}`,
            timeout: 5_000,
            actionProps: {
              children: "Undo",
              onClick: () => attemptUnsnooze(threadRef),
            },
          }),
        );
      })();
    },
    [attemptUnsnooze, performSnooze, timestampFormat],
  );

  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);
  const handleMultiSelectContextMenu = useCallback(
    async (position: { x: number; y: number }) => {
      const api = readLocalApi();
      if (!api) return;
      // One exact actionable set: keys whose rows are actually rendered
      // right now. Selections can outlive their rows (settled-tail paging,
      // thread deletion elsewhere) and the menu labels must count only what
      // the actions will touch.
      const selectedThreadKeys = [...useThreadSelectionStore.getState().selectedThreadKeys];
      // Coordinators are in the rendered order for jumps, never in bulk actions.
      const threadKeys = selectedThreadKeys.filter(
        (threadKey) =>
          threadByKeyRef.current.has(threadKey) && !coordinatorKeysRef.current.has(threadKey),
      );
      if (threadKeys.length === 0) return;
      const count = threadKeys.length;
      // Snooze (N) is offered when every selected thread can actually take
      // it — a mixed selection with blocked-on-you work would half-apply.
      const selectionNow = new Date();
      const selectedThreads = threadKeys.flatMap((threadKey) => {
        const thread = threadByKeyRef.current.get(threadKey);
        return thread ? [thread] : [];
      });
      const canSnoozeSelection = selectedThreads.every(
        (thread) =>
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSnooze === true &&
          canSnooze(thread, { now: selectionNow.toISOString() }),
      );
      const titleRegenerationThreads = selectedThreads.filter(
        (thread) =>
          serverConfigs.get(thread.environmentId)?.environment.capabilities
            .threadTitleRegeneration === true,
      );
      const regeneratableTitleThreads = titleRegenerationThreads.filter(
        (thread) => thread.titleRegeneration == null,
      );
      const titleRegenerationMenuItem = buildBulkTitleRegenerationContextMenuItem({
        supportedCount: titleRegenerationThreads.length,
        actionableCount: regeneratableTitleThreads.length,
      });
      // Unpin (k) counts only the pinned rows in pin-capable environments —
      // on a mixed selection the unpinned rows are untouched, and the item
      // is omitted entirely when nothing selected is pinned.
      const pinnedSelectedThreads = selectedThreads.filter(
        (thread) =>
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadPinning ===
            true && thread.pinnedAt != null,
      );
      const unpinMenuItem = buildBulkUnpinContextMenuItem({
        pinnedCount: pinnedSelectedThreads.length,
      });
      // Standing agents never settle, so "Settle (k)" leaves them out.
      const settleableThreads = settleableSelection(selectedThreads, projectByKey);
      const snoozePresets = resolveSnoozePresets(new Date(), timestampFormat);
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [
            ...(unpinMenuItem ? [unpinMenuItem] : []),
            ...(settleableThreads.length > 0
              ? [{ id: "settle", label: `Settle (${settleableThreads.length})` }]
              : []),
            ...(canSnoozeSelection
              ? [
                  {
                    id: "snooze",
                    label: `Snooze (${count})`,
                    children: [
                      ...snoozePresets.map((preset) => ({
                        id: `snooze:${preset.id}`,
                        label: `${preset.label} (${preset.whenLabel})`,
                      })),
                      { id: "snooze:custom", label: "Custom…", separatorBefore: true },
                    ],
                  },
                ]
              : []),
            ...(titleRegenerationMenuItem ? [titleRegenerationMenuItem] : []),
            { id: "mark-unread", label: `Mark unread (${count})` },
            { id: "delete", label: `Delete (${count})`, destructive: true },
          ],
          position,
        ),
      );
      if (clicked._tag === "Failure") return;
      if (clicked.value?.startsWith("snooze:")) {
        const preset =
          clicked.value === "snooze:custom"
            ? await requestCustomSnooze()
            : snoozePresets.find((candidate) => `snooze:${candidate.id}` === clicked.value);
        if (preset) {
          // Post-snooze navigation must skip threads snoozing in this same
          // batch — they are all leaving the card block together.
          const coSnoozingKeys = new Set(threadKeys);
          clearSelection();
          const outcomes = await Promise.all(
            selectedThreads.map(async (thread) => {
              const threadRef = scopeThreadRef(thread.environmentId, thread.id);
              const outcome = await performSnooze(threadRef, preset, { coSnoozingKeys });
              return { outcome, threadRef };
            }),
          );
          const snoozedThreadRefs = outcomes.flatMap(({ outcome, threadRef }) =>
            outcome.status === "success" ? [threadRef] : [],
          );
          const failures = outcomes.flatMap(({ outcome }) =>
            outcome.status === "failure" ? [outcome.error] : [],
          );

          if (snoozedThreadRefs.length > 0) {
            const snoozedCount = snoozedThreadRefs.length;
            const failedCount = failures.length;
            toastManager.add(
              stackedThreadToast({
                type: failedCount > 0 ? "warning" : "success",
                title:
                  failedCount > 0
                    ? `Snoozed ${snoozedCount} of ${selectedThreads.length} threads`
                    : `Snoozed ${snoozedCount} thread${snoozedCount === 1 ? "" : "s"}`,
                description:
                  failedCount > 0
                    ? `${failedCount} thread${failedCount === 1 ? "" : "s"} couldn't be snoozed.`
                    : undefined,
                timeout: 5_000,
                actionProps: {
                  children: "Undo",
                  onClick: () => {
                    for (const threadRef of snoozedThreadRefs) attemptUnsnooze(threadRef);
                  },
                },
              }),
            );
          } else if (failures.length > 0) {
            const firstError = failures[0];
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Failed to snooze threads",
                description:
                  firstError instanceof Error ? firstError.message : "An error occurred.",
              }),
            );
          }
        }
        return;
      }
      if (clicked.value === "unpin") {
        // Each unpin reports its own failure, like the single-row action.
        for (const thread of pinnedSelectedThreads) {
          attemptUnpin(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value === "regenerate-title") {
        for (const thread of regeneratableTitleThreads) {
          const result = await updateThreadMetadata({
            environmentId: thread.environmentId,
            input: { threadId: thread.id, regenerateTitle: true },
          });
          if (result._tag === "Success") continue;
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Failed to regenerate thread titles",
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
          }
          return;
        }
        clearSelection();
        return;
      }
      if (clicked.value === "settle") {
        // Post-settle navigation must skip threads settling in this same
        // batch — they are all leaving the card block together. Rows that
        // are already explicitly settled are skipped: nothing to do on a
        // valid mixed selection. Pinned rows ARE included: the decider
        // clears the pin as part of settling, so they park like the rest.
        // Standing agents are the exception: they never settle.
        const coSettlingKeys = new Set(
          settleableThreads.map((thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          ),
        );
        for (const thread of settleableThreads) {
          if (thread.settledOverride === "settled") continue;
          attemptSettle(scopeThreadRef(thread.environmentId, thread.id), { coSettlingKeys });
        }
        clearSelection();
        return;
      }
      if (clicked.value === "mark-unread") {
        for (const threadKey of threadKeys) {
          const thread = threadByKeyRef.current.get(threadKey);
          markThreadUnread(threadKey, thread?.latestTurn?.completedAt);
        }
        clearSelection();
        return;
      }
      if (clicked.value !== "delete") return;
      if (confirmThreadDelete) {
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            [
              `Delete ${count} thread${count === 1 ? "" : "s"}?`,
              "This permanently clears conversation history for these threads.",
            ].join("\n"),
            { variant: "destructive" },
          ),
        );
        if (confirmed._tag === "Failure" || !confirmed.value) return;
      }
      const { deletedThreadKeys, firstFailure } = await deleteSelectedThreadEntries({
        entries: threadKeys.map((threadKey) => ({ threadKey })),
        delete: async ({ threadKey }, deletedThreadKeys) => {
          const thread = threadByKeyRef.current.get(threadKey);
          if (!thread) return null;
          return deleteThread(scopeThreadRef(thread.environmentId, thread.id), {
            deletedThreadKeys,
          });
        },
      });
      if (firstFailure !== null) {
        const firstError = squashAtomCommandFailure(firstFailure);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to delete threads",
            description: firstError instanceof Error ? firstError.message : "An error occurred.",
          }),
        );
      }
      removeFromSelection(
        getThreadKeysToDeselectAfterDelete(selectedThreadKeys, deletedThreadKeys, (threadKey) => {
          const threadRef = parseScopedThreadKey(threadKey);
          return threadRef !== null && readThreadShell(threadRef) !== null;
        }),
      );
    },
    [
      attemptSettle,
      attemptSnooze,
      attemptUnpin,
      clearSelection,
      confirmThreadDelete,
      deleteThread,
      markThreadUnread,
      performSnooze,
      projectByKey,
      removeFromSelection,
      serverConfigs,
      attemptUnsnooze,
      updateThreadMetadata,
      timestampFormat,
    ],
  );

  const handleThreadContextMenu = useCallback(
    (threadRef: ScopedThreadRef, position: { x: number; y: number }) => {
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const threadKey = scopedThreadKey(threadRef);
        const selectionState = useThreadSelectionStore.getState();
        if (selectionState.hasSelection() && selectionState.selectedThreadKeys.has(threadKey)) {
          await handleMultiSelectContextMenu(position);
          return;
        }
        const thread = threadByKeyRef.current.get(threadKey);
        if (!thread) return;
        const threadWorkspacePath =
          thread.worktreePath ??
          projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.workspaceRoot ??
          null;
        // Un-settle pins the thread active until real activity clears the pin.
        // Environments without
        // the settlement capability get no lifecycle items at all.
        const supportsSettlement =
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSettlement ===
          true;
        const supportsSnooze =
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSnooze === true;
        const supportsPinning =
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadPinning === true;
        const supportsTitleRegeneration =
          serverConfigs.get(thread.environmentId)?.environment.capabilities
            .threadTitleRegeneration === true;
        const isRegeneratingTitle = thread.titleRegeneration != null;
        const isSettled = settledThreadKeysRef.current.has(threadKey);
        const isSnoozed = snoozedThreadKeysRef.current.has(threadKey);
        const isPinned = thread.pinnedAt != null;
        // Presets resolve at menu-open time (same as the popover).
        const snoozePresets = resolveSnoozePresets(new Date(), timestampFormat);
        const threadProjectGroup =
          [...projectGroupsRef.current, ...assistantGroupsRef.current].find((project) =>
            project.memberProjectRefs.some(
              (projectRef) =>
                projectRef.environmentId === thread.environmentId &&
                projectRef.projectId === thread.projectId,
            ),
          ) ?? null;
        const agent = resolveThreadActionMenuAgent(
          projectByKey.get(`${thread.environmentId}:${thread.projectId}`),
          thread,
        );
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildThreadActionMenuItems({
              branch: thread.branch ?? null,
              projectFilter: threadProjectGroup
                ? {
                    label: threadProjectGroup.displayName,
                    isActive: projectScopeKey === threadProjectGroup.projectKey,
                  }
                : null,
              isPinned,
              isSettled,
              isSnoozed,
              canSnoozeNow: canSnooze(thread, { now: new Date().toISOString() }),
              isRegeneratingTitle,
              isRunning:
                thread.session?.status === "running" && thread.session.activeTurnId != null,
              supports: {
                settlement: supportsSettlement,
                snooze: supportsSnooze,
                pinning: supportsPinning,
                titleRegeneration: supportsTitleRegeneration,
              },
              snoozePresets,
              agent,
            }),
            position,
          ),
        );
        if (clicked._tag === "Failure") return;
        if (clicked.value?.startsWith("snooze:")) {
          const preset =
            clicked.value === "snooze:custom"
              ? await requestCustomSnooze()
              : snoozePresets.find((candidate) => `snooze:${candidate.id}` === clicked.value);
          if (preset) attemptSnooze(threadRef, preset);
          return;
        }
        switch (clicked.value) {
          case "filter-by-project":
            // This item is the only scope control here, so picking the
            // already-scoped project again is the way back to all projects.
            if (threadProjectGroup) {
              setProjectScopeKey(
                projectScopeKey === threadProjectGroup.projectKey
                  ? null
                  : threadProjectGroup.projectKey,
              );
            }
            return;
          case "project-settings":
            if (threadProjectGroup) openProjectSettings(threadProjectGroup);
            return;
          case "new-thread-on-branch": {
            // Explicit branch carry-over: reuse the thread's worktree when it
            // has one, otherwise its branch on the local checkout.
            const result = await settlePromise(() =>
              handleNewThreadRef.current(scopeProjectRef(thread.environmentId, thread.projectId), {
                branch: thread.branch,
                worktreePath: thread.worktreePath,
                envMode: thread.worktreePath ? "worktree" : "local",
                startFromOrigin: false,
              }),
            );
            if (result._tag === "Failure") {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Could not create thread",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
            return;
          }
          case "settle":
            attemptSettle(threadRef);
            return;
          case "unsettle":
            attemptUnsettle(threadRef);
            return;
          case "unsnooze":
            attemptUnsnooze(threadRef);
            return;
          case "pin":
            attemptPin(threadRef);
            return;
          case "unpin":
            attemptUnpin(threadRef);
            return;
          case "rename":
            startThreadRename(threadRef, thread.title);
            return;
          case "regenerate-title": {
            if (isRegeneratingTitle) return;
            const result = await updateThreadMetadata({
              environmentId: threadRef.environmentId,
              input: { threadId: threadRef.threadId, regenerateTitle: true },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Failed to regenerate thread title",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
            return;
          }
          case "mark-unread":
            markThreadUnread(threadKey, thread.latestTurn?.completedAt);
            return;
          case "copy-path":
            if (!threadWorkspacePath) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Path unavailable",
                  description: "This thread does not have a workspace path to copy.",
                }),
              );
              return;
            }
            copyPathToClipboard(threadWorkspacePath, { path: threadWorkspacePath });
            return;
          case "copy-branch":
            if (thread.branch) {
              copyBranchToClipboard(thread.branch, { branch: thread.branch });
            }
            return;
          case "copy-thread-id":
            copyThreadIdToClipboard(thread.id, { threadId: thread.id });
            return;
          case "set-coordinator":
            await assistantActions.setCoordinator(threadRef);
            return;
          case "stop-agent":
            await assistantActions.stopAgent(threadRef);
            return;
          case "archive": {
            if (confirmThreadArchive) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(`Archive thread "${thread.title}"?`),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            let didArchive = false;
            const result = await archiveThread(threadRef, {
              onArchived: () => {
                didArchive = true;
              },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: didArchive
                    ? "Thread archived, but navigation failed"
                    : "Failed to archive thread",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
              return;
            }
            return;
          }
          case "delete": {
            if (confirmThreadDelete) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(
                  [
                    `Delete thread "${thread.title}"?`,
                    "This permanently clears conversation history for this thread.",
                  ].join("\n"),
                  { variant: "destructive" },
                ),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            const result = await deleteThread(threadRef);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Failed to delete thread",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
              return;
            }
            return;
          }
          default:
            return;
        }
      })();
    },
    [
      archiveThread,
      assistantActions,
      attemptPin,
      attemptSettle,
      attemptSnooze,
      attemptUnpin,
      attemptUnsettle,
      attemptUnsnooze,
      confirmThreadArchive,
      confirmThreadDelete,
      copyBranchToClipboard,
      copyPathToClipboard,
      copyThreadIdToClipboard,
      deleteThread,
      handleMultiSelectContextMenu,
      markThreadUnread,
      openProjectSettings,
      projectScopeKey,
      projectByKey,
      serverConfigs,
      setProjectScopeKey,
      startThreadRename,
      updateThreadMetadata,
      timestampFormat,
    ],
  );

  // Thread jump (cmd+3..9) and prev/next traversal reuse the same commands as
  // v1 — the keybinding layer is shared, only the ordered list differs.
  const routeTerminalOpen = useTerminalUiStateStore((state) =>
    routeThreadRef
      ? selectThreadTerminalUiState(state.terminalUiStateByThreadKey, routeThreadRef).terminalOpen
      : false,
  );
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || isCommandPaletteOpen() || isModelPickerOpen()) {
        return;
      }
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        context: {
          terminalFocus: isTerminalFocused(),
          terminalOpen: routeTerminalOpen,
          modelPickerOpen: isModelPickerOpen(),
        },
      });
      const navigateToThreadKey = (targetThreadKey: string | null) => {
        if (!targetThreadKey) return false;
        const targetThread = threadByKey.get(targetThreadKey);
        if (!targetThread) return false;
        event.preventDefault();
        event.stopPropagation();
        navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
        return true;
      };
      const traversalDirection = threadTraversalDirectionFromCommand(command);
      if (traversalDirection !== null) {
        navigateToThreadKey(
          resolveAdjacentThreadId({
            threadIds: orderedThreadKeys,
            currentThreadId: routeThreadKey,
            direction: traversalDirection,
          }),
        );
        return;
      }
      const jumpIndex = threadJumpIndexFromCommand(command ?? "");
      if (jumpIndex === null) return;
      navigateToThreadKey(orderedThreadKeys[jumpIndex] ?? null);
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [
    keybindings,
    navigateToThread,
    orderedThreadKeys,
    routeTerminalOpen,
    routeThreadKey,
    threadByKey,
  ]);

  // Same predicate as v1: hints show only while the held modifiers exactly
  // match a thread-jump binding. Adding Shift (screenshots) or Alt no
  // longer matches ⌘3..9, so the overlay hides for chords like ⌘⇧4.
  const shortcutModifiers = useShortcutModifierState();
  const terminalFocused = useTerminalFocus();
  const shouldShowJumpHintsNow = shouldShowThreadJumpHintsForModifiers(
    shortcutModifiers,
    keybindings,
    {
      platform: navigator.platform,
      context: {
        terminalFocus: terminalFocused,
        terminalOpen: routeTerminalOpen,
        modelPickerOpen: isModelPickerOpen(),
      },
    },
  );
  useEffect(() => {
    updateThreadJumpHintsVisibility(shouldShowJumpHintsNow);
  }, [shouldShowJumpHintsNow, updateThreadJumpHintsVisibility]);

  // New thread defaults to the project you're in (active thread's project,
  // falling back to the top project). Same as chat.new. Pick a different
  // project from the composer dropdown or the command palette's
  // "New thread in..." action.
  const handleNewThreadClick = useCallback(() => {
    if (isMobile) setOpenMobile(false);
    void startNewThreadFromContext({
      activeDraftThread: newThreadContext.activeDraftThread,
      activeThread: newThreadContext.activeThread ?? undefined,
      defaultProjectRef: newThreadContext.defaultProjectRef,
      handleNewThread: newThreadContext.handleNewThread,
    });
  }, [isMobile, newThreadContext, setOpenMobile]);
  const handleNewThreadInProject = useCallback(
    (project: SidebarProjectSnapshot) => {
      if (isMobile) setOpenMobile(false);
      void handleNewThreadRef.current(scopeProjectRef(project.environmentId, project.id));
    },
    [isMobile, setOpenMobile],
  );
  const handleNewProject = useCallback(() => {
    setProjectExpanded([SIDEBAR_PROJECTS_SECTION_KEY, SIDEBAR_REPOSITORIES_SECTION_KEY], true);
    openAddProjectCommandPalette();
  }, [openAddProjectCommandPalette, setProjectExpanded]);
  const handleNewAssistant = useCallback(() => {
    setProjectExpanded(SIDEBAR_ASSISTANTS_SECTION_KEY, true);
    openNewProject();
  }, [setProjectExpanded]);
  const openAssistantCoordinator = useCallback(
    (project: EnvironmentProject) => {
      const coordinatorThreadId = project.assistant?.coordinatorThreadId;
      if (coordinatorThreadId === undefined) return;
      void navigateToThread(scopeThreadRef(project.environmentId, coordinatorThreadId));
    },
    [navigateToThread],
  );
  const suppressFolderToggleRef = useRef(false);
  const consumeFolderToggleSuppression = useCallback(() => {
    if (!suppressFolderToggleRef.current) return false;
    suppressFolderToggleRef.current = false;
    return true;
  }, []);
  const handleRemoveProjectMembers = useCallback(
    async (project: SidebarProjectSnapshot, members: readonly SidebarProjectGroupMember[]) => {
      const api = readLocalApi();
      if (!api || members.length === 0) return;

      const memberKeys = new Set(members.map((member) => `${member.environmentId}:${member.id}`));
      const projectThreads = threads.filter((thread) =>
        memberKeys.has(`${thread.environmentId}:${thread.projectId}`),
      );
      const confirmed = await settlePromise(() =>
        api.dialogs.confirm(
          buildRemoveProjectConfirmMessage({
            members,
            groupDisplayName: project.displayName,
            groupMemberCount: project.memberProjects.length,
            threadCount: projectThreads.length,
            hasOtherMembers: false,
          }),
          { variant: "destructive" },
        ),
      );
      if (confirmed._tag === "Failure" || !confirmed.value) return;

      const routeThread =
        routeThreadRef === null
          ? null
          : (readThreadShell(routeThreadRef) ??
            threads.find(
              (thread) =>
                thread.environmentId === routeThreadRef.environmentId &&
                thread.id === routeThreadRef.threadId,
            ) ??
            null);
      const leaveRoute = routeBelongsToProjectMembers({
        members,
        routeThread,
        routeDraft: routeDraftThread,
      });

      for (const member of members) {
        const memberThreads = projectThreads.filter(
          (thread) =>
            thread.environmentId === member.environmentId && thread.projectId === member.id,
        );
        const result = await deleteProject({
          environmentId: member.environmentId,
          input: {
            projectId: member.id,
            force: true,
          },
        });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: `Failed to remove "${member.title}"`,
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
          }
          return;
        }
        clearRemovedProjectLocalState(
          scopeProjectRef(member.environmentId, member.id),
          memberThreads.map((thread) => scopeThreadRef(thread.environmentId, thread.id)),
        );
      }

      if (
        projectScopeKey === project.projectKey &&
        members.length === project.memberProjects.length
      ) {
        setProjectScopeKey(null);
      }
      if (leaveRoute) {
        void router.navigate({ to: "/", replace: true });
      }
    },
    [
      deleteProject,
      projectScopeKey,
      routeDraftThread,
      routeThreadRef,
      router,
      setProjectScopeKey,
      threads,
    ],
  );
  const handleProjectFolderContextMenu = useCallback(
    (project: SidebarProjectSnapshot, position: { x: number; y: number }) => {
      suppressFolderToggleRef.current = true;
      window.setTimeout(() => {
        suppressFolderToggleRef.current = false;
      }, 400);
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildProjectFolderActionMenuItems(project, {
              canConvert: (member) =>
                serverConfigs.get(member.environmentId)?.environment.capabilities.assistants ===
                true,
            }),
            position,
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        const action = resolveProjectFolderMenuAction(project, clicked.value);
        if (action === null) return;
        switch (action.kind) {
          case "project-settings":
            openProjectSettings(project);
            return;
          case "copy-path":
            copyPathToClipboard(action.member.workspaceRoot, {
              path: action.member.workspaceRoot,
            });
            return;
          case "convert":
            openConvertToProject(scopeProjectRef(action.member.environmentId, action.member.id));
            return;
          case "delete":
            await handleRemoveProjectMembers(project, action.members);
            return;
        }
      })();
    },
    [copyPathToClipboard, handleRemoveProjectMembers, openProjectSettings, serverConfigs],
  );
  // Standing and active agents under each Project, for drag and Alt+Arrow.
  const agentOrderSlots = useMemo(
    () =>
      settledViewOpen
        ? new Map()
        : indexAgentOrderSlots(assistantModels, {
            pinReorder: (environmentId) => {
              const capabilities = serverConfigs.get(environmentId)?.environment.capabilities;
              return capabilities?.threadPinning === true && capabilities.threadPinReorder === true;
            },
            activeReorder: (environmentId) =>
              serverConfigs.get(environmentId)?.environment.capabilities.threadActiveReorder ===
              true,
          }),
    [assistantModels, serverConfigs, settledViewOpen],
  );
  const applyAgentOrderMove = useCallback(
    (move: AgentOrderMove) => {
      const write = move.plan.section === "pinned" ? reorderPinnedThread : reorderActiveThread;
      // Every write patches the shell optimistically before it is sent, so
      // issuing them together re-sorts the Project once, with no hold state.
      void Promise.all(
        move.writes.map(({ threadRef, orderKey }) => write(threadRef, orderKey)),
      ).then((results) => {
        const failure = results.find(
          (result) => result._tag === "Failure" && !isAtomCommandInterrupted(result),
        );
        if (failure === undefined || failure._tag !== "Failure") return;
        const error = squashAtomCommandFailure(failure);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to reorder agents",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      });
    },
    [reorderActiveThread, reorderPinnedThread],
  );
  const handleAgentDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (event.over === null) return;
      const move = planAgentOrderMove({
        models: assistantModels,
        slots: agentOrderSlots,
        movedKey: String(event.active.id),
        target: { overKey: String(event.over.id) },
      });
      if (move !== null) applyAgentOrderMove(move);
    },
    [agentOrderSlots, applyAgentOrderMove, assistantModels],
  );
  const handleAgentMove = useCallback(
    (threadRef: ScopedThreadRef, direction: -1 | 1) => {
      const move = planAgentOrderMove({
        models: assistantModels,
        slots: agentOrderSlots,
        movedKey: scopedThreadKey(threadRef),
        target: { direction },
      });
      if (move !== null) applyAgentOrderMove(move);
    },
    [agentOrderSlots, applyAgentOrderMove, assistantModels],
  );
  const folderCollisionDetection = useCallback<CollisionDetection>(
    (args) => {
      const activeKey = String(args.active.id);
      if (assistantSortableIds.includes(activeKey)) {
        const scoped = {
          ...args,
          droppableContainers: args.droppableContainers.filter((container) =>
            assistantSortableIds.includes(String(container.id)),
          ),
        };
        const within = pointerWithin(scoped);
        return within.length > 0 ? within : closestCorners(scoped);
      }
      const acceptsAgentDrop = agentDropTargetFilter(agentOrderSlots, activeKey);
      if (acceptsAgentDrop !== null) {
        // An agent stays in its own Project and block: never another
        // Project, the Tasks section, or across the standing line.
        const scoped = {
          ...args,
          droppableContainers: args.droppableContainers.filter((container) =>
            acceptsAgentDrop(String(container.id)),
          ),
        };
        // Like a task, releasing outside the block cancels the move.
        return pointerWithin(scoped);
      }
      const source = projectThreadRowByKey.get(activeKey);
      const droppableContainers = args.droppableContainers.filter((container) => {
        const key = String(container.id);
        if (source === undefined) return sortableFolderIds.includes(key);
        const target = projectThreadRowByKey.get(key);
        return target?.projectKey === source.projectKey && target.section === source.section;
      });
      const scopedArgs = { ...args, droppableContainers };
      const pointerCollisions = pointerWithin(scopedArgs);
      if (pointerCollisions.length > 0) {
        return source === undefined
          ? pointerCollisions
          : pointerCollisions.filter(
              (collision) =>
                String(collision.id) === activeKey ||
                planProjectThreadReorder({
                  activeKey,
                  overKey: String(collision.id),
                  rows: projectThreadRows,
                  pinnedOrder: pinnedKeys,
                  activeOrder: activeKeys,
                  pinnedKeysById,
                  activeKeysById,
                  pinnedReorderableKeys: draggableThreadKeys,
                  activeReorderableKeys: activeReorderableThreadKeys,
                }) !== null,
            );
      }
      // Outside a task's project, releasing cancels the move.
      return source === undefined ? closestCorners(scopedArgs) : [];
    },
    [
      activeKeys,
      activeKeysById,
      agentOrderSlots,
      activeReorderableThreadKeys,
      assistantSortableIds,
      draggableThreadKeys,
      pinnedKeys,
      pinnedKeysById,
      projectThreadRowByKey,
      projectThreadRows,
      sortableFolderIds,
    ],
  );
  const handleFolderDragStart = useCallback(() => {
    suppressFolderToggleRef.current = true;
    listMotionRef.current?.suspend();
    setFolderDragActive(true);
  }, []);
  const handleFolderDragEnd = useCallback(
    (event: DragEndEvent) => {
      setFolderDragActive(false);
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      const folders = settledViewOpen ? settledProjectFolders : projectFolders;
      const activeFolder = folders.find((folder) => folder.projectKey === String(active.id));
      const overFolder = folders.find((folder) => folder.projectKey === String(over.id));
      if (!activeFolder?.project || !overFolder?.project) return;
      const visualOrder = folders.flatMap((folder) =>
        folder.project === null
          ? []
          : folder.project.memberProjects.map((member) => member.physicalProjectKey),
      );
      const known = new Set(visualOrder);
      const rest = orderedProjects.map(getProjectOrderKey).filter((key) => !known.has(key));
      setFolderOrderLocked(true);
      if (sidebarProjectSortOrder !== "manual") {
        updateSettings({ sidebarProjectSortOrder: "manual" });
      }
      // Synced order first: the drop is one key per folder, written to the servers that own
      // its projects. Folders on servers that predate it keep the local order below.
      const toEntry = (id: string, refs: readonly ScopedProjectRef[]): ArrangeEntry => ({
        id,
        members: refs.flatMap((ref) => {
          const project = projectByKey.get(`${ref.environmentId}:${ref.projectId}`);
          return project === undefined
            ? []
            : [
                {
                  environmentId: project.environmentId,
                  projectId: project.id,
                  orderKey: project.orderKey,
                  writable: readEnvironmentSupportsProjectReorder(project.environmentId),
                },
              ];
        }),
      });
      const visibleEntries = folders.flatMap((folder) =>
        folder.project === null
          ? []
          : [toEntry(folder.projectKey, folder.project.memberProjectRefs)],
      );
      const shownRefKeys = new Set(
        folders.flatMap((folder) =>
          (folder.project?.memberProjectRefs ?? []).map(
            (ref) => `${ref.environmentId}:${ref.projectId}`,
          ),
        ),
      );
      const hiddenEntries = orderedProjects
        .filter((project) => !shownRefKeys.has(`${project.environmentId}:${project.id}`))
        .map((project) =>
          toEntry(`hidden:${project.environmentId}:${project.id}`, [
            scopeProjectRef(project.environmentId, project.id),
          ]),
        );
      const writes = planEntryArrange({
        visible: visibleEntries,
        hidden: hiddenEntries,
        activeId: activeFolder.projectKey,
        overId: overFolder.projectKey,
      });
      if (writes !== null) {
        void writeProjectOrder(writes);
        return;
      }
      reorderProjects(
        [...visualOrder, ...rest],
        activeFolder.project.memberProjects.map((member) => member.physicalProjectKey),
        overFolder.project.memberProjects.map((member) => member.physicalProjectKey),
      );
    },
    [
      orderedProjects,
      projectByKey,
      projectFolders,
      reorderProjects,
      settledProjectFolders,
      settledViewOpen,
      sidebarProjectSortOrder,
      updateSettings,
      writeProjectOrder,
    ],
  );

  // Projects arrange one project per row. A drop is one key written to the owning server;
  // Projects on a server that predates synced order keep the local order.
  const arrangeAssistant = useCallback(
    (activeKey: string, overKey: string) => {
      const toEntry = (project: EnvironmentProject): ArrangeEntry => ({
        id: assistantExpansionKey(project.environmentId, project.id),
        members: [
          {
            environmentId: project.environmentId,
            projectId: project.id,
            orderKey: project.orderKey,
            writable: readEnvironmentSupportsProjectReorder(project.environmentId),
          },
        ],
      });
      const shown = new Set(assistantModels.map((model) => model.key));
      const writes = planEntryArrange({
        visible: assistantModels.map((model) => toEntry(model.entry.project)),
        hidden: projects
          .filter(
            (project) =>
              project.assistant != null &&
              !shown.has(assistantExpansionKey(project.environmentId, project.id)),
          )
          .map(toEntry),
        activeId: activeKey,
        overId: overKey,
      });
      if (writes !== null) {
        void writeProjectOrder(writes);
        return;
      }
      reorderAssistants(
        assistantModels.map((model) => model.key),
        activeKey,
        overKey,
      );
    },
    [assistantModels, projects, reorderAssistants, writeProjectOrder],
  );
  const handleAssistantDragEnd = useCallback(
    (event: DragEndEvent) => {
      setFolderDragActive(false);
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      arrangeAssistant(String(active.id), String(over.id));
    },
    [arrangeAssistant],
  );
  const handleAssistantMove = useCallback(
    (key: string, direction: -1 | 1) => {
      const order = assistantModels.map((model) => model.key);
      const neighbor = order[order.indexOf(key) + direction];
      if (neighbor !== undefined) arrangeAssistant(key, neighbor);
    },
    [arrangeAssistant, assistantModels],
  );

  const newThreadShortcutLabel =
    shortcutLabelForCommand(keybindings, "chat.new") ??
    shortcutLabelForCommand(keybindings, "chat.newLocal");
  const newThreadLabel = sidebarActionTooltip("New Chat", newThreadShortcutLabel);
  // The Assistant and Tasks rows stay pinned above the scrolling list.
  const showPinnedRows = !settledViewOpen && !isSearchingThreads;
  // The Assistant's pinned channels sit under its row, oldest pin first.
  const assistantChannels = (assistantPartition.globalAssistant?.agents ?? [])
    .filter((thread) => thread.pinnedAt != null && thread.archivedAt == null)
    .toSorted((a, b) => (a.pinnedAt ?? "").localeCompare(b.pinnedAt ?? ""));
  return (
    <>
      <SidebarChromeHeader isElectron={isElectron} />
      <SidebarContent
        className="gap-0 min-h-full"
        fixedHeader={
          threadSearchFieldVisible || showPinnedRows ? (
            // Lifted above the stage backdrop, whose fade bleeds below the
            // header and would otherwise paint across the search row's outline.
            <SidebarGroup className="relative z-[1] p-[var(--sidebar-content-inset)] pt-1.5 pb-0">
              {threadSearchFieldVisible ? (
                <SidebarThreadHeader
                  searchInputRef={threadSearchInputRef}
                  searchQuery={threadSearchQuery}
                  onSearchQueryChange={(value) => {
                    setThreadSearchQuery(value);
                    setActiveSearchResultIndex(0);
                  }}
                  onSearchKeyDown={handleThreadSearchKeyDown}
                  onSearchBlur={handleThreadSearchBlur}
                  isSearching={isSearchingThreads}
                  searchResultCount={threadSearchResults.length}
                  activeSearchResultIndex={activeSearchResultIndex}
                  onClearSearch={clearThreadSearch}
                />
              ) : null}
              {showPinnedRows ? (
                <ul
                  role="list"
                  className={cn("flex flex-col gap-px", threadSearchFieldVisible && "mt-1")}
                >
                  {showAssistantsSection ? (
                    <SidebarAssistantRow
                      isActive={
                        assistantPartition.globalAssistant != null &&
                        routeThreadRef !== null &&
                        threads.some(
                          (thread) =>
                            thread.id === routeThreadRef.threadId &&
                            thread.environmentId === routeThreadRef.environmentId &&
                            thread.projectId === assistantPartition.globalAssistant?.project.id,
                        )
                      }
                      hint={
                        showThreadJumpHints && assistantShortcutLabel ? (
                          <JumpHintBadge label={assistantShortcutLabel} />
                        ) : null
                      }
                    />
                  ) : null}
                  <SidebarTasksSection
                    hint={
                      showThreadJumpHints && tasksShortcutLabel ? (
                        <JumpHintBadge label={tasksShortcutLabel} />
                      ) : null
                    }
                  />
                </ul>
              ) : null}
            </SidebarGroup>
          ) : null
        }
      >
        <SidebarGroup
          className={cn(
            "flex-1 px-[var(--sidebar-content-inset)] pb-1 pt-[15px]",
            !shellCachesSettled && "invisible",
          )}
        >
          {isSearchingThreads ? (
            threadSearchResults.length > 0 ? (
              <TooltipProvider
                key="sidebar-thread-search-tooltips-150"
                delay={150}
                closeDelay={0}
                timeout={400}
              >
                <ul
                  id="sidebar-thread-search-results"
                  role="listbox"
                  aria-label="Thread search results"
                  className="flex flex-col gap-px"
                >
                  {threadSearchResults.map((thread, index) => {
                    const threadKey = scopedThreadKey(
                      scopeThreadRef(thread.environmentId, thread.id),
                    );
                    return (
                      <SidebarSearchResultRow
                        key={threadKey}
                        thread={thread}
                        project={
                          projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null
                        }
                        projectDisplayName={
                          projectDisplayNameByKey.get(
                            `${thread.environmentId}:${thread.projectId}`,
                          ) ?? null
                        }
                        environmentLabel={environmentLabelById.get(thread.environmentId) ?? null}
                        environmentMachine={
                          environmentMachineById.get(thread.environmentId) ?? "server"
                        }
                        providerEntryByInstanceId={
                          providerEntriesByEnvironment.get(thread.environmentId) ??
                          EMPTY_PROVIDER_ENTRIES
                        }
                        isHighlighted={activeSearchResultIndex === index}
                        isRouteActive={routeThreadKey === threadKey}
                        resultId={`sidebar-thread-search-result-${index}`}
                        onHighlight={() => setActiveSearchResultIndex(index)}
                        onSelect={() => selectThreadSearchResult(thread)}
                        onFileDropThreads={handleThreadFileDrop}
                      />
                    );
                  })}
                </ul>
              </TooltipProvider>
            ) : (
              <p
                role="status"
                className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground"
              >
                No threads found
              </p>
            )
          ) : null}
          {!isSearchingThreads ? (
            <TooltipProvider
              key="sidebar-thread-tooltips-150"
              delay={150}
              closeDelay={0}
              timeout={400}
            >
              <DndContext
                sensors={dndSensors}
                collisionDetection={folderCollisionDetection}
                modifiers={[
                  restrictToVerticalAxis,
                  ...(folderDragActive ? [] : [restrictToParentElement]),
                  restrictToFirstScrollableAncestor,
                ]}
                onDragStart={(event) => {
                  const id = String(event.active.id);
                  // Agents nest outside the list motion; nothing to suspend.
                  if (agentOrderSlots.has(id)) return;
                  if (sortableFolderIds.includes(id) || assistantSortableIds.includes(id)) {
                    handleFolderDragStart();
                    return;
                  }
                  handleThreadDragStart(event);
                }}
                onDragOver={(event) => {
                  const id = String(event.active.id);
                  if (
                    agentOrderSlots.has(id) ||
                    sortableFolderIds.includes(id) ||
                    assistantSortableIds.includes(id)
                  ) {
                    return;
                  }
                  handleThreadDragOver(event);
                }}
                onDragCancel={() => setFolderDragActive(false)}
                onDragEnd={(event) => {
                  const id = String(event.active.id);
                  if (agentOrderSlots.has(id)) {
                    handleAgentDragEnd(event);
                    return;
                  }
                  if (sortableFolderIds.includes(id)) {
                    handleFolderDragEnd(event);
                    return;
                  }
                  if (assistantSortableIds.includes(id)) {
                    handleAssistantDragEnd(event);
                    return;
                  }
                  handleThreadDragEnd(event);
                }}
              >
                <SidebarDragLifecycle onUnmount={cancelThreadDrag} />
                <SortableContext items={sortableFolderIds} strategy={verticalListSortingStrategy}>
                  <ul
                    ref={attachListMotionRef}
                    role="list"
                    className={cn(
                      "relative flex flex-col gap-px",
                      (settledViewOpen ? settledProjectFolders : projectFolders).length > 0 &&
                        "flex-1",
                    )}
                  >
                    {(() => {
                      const renderThreadRowInner = (
                        thread: EnvironmentThreadShell,
                        section: SidebarSection,
                        sortable?: SortableThreadRowBag,
                        agentOrder?: { readonly onMove: typeof handleAgentMove },
                        finishedMark?: boolean,
                      ) => {
                        const threadKey = scopedThreadKey(
                          scopeThreadRef(thread.environmentId, thread.id),
                        );
                        const rowVariant = "slim" as const;
                        return (
                          <SidebarThreadRow
                            // Fade between card and compact rows while the outer
                            // sortable wrapper keeps its identity during a drag.
                            key={`${threadKey}:${rowVariant}`}
                            thread={thread}
                            variant={rowVariant}
                            // Snoozed rows wake, settled rows un-settle, and cards settle.
                            variantAction={
                              section === "snoozed"
                                ? "unsnooze"
                                : section === "settled"
                                  ? "unsettle"
                                  : "settle"
                            }
                            // Coordinators and standing agents never settle.
                            settlementSupported={
                              serverConfigs.get(thread.environmentId)?.environment.capabilities
                                .threadSettlement === true &&
                              !isAssistantSettlementExempt(
                                projectByKey.get(`${thread.environmentId}:${thread.projectId}`),
                                thread,
                              )
                            }
                            snoozeSupported={
                              serverConfigs.get(thread.environmentId)?.environment.capabilities
                                .threadSnooze === true
                            }
                            pinningSupported={
                              serverConfigs.get(thread.environmentId)?.environment.capabilities
                                .threadPinning === true
                            }
                            isPinned={thread.pinnedAt != null}
                            sortable={sortable}
                            dropVerb={
                              dragState?.activeKey === threadKey
                                ? resolveSidebarDropVerb(dragState.activeSection, dragTargetSection)
                                : null
                            }
                            // A dragged agent never changes block, so a standing
                            // agent keeps its pin while it moves.
                            dragOverPinned={
                              agentOrder !== undefined ||
                              (dragState?.activeKey === threadKey && dragTargetSection === "pinned")
                            }
                            snoozeWakeLabelText={
                              section === "snoozed" && thread.snoozedUntil != null
                                ? snoozeWakeLabel(thread.snoozedUntil, {
                                    now: new Date().toISOString(),
                                  })
                                : null
                            }
                            // All sections: a woken thread can classify straight
                            // into the settled tail (PR merged while snoozed), and
                            // the wake signal must survive the trip. Still-snoozed
                            // rows resolve to null on their own.
                            wokeAt={threadWokeAt(thread, { now: snoozeNow })}
                            isActive={routeThreadKey === threadKey}
                            openPullRequestsInRightPanel={routeThreadRef !== null}
                            jumpLabel={
                              showThreadJumpHints ? (jumpLabelByKey.get(threadKey) ?? null) : null
                            }
                            currentEnvironmentId={primaryEnvironmentId}
                            environmentLabel={
                              environmentLabelById.get(thread.environmentId) ?? null
                            }
                            environmentMachine={
                              environmentMachineById.get(thread.environmentId) ?? "server"
                            }
                            project={
                              projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ??
                              null
                            }
                            projectDisplayName={
                              projectDisplayNameByKey.get(
                                `${thread.environmentId}:${thread.projectId}`,
                              ) ?? null
                            }
                            providerEntryByInstanceId={
                              providerEntriesByEnvironment.get(thread.environmentId) ??
                              EMPTY_PROVIDER_ENTRIES
                            }
                            timestampFormat={timestampFormat}
                            onThreadClick={handleThreadClick}
                            onThreadActivate={navigateToThread}
                            onStartRename={startThreadRename}
                            onRenameTitleChange={setRenamingTitle}
                            onCommitRename={commitThreadRename}
                            onCancelRename={cancelThreadRename}
                            isRenaming={renamingThreadKey === threadKey}
                            renamingTitle={renamingThreadKey === threadKey ? renamingTitle : ""}
                            onContextMenu={handleThreadContextMenu}
                            onSettle={attemptSettle}
                            onUnsettle={attemptUnsettle}
                            onSnooze={attemptSnooze}
                            onUnsnooze={attemptUnsnooze}
                            onUnpin={attemptUnpin}
                            onAcknowledgeWoke={acknowledgeWoke}
                            onFileDropThreads={handleThreadFileDrop}
                            onMove={agentOrder?.onMove}
                            finishedMark={finishedMark}
                          />
                        );
                      };
                      const renderThreadRow = (
                        thread: EnvironmentThreadShell,
                        section: SidebarSection,
                      ) => {
                        const threadKey = scopedThreadKey(
                          scopeThreadRef(thread.environmentId, thread.id),
                        );
                        const canReorder =
                          section === "pinned"
                            ? draggableThreadKeys.has(threadKey)
                            : section === "active" && activeReorderableThreadKeys.has(threadKey);
                        return (
                          <SortableThreadRow
                            key={threadKey}
                            id={threadKey}
                            disabled={
                              settledViewOpen ||
                              !canReorder ||
                              optimisticDrop !== null ||
                              renamingThreadKey === threadKey
                            }
                          >
                            {(sortable) =>
                              renderThreadRowInner(thread, section, sortable, undefined, true)
                            }
                          </SortableThreadRow>
                        );
                      };
                      const folders = settledViewOpen ? settledProjectFolders : projectFolders;
                      const items: ReactNode[] = [];
                      if (!settledViewOpen) {
                        // The Assistant and Tasks rows are pinned above. The Assistant's pinned
                        // channels lead the list, right under them; then Projects, Workspaces.
                        if (showAssistantsSection && assistantChannels.length > 0) {
                          items.push(
                            <ul
                              key="global-assistant-channels"
                              aria-label="Assistant channels"
                              className="ml-4 flex flex-col gap-px"
                            >
                              {assistantChannels.map((thread) =>
                                renderThreadRowInner(thread, "pinned"),
                              )}
                            </ul>,
                          );
                        }
                        if (showAssistantsSection) {
                          if (!assistantsSectionExpanded) {
                            items.push(
                              <SidebarListSectionHeader
                                key="assistants-section"
                                title="Projects"
                                actionLabel="New Project"
                                onAction={canCreateAssistants ? handleNewAssistant : null}
                                collapsed
                                onToggleCollapsed={toggleAssistantsSection}
                                rollupStatus={assistantsRollupStatus}
                              >
                                <PlusIcon aria-hidden className="size-3.5" />
                              </SidebarListSectionHeader>,
                            );
                          } else {
                            items.push(
                              <SortableContext
                                key="assistants"
                                items={assistantSortableIds}
                                strategy={verticalListSortingStrategy}
                              >
                                <SidebarAssistantsSection
                                  models={assistantModels}
                                  snapshotByKey={assistantGroupByKey}
                                  expandedKeys={expandedAssistantKeys}
                                  primaryEnvironmentId={primaryEnvironmentId}
                                  routeThreadKey={routeThreadKey}
                                  routeDraft={routeDraftThread ?? null}
                                  onOpenCoordinator={openAssistantCoordinator}
                                  onRenameProject={assistantActions.rename}
                                  renderJumpHint={(coordinatorKey) => {
                                    const label = showThreadJumpHints
                                      ? jumpLabelByKey.get(coordinatorKey)
                                      : undefined;
                                    return label ? <JumpHintBadge label={label} /> : null;
                                  }}
                                  renderDrafts={(snapshot) => (
                                    <SidebarDraftBlock
                                      project={snapshot}
                                      routeDraftId={routeDraftIdForRows}
                                      onNavigateToDraft={navigateToDraft}
                                    />
                                  )}
                                  // Standing and active agents arrange within their
                                  // own Project; other agents render still.
                                  renderThreadRow={(thread, section) => {
                                    const threadKey = scopedThreadKey(
                                      scopeThreadRef(thread.environmentId, thread.id),
                                    );
                                    const slot = agentOrderSlots.get(threadKey);
                                    if (slot === undefined) {
                                      return renderThreadRowInner(thread, section);
                                    }
                                    return (
                                      <SortableThreadRow
                                        key={threadKey}
                                        id={threadKey}
                                        disabled={
                                          !slot.reorderable || renamingThreadKey === threadKey
                                        }
                                      >
                                        {(sortable) =>
                                          renderThreadRowInner(
                                            thread,
                                            section,
                                            sortable,
                                            slot.reorderable
                                              ? { onMove: handleAgentMove }
                                              : undefined,
                                          )
                                        }
                                      </SortableThreadRow>
                                    );
                                  }}
                                  sortable={!settledViewOpen}
                                  consumeDragSuppression={consumeFolderToggleSuppression}
                                  onMove={handleAssistantMove}
                                />
                              </SortableContext>,
                            );
                          }
                        }
                        if (showAssistantsSection && canCreateAssistants) {
                          items.push(
                            <li key="new-project" className="list-none">
                              <button
                                type="button"
                                aria-label="New Project"
                                onClick={handleNewAssistant}
                                className="flex h-8 w-full items-center gap-2.5 rounded-[var(--r-row)] pl-2.5 pr-2 text-left workbench-sidebar-row-type text-[var(--text-3)] outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <PlusIcon aria-hidden className="mx-0.5 size-4" />
                                New
                              </button>
                            </li>,
                          );
                        }
                        if (
                          !showAssistantsSection ||
                          workspaceProjects.length > 0 ||
                          visibleDraftSessionCount > 0
                        ) {
                          items.push(
                            <SidebarListSectionHeader
                              key="projects-section"
                              title="Workspaces"
                              actionLabel="Add workspace"
                              onAction={handleNewProject}
                              collapsed={!tasksSectionExpanded}
                              onToggleCollapsed={() =>
                                setProjectExpanded(
                                  [SIDEBAR_PROJECTS_SECTION_KEY, SIDEBAR_REPOSITORIES_SECTION_KEY],
                                  !tasksSectionExpanded,
                                )
                              }
                              rollupStatus={tasksRollupStatus}
                            >
                              <FolderPlusIcon aria-hidden className="size-3.5" />
                            </SidebarListSectionHeader>,
                          );
                        }
                      } else {
                        items.push(
                          <li key="settled-view-header" className="list-none">
                            <div className="flex h-[var(--thread-row-h)] items-center gap-2 px-2 workbench-sidebar-thread-type">
                              <span className="min-w-0 flex-1 truncate text-[length:1em] leading-tight text-sidebar-muted-foreground">
                                Settled
                              </span>
                              <button
                                type="button"
                                aria-label="Exit settled threads"
                                className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring"
                                onClick={() => setSettledViewOpen(false)}
                              >
                                <XIcon aria-hidden className="size-3.5" />
                              </button>
                            </div>
                          </li>,
                        );
                        if (settledAssistantModels.length > 0) {
                          items.push(
                            <SidebarSettledGroupLabel key="settled-projects" title="Projects" />,
                          );
                          for (const model of settledAssistantModels) {
                            items.push(
                              <SidebarProjectFolderBlock
                                key={`settled-project:${model.key}`}
                                project={null}
                                projectKey={`settled-${model.key}`}
                                displayName={model.entry.project.title}
                                leadingIcon={
                                  <ProjectFavicon
                                    project={model.entry.project}
                                    className="size-5 shrink-0"
                                  />
                                }
                                rollupThreads={EMPTY_THREADS}
                                containsActiveThread={
                                  routeThreadKey !== null &&
                                  model.sections.settled.some(
                                    (thread) =>
                                      scopedThreadKey(
                                        scopeThreadRef(thread.environmentId, thread.id),
                                      ) === routeThreadKey,
                                  )
                                }
                              >
                                {model.sections.settled.map((thread) =>
                                  renderThreadRowInner(thread, "settled"),
                                )}
                              </SidebarProjectFolderBlock>,
                            );
                          }
                          if (folders.length > 0) {
                            items.push(
                              <SidebarSettledGroupLabel key="settled-tasks" title="Workspaces" />,
                            );
                          }
                        }
                      }
                      for (const folder of folders) {
                        if (!settledViewOpen && !tasksSectionExpanded) break;
                        items.push(
                          <SidebarProjectFolderBlock
                            key={folder.projectKey}
                            project={folder.project}
                            projectKey={folder.projectKey}
                            displayName={folder.displayName}
                            rollupThreads={folder.entries.flatMap((entry) =>
                              entry.section === "pinned" || entry.section === "active"
                                ? [entry.thread]
                                : [],
                            )}
                            branch={
                              folder.entries.find((entry) => entry.thread.branch !== null)?.thread
                                .branch ?? null
                            }
                            runCount={folder.entries.length}
                            containsActiveThread={
                              folder.entries.some(
                                (entry) =>
                                  scopedThreadKey(
                                    scopeThreadRef(entry.thread.environmentId, entry.thread.id),
                                  ) === routeThreadKey,
                              ) ||
                              (!settledViewOpen &&
                                routeDraftThread != null &&
                                folder.project?.memberProjectRefs.some(
                                  (ref) =>
                                    ref.environmentId === routeDraftThread.environmentId &&
                                    ref.projectId === routeDraftThread.projectId,
                                ) === true)
                            }
                            sortable={!settledViewOpen && folder.project !== null}
                            consumeToggleSuppression={consumeFolderToggleSuppression}
                            onNewThreadInProject={
                              settledViewOpen ? undefined : handleNewThreadInProject
                            }
                            onProjectContextMenu={handleProjectFolderContextMenu}
                          >
                            {!settledViewOpen && folder.project !== null ? (
                              <SidebarDraftBlock
                                project={folder.project}
                                routeDraftId={routeDraftIdForRows}
                                onNavigateToDraft={navigateToDraft}
                              />
                            ) : null}
                            {(["pinned", "active", "snoozed", "settled"] as const).map(
                              (section) => {
                                const entries = folder.entries.filter(
                                  (entry) => entry.section === section,
                                );
                                return (
                                  <SortableContext
                                    key={section}
                                    items={entries.map(({ thread }) =>
                                      scopedThreadKey(
                                        scopeThreadRef(thread.environmentId, thread.id),
                                      ),
                                    )}
                                    strategy={verticalListSortingStrategy}
                                  >
                                    {entries.map((entry) =>
                                      renderThreadRow(entry.thread, entry.section),
                                    )}
                                  </SortableContext>
                                );
                              },
                            )}
                          </SidebarProjectFolderBlock>,
                        );
                      }
                      return items;
                    })()}
                  </ul>
                </SortableContext>
              </DndContext>
            </TooltipProvider>
          ) : null}
          {!isSearchingThreads &&
          !settledViewOpen &&
          !showAssistantsSection &&
          tasksSectionExpanded &&
          visibleDraftSessionCount === 0 &&
          workspaceProjects.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground/60">
              <span>No workspaces yet</span>
              <button
                type="button"
                onClick={openAddProjectCommandPalette}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-[11px] font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
              >
                <PlusIcon className="-mx-0.5 size-3" />
                Add workspace
              </button>
            </div>
          ) : null}
          {!isSearchingThreads &&
          settledViewOpen &&
          settledThreads.length === 0 &&
          settledAssistantModels.length === 0 ? (
            <div className="px-2 py-6 text-center text-xs text-muted-foreground/60">
              No settled threads
            </div>
          ) : null}
        </SidebarGroup>
      </SidebarContent>
      <SidebarChromeFooter
        settledViewOpen={settledViewOpen}
        onToggleSettledView={toggleSettledView}
      >
        <MenuItem
          disabled={projects.length === 0}
          onClick={handleNewThreadClick}
          data-testid="sidebar-new-chat"
        >
          <SquarePenIcon />
          {newThreadLabel}
        </MenuItem>
        <MenuItem onClick={toggleThreadSearch} data-testid="sidebar-search">
          <SearchIcon />
          Search threads
        </MenuItem>
        <MenuItem onClick={handleNewProject}>
          <FolderPlusIcon />
          Add workspace
        </MenuItem>
        {showAssistantsSection ? (
          <MenuItem onClick={toggleAssistantsSection}>
            <FolderIcon />
            {assistantsSectionExpanded ? "Collapse Projects" : "Expand Projects"}
          </MenuItem>
        ) : null}
      </SidebarChromeFooter>
    </>
  );
}
