import { browserSupport } from "../browser/browserSupport";
import { StatusToggle } from "../status/PhoneStatusIcons";
import type { NativeStackHeaderItem } from "@react-navigation/native-stack";
import type { StatusCardTarget } from "@cp/client-runtime/state/projectSummary";
import { phoneHeaderTarget, phoneBoard, statusHeaderItems } from "../status/phoneStatus.logic";
import { coordinatorActivity, findAgentTitle } from "@cp/client-runtime/state/coordinator-activity";
import { quietMobileHistory, cardForDecision } from "./quietThread";
import { QuietThreadSummary, QuietInline, useQuietDeck } from "./QuietThreadSummary";
import { useQuietClock, useQuietRetry } from "./useQuietRead";
import { quietAutoDecision, quietReceiptLabel } from "@cp/contracts";
import { useMinuteNow } from "../../lib/useMinuteNow";
import { makeTurnCommandMetadata } from "../../lib/commandMetadata";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import {
  getComposerDraftSnapshot,
  clearComposerDraftContent,
} from "../../state/use-composer-drafts";
import { useWorktreeSetup } from "./use-worktree-setup";
import { worktreeSetupAgentStarted } from "@cp/client-runtime/worktree-setup";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import {
  CommonActions,
  StackActions,
  useFocusEffect,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { HeaderHeightContext } from "@react-navigation/elements";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import * as Option from "effect/Option";
import {
  assistantThreadRole,
  CommandId,
  MessageId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ThreadId,
  type ProjectScript,
} from "@cp/contracts";
import { requestOlderThreadTurns, threadHasOlderTurns } from "@cp/client-runtime/state/threads";
import {
  projectScriptCwd,
  projectScriptRuntimeEnv,
  resolveProjectScripts,
} from "@cp/shared/projectScripts";
import { Pressable, Alert, Platform, ScrollView, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useWorkspaceState } from "../../state/workspace";
import { remoteAgentConnectionHint } from "@cp/client-runtime/state/assistants";
import { readThreadShells, useProjects } from "../../state/entities";
import { useEnvironmentShellState } from "../../state/shell";
import { restoredNewTaskDraftKey } from "../../state/new-task-draft-key";
import { clearPendingThreadCreationOutcome } from "../../state/pending-thread-creation";
import { recoverFailedThreadDraft } from "../../state/recover-failed-thread-draft";
import { useEnvironmentQuery } from "../../state/query";
import { dismissGitActionResult, useGitActionProgress } from "../../state/use-vcs-action-state";
import { vcsEnvironment } from "../../state/vcs";
import { AppText } from "../../components/AppText";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { EmptyState } from "../../components/EmptyState";
import {
  AndroidHeaderIconButton,
  AndroidScreenHeader,
  type AndroidHeaderAction,
} from "../../components/AndroidScreenHeader";
import { AndroidWorkspaceSidebarButton } from "../layout/workspace-sidebar-toolbar";
import { LoadingScreen } from "../../components/LoadingScreen";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { sidebarThreadReadAt } from "@cp/client-runtime/state/thread-status";
import { markThreadVisited } from "../../state/thread-visits";
import { isIPhone } from "../../lib/isIPhone";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { connectionTone } from "../connection/connectionTone";
import {
  useRemoteConnections,
  useRemoteConnectionStatus,
  useRemoteEnvironmentRuntime,
} from "../../state/use-remote-environment-registry";
import { useKnownTerminalSessions } from "../../state/use-terminal-session";
import { useSelectedThreadDetailState } from "../../state/use-thread-detail";
import { useThreadSelection } from "../../state/use-thread-selection";
import { GitActionProgressOverlay } from "./GitActionProgressOverlay";
import {
  buildTerminalMenuSessions,
  nextOpenTerminalId,
  resolveProjectScriptTerminalId,
} from "../terminal/terminalMenu";
import {
  resolvePreferredThreadWorktreePath,
  stagePendingTerminalLaunch,
} from "../terminal/terminalLaunchContext";
import { terminalDebugLog } from "../terminal/terminalDebugLog";
import { ThreadDetailScreen, type ThreadDetailScreenProps } from "./ThreadDetailScreen";
import { AssistantHeaderTitle } from "../assistant/AssistantHeaderTitle";
import { useAssistantScreen } from "../assistant/useAssistantScreen";
import { PHONE_TAB_BAR_COMPOSER_LIFT, PhoneTabBar, PhoneTopBand } from "../layout/PhoneTabBar";
import {
  coordinatorTitleMaxWidth,
  isThreadHeaderBackVisible,
  shouldShowProjectHeaderTitle,
} from "../projects/projectPhoneChrome.logic";
import { useProjectPhoneChrome } from "../projects/useProjectPhoneChrome";
import {
  ThreadGitControls,
  useThreadGitCenterHeaderItems,
  useThreadGitRightHeaderItems,
} from "./ThreadGitControls";
import { GitOverviewSheet } from "./git/GitOverviewSheet";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectedThreadGitActions } from "../../state/use-selected-thread-git-actions";
import { threadGitHeaderMode } from "../projects/assistantThreadHeader";
import { useSelectedThreadRequests } from "../../state/use-selected-thread-requests";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useThreadComposerState } from "../../state/use-thread-composer-state";
import { threadEnvironment } from "../../state/threads";
import { projectThreadContentPresentation } from "./threadContentPresentation";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import {
  useAdaptiveWorkspaceLayout,
  useAdaptiveWorkspacePaneRole,
  useRegisterWorkspaceInspector,
} from "../layout/AdaptiveWorkspaceLayout";
import { withNativeGlassHeaderItem } from "../layout/native-glass-header-items";
import { phoneMenuHeaderItem } from "../layout/phone-menu-header-item";
import { ThreadFileNavigatorPane } from "../files/thread-file-navigator-pane";
import {
  ThreadInspectorContentStack,
  type ThreadInspectorMode,
} from "./thread-inspector-content-stack";
import { threadRouteIsHydrating } from "./thread-route-hydration";
import { assistantHeaderToolbarItems } from "../projects/assistantHeaderToolbar";
import {
  useAssistantFeedTimeline,
  useAssistantThreadHeader,
} from "../projects/useAssistantThreadView";
import { ReplyTitleProvider } from "./ComposerReplyBar";
import { ThreadTasksFooter } from "../tasks/ThreadTaskAccessories";
import { useThreadTaskProposalAccessory } from "../tasks/ThreadTaskProposals";

interface ThreadInspectorSelection {
  readonly routeThreadIdentity: string | null;
  readonly mode: ThreadInspectorMode;
}

type NativeHeaderItems = ReadonlyArray<Record<string, unknown>>;

function InspectorPaneRoleActivation() {
  useAdaptiveWorkspacePaneRole("inspector");
  return null;
}

function firstRouteParam(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }

  return value ?? null;
}

function OpeningThreadLoadingScreen() {
  return <LoadingScreen message="Opening thread…" variant="chat" />;
}

type ThreadRouteScreenRouteProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
  /** Set when the iPhone tab bar opens the Assistant, so the route snaps in like a tab. */
  readonly tab?: "assistant";
  /** Set when Home opens a Project coordinator on iPhone, hiding the back button on frame 1. */
  readonly projectCoordinator?: boolean;
  readonly decisionsOpen?: boolean;
  readonly statusCard?: StatusCardTarget;
}>;

interface ThreadRouteScreenProps extends ThreadRouteScreenRouteProps {
  readonly onReturnToThread?: () => void;
  readonly renderInspector?: (headerInset: number) => ReactNode;
}

/** Shows recovery only after the target route has reached a terminal unavailable state. */
function ThreadUnavailableScreen(props: {
  readonly detail?: string;
  readonly actionLabel: string;
  readonly onAction: () => void;
}) {
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        flexGrow: 1,
        justifyContent: "center",
        paddingHorizontal: 24,
        paddingVertical: 32,
      }}
      className="bg-screen flex-1"
    >
      <EmptyState
        title="Thread unavailable"
        detail={props.detail ?? "This thread is not available in the current mobile snapshot."}
        actionLabel={props.actionLabel}
        onAction={props.onAction}
      />
    </ScrollView>
  );
}

export function ThreadRouteScreen(props: ThreadRouteScreenProps) {
  const { state: workspaceState } = useWorkspaceState();
  const { connectionState } = useRemoteConnectionStatus();
  const { selectedThread } = useThreadSelection();
  const params = props.route.params;
  const environmentIdRaw = firstRouteParam(params.environmentId);
  const threadIdRaw = firstRouteParam(params.threadId);
  const environmentId = environmentIdRaw ? EnvironmentId.make(environmentIdRaw) : null;
  const routeEnvironmentRuntime = useRemoteEnvironmentRuntime(environmentId);
  const routeEnvironmentShellState = useEnvironmentShellState(environmentId);
  const projects = useProjects();
  const { onReconnectEnvironment } = useRemoteConnections();
  const navigation = useNavigation();
  const routeConnectionState =
    routeEnvironmentRuntime?.connectionState ?? (environmentId ? "available" : connectionState);
  const routeThreadKey =
    environmentId !== null && threadIdRaw !== null
      ? scopedThreadKey(environmentId, ThreadId.make(threadIdRaw))
      : null;
  const selectedThreadKey =
    selectedThread === null
      ? null
      : scopedThreadKey(selectedThread.environmentId, selectedThread.id);
  const selectedThreadDetailState = useSelectedThreadDetailState();

  if (environmentId === null || threadIdRaw === null) {
    return <OpeningThreadLoadingScreen />;
  }

  if (
    routeConnectionState !== "connected" &&
    !workspaceState.isLoadingConnections &&
    !(selectedThreadKey === routeThreadKey && Option.isSome(selectedThreadDetailState.data))
  ) {
    for (const project of projects) {
      const agent = project.remoteAgents?.find(
        (placement) => placement.machineId === environmentId && placement.threadId === threadIdRaw,
      );
      if (agent) {
        return (
          <ThreadUnavailableScreen
            detail={
              remoteAgentConnectionHint(agent, routeEnvironmentRuntime?.connectionState, false) +
              "."
            }
            actionLabel="Open Connections"
            onAction={() =>
              navigation.navigate("SettingsSheet", {
                screen: "SettingsContent",
                params: { screen: "SettingsEnvironments" },
              })
            }
          />
        );
      }
    }
  }

  // Render the full thread chrome (header, feed, composer) as soon as the
  // thread SHELL is known — no blocking on message detail. The feed shows a
  // loading placeholder while messages fetch, the floating pill above the
  // composer reports loading/syncing, and the composer's connection pill
  // reports connecting/reconnecting status.
  if (selectedThread !== null && selectedThreadKey === routeThreadKey) {
    return <ThreadRouteContent {...props} selectedThreadDetailState={selectedThreadDetailState} />;
  }

  const stillHydrating = threadRouteIsHydrating({
    isLoadingConnections: workspaceState.isLoadingConnections,
    connectionState: routeConnectionState,
    shellStatus: routeEnvironmentShellState.status,
    shellHasError: Option.isSome(routeEnvironmentShellState.error),
    detailStatus: selectedThreadDetailState.status,
    detailHasError: Option.isSome(selectedThreadDetailState.error),
  });

  if (stillHydrating) {
    return <OpeningThreadLoadingScreen />;
  }

  return (
    <ThreadUnavailableScreen
      actionLabel={
        routeEnvironmentRuntime === null
          ? "Manage environments"
          : routeEnvironmentRuntime.signInEnded
            ? "Pair again"
            : "Reconnect environment"
      }
      onAction={() => {
        if (routeEnvironmentRuntime?.signInEnded) {
          navigation.navigate("ConnectionsNew");
          return;
        }
        if (routeEnvironmentRuntime !== null) {
          onReconnectEnvironment(environmentId);
          return;
        }
        navigation.navigate("SettingsSheet", {
          screen: "SettingsContent",
          params: { screen: "SettingsEnvironments" },
        });
      }}
    />
  );
}

function ThreadRouteContent(
  props: ThreadRouteScreenProps & {
    readonly selectedThreadDetailState: ReturnType<typeof useSelectedThreadDetailState>;
  },
) {
  const { themeAppearance, themeVariables } = useAppearancePreferences();
  const headerColor = themeVariables["--color-header"];
  const {
    fileInspector,
    layout,
    panes,
    showAuxiliaryPane,
    toggleAuxiliaryPane,
    togglePrimarySidebar,
  } = useAdaptiveWorkspaceLayout();
  const { connectionState } = useRemoteConnectionStatus();
  const { onReconnectEnvironment } = useRemoteConnections();
  const {
    selectedThread,
    selectedThreadCreation,
    selectedThreadProject,
    selectedEnvironmentConnection,
  } = useThreadSelection();
  const selectedThreadDetailState = props.selectedThreadDetailState;
  const selectedThreadDetail = Option.getOrNull(selectedThreadDetailState.data);
  const readAt = selectedThread ? sidebarThreadReadAt(selectedThread) : null;
  useFocusEffect(
    useCallback(() => {
      if (selectedThread === null) return;
      markThreadVisited(
        scopedThreadKey(selectedThread.environmentId, selectedThread.id),
        readAt ?? new Date().toISOString(),
      );
    }, [selectedThread?.environmentId, selectedThread?.id, readAt]),
  );
  // "Load earlier turns" header state for windowed (paginated) thread loads.
  const loadEarlierTurns = useMemo(() => {
    if (selectedThread === null || !threadHasOlderTurns(selectedThreadDetailState)) {
      return null;
    }
    return {
      loading:
        selectedThreadDetailState.page._tag === "Some" &&
        selectedThreadDetailState.page.value.loadingOlder,
      onLoadEarlier: () => {
        requestOlderThreadTurns(selectedThread.environmentId, selectedThread.id);
      },
    };
  }, [selectedThread, selectedThreadDetailState]);
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const composer = useThreadComposerState();
  const gitMode = threadGitHeaderMode(
    assistantThreadRole(selectedThreadProject, selectedThread?.id),
    selectedThread?.worktreePath ?? null,
  );
  const gitActions = useSelectedThreadGitActions(gitMode);
  const requests = useSelectedThreadRequests();
  const interruptThreadTurn = useAtomCommand(threadEnvironment.interruptTurn, "thread interrupt");
  const navigation = useNavigation();
  const params = props.route.params;
  const environmentIdRaw = firstRouteParam(params.environmentId);
  const environmentId = environmentIdRaw ? EnvironmentId.make(environmentIdRaw) : null;
  const threadId = firstRouteParam(params.threadId);
  const routeThreadIdentity =
    environmentIdRaw !== null && threadId !== null ? `${environmentIdRaw}:${threadId}` : null;
  /* ─── Git status for native header trigger ───────────────────────── */
  const gitStatus = useEnvironmentQuery(
    gitMode === "header" && selectedThread !== null && selectedThreadCwd !== null
      ? vcsEnvironment.status({
          environmentId: selectedThread.environmentId,
          input: { cwd: selectedThreadCwd },
        })
      : null,
  );
  // A Project's coordinator and Local agents hide git and PR controls; the
  // coordinator adds Memory and its Project menu, an agent names its Project.
  const leaveDeletedThread = useCallback(() => {
    if (navigation.canGoBack()) navigation.goBack();
    else navigation.dispatch(StackActions.replace("Home"));
  }, [navigation]);
  const assistantHeader = useAssistantThreadHeader({
    project: selectedThreadProject,
    thread: selectedThread,
    isGitRepo: gitStatus.data?.isRepo ?? true,
    onProjectDeleted: leaveDeletedThread,
  });
  const { showGitControls } = assistantHeader;
  const assistantToolbarItems = useMemo(
    () => assistantHeaderToolbarItems(assistantHeader.iosItems),
    [assistantHeader.iosItems],
  );
  const assistantTimeline = useAssistantFeedTimeline(
    selectedThreadProject,
    selectedThread?.id ?? null,
  );
  // The cross-Project Assistant's coordinator reads as the Assistant screen.
  const assistantScreen = useAssistantScreen({
    quiet: !!composer.quietThread,
    project: selectedThreadProject,
    threadId: selectedThread?.id ?? null,
    // Ask cards match agent results against raw history. Only the feed is folded.
    detail: selectedThreadDetail,
    feed: composer.selectedThreadFeed,
  });
  const quiet = composer.quietThread;
  const quietHistory = useMemo(
    () =>
      quiet && selectedThreadDetail && selectedThreadProject?.assistant?.scope !== "global"
        ? quietMobileHistory(quiet, selectedThreadDetail.messages)
        : undefined,
    [quiet, selectedThreadDetail, selectedThreadProject?.assistant?.scope],
  );
  const readingQuiet = useRef(false);
  const markReadingQuiet = useCallback((open: boolean) => {
    readingQuiet.current = open;
  }, []);
  const statusOpener = useRef<((target: StatusCardTarget) => void) | null>(null);
  const openStatus = useCallback((target: StatusCardTarget) => {
    if (statusOpener.current) statusOpener.current(target);
    else Alert.alert("Status", "Wait for the conversation to load, then try again.");
  }, []);
  const statusTarget = useMemo(
    () => params.statusCard ?? (params.decisionsOpen ? {} : undefined),
    [params.statusCard, params.decisionsOpen],
  );
  const coordinatorBoard =
    assistantTimeline?.role === "coordinator" && !assistantTimeline.globalAssistant;
  const quietDeck = useQuietDeck(
    selectedThreadProject,
    routeThreadIdentity ?? "",
    quiet,
    coordinatorBoard ? openStatus : undefined,
  );
  const renderBeforeMessage = useMemo(
    () =>
      quiet && quietHistory?.updates.before.size && selectedThreadProject
        ? (id: string) =>
            quietHistory.updates.before.has(id) ? (
              <QuietInline
                key={id}
                at={id}
                project={selectedThreadProject}
                history={quietHistory}
                state={quiet}
                deck={quietDeck}
                reading={markReadingQuiet}
                messages={selectedThreadDetail?.messages ?? []}
              />
            ) : null
        : undefined,
    [quiet, quietHistory, selectedThreadProject, selectedThreadDetail, quietDeck, markReadingQuiet],
  );
  const conversing =
    composer.draftMessage.trim().length > 0 ||
    (selectedThread?.session?.status === "running" &&
      composer.conversation?.messages.at(-1)?.role === "user");
  const retryQuietAnswer = useQuietRetry(
    selectedThread
      ? { environmentId: selectedThread.environmentId, threadId: selectedThread.id }
      : null,
  );
  const quietNow = useQuietClock(quiet?.decisions, useMinuteNow());
  const autoDecision = quietAutoDecision(
    quiet,
    selectedThreadProject?.assistant?.scope === "global",
    quietNow,
    composer.conversation?.messages.findLast(
      (message) => message.role === "user" && !message.source,
    )?.createdAt,
  );
  const hasSummary =
    quiet &&
    selectedThreadProject?.assistant?.scope === "global" &&
    (quiet.items.length ||
      quiet.activity.length ||
      quiet.decisions.length ||
      quiet.history.length ||
      quiet.activeCount);
  const assistantTab = assistantScreen?.showTabBar === true;
  const headerHeight = useContext(HeaderHeightContext) ?? 0;
  const projectChrome = useProjectPhoneChrome({
    project: selectedThreadProject,
    threadId: selectedThread?.id ?? null,
  });
  const statuses = selectedThreadProject?.assistant?.statuses;
  const statusToggle = useMemo(() => {
    if (!coordinatorBoard) return null;
    const lines = phoneBoard(statuses ?? []);
    return <StatusToggle lines={lines} toggle={() => openStatus(phoneHeaderTarget(lines))} />;
  }, [coordinatorBoard, statuses, openStatus]);
  const statusItem = useMemo<NativeStackHeaderItem | null>(() => {
    if (!statusToggle || Platform.OS !== "ios") return null;
    return {
      type: "custom",
      identifier: "project-status",
      hidesSharedBackground: true,
      element: statusToggle,
    };
  }, [statusToggle]);
  // A chat's task proposals draw inline, under the reply of the turn that made them.
  const phoneProject =
    Platform.OS === "ios" && !layout.usesSplitView ? selectedThreadProject : null;
  const safeAreaInsets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  const phoneCoordinator = isIPhone && assistantTimeline?.role === "coordinator";
  const showProjectHeader = shouldShowProjectHeaderTitle({
    isPhoneCoordinator: phoneCoordinator,
    hasPhoneProject: phoneProject !== null,
    hasAssistantScreen: assistantScreen !== null,
  });
  const projectTitleMaxWidth = phoneCoordinator
    ? coordinatorTitleMaxWidth({
        windowWidth,
        safeAreaHorizontal: Math.max(safeAreaInsets.left, safeAreaInsets.right),
        hasStatusCount: projectChrome !== null,
      })
    : undefined;
  const projectHeader = useCallback(
    () =>
      phoneProject && (
        <View
          accessible
          accessibilityLabel={phoneProject.title}
          style={{ maxWidth: projectTitleMaxWidth }}
          className="flex-row items-center gap-2"
        >
          <ProjectFavicon
            environmentId={phoneProject.environmentId}
            projectTitle={phoneProject.title}
            projectId={phoneProject.id}
            assistant={phoneProject.assistant}
            mark={phoneProject.mark}
            projectIcon={phoneProject.projectIcon}
            workspaceRoot={phoneProject.workspaceRoot}
            faviconPath={phoneProject.faviconPath}
            size={22}
          />
          <AppText
            numberOfLines={1}
            className="shrink font-t3-semibold text-[17px] leading-[22px] text-foreground"
          >
            {phoneProject.title}
          </AppText>
        </View>
      ),
    [phoneProject, projectTitleMaxWidth],
  );
  const shownFeed = assistantScreen?.feed ?? composer.selectedThreadFeed;
  const proposalAccessory = useThreadTaskProposalAccessory({
    threadId: selectedThread?.id ?? null,
    activities: selectedThreadDetail?.activities ?? null,
    feed: shownFeed,
  });
  const assistantAccessory = assistantScreen?.renderEntryAccessory;
  const renderFeedEntryAccessory = useMemo(() => {
    if (proposalAccessory === null) return assistantAccessory;
    if (assistantAccessory === undefined) return proposalAccessory;
    return (entry: { readonly id: string }, renderMarkdown: (markdown: string) => ReactNode) => (
      <>
        {assistantAccessory(entry, renderMarkdown)}
        {proposalAccessory(entry)}
      </>
    );
  }, [assistantAccessory, proposalAccessory]);
  const [inspectorSelection, setInspectorSelection] = useState<ThreadInspectorSelection | null>(
    () => (props.renderInspector ? { routeThreadIdentity, mode: "route" } : null),
  );
  const inspectorMode = (() => {
    if (inspectorSelection?.routeThreadIdentity === routeThreadIdentity) {
      // A Git pane carried to a thread without git (the split view keeps the
      // selection across threads) shows Files instead of an empty pane.
      const mode =
        inspectorSelection.mode === "git" && !showGitControls ? "files" : inspectorSelection.mode;
      if (mode === "files" && selectedThreadCwd === null) {
        return null;
      }
      return mode;
    }
    return null;
  })();
  useEffect(() => {
    if (
      fileInspector.supported &&
      selectedThreadCwd === null &&
      inspectorMode === null &&
      panes.auxiliaryPaneVisible
    ) {
      toggleAuxiliaryPane();
    }
  }, [
    fileInspector.supported,
    inspectorMode,
    panes.auxiliaryPaneVisible,
    selectedThreadCwd,
    toggleAuxiliaryPane,
  ]);

  useEffect(() => {
    setInspectorSelection((current) => {
      if (props.renderInspector === undefined) {
        if (current === null || current.mode === "route") {
          return null;
        }
        return { ...current, routeThreadIdentity };
      }

      if (current === null || current.mode === "route") {
        return { routeThreadIdentity, mode: "route" };
      }

      return { ...current, routeThreadIdentity };
    });
  }, [props.renderInspector, routeThreadIdentity]);

  useFocusEffect(
    useCallback(() => {
      return () => {
        if (props.renderInspector === undefined) {
          // Inspectors are contextual to this chat destination. Clear the
          // hidden chat copy after a native push so returning from Files,
          // Review, or Terminal cannot reserve an empty trailing pane.
          setInspectorSelection(null);
        }
      };
    }, [props.renderInspector]),
  );
  const routeEnvironmentRuntime = useRemoteEnvironmentRuntime(environmentId);
  const routeConnectionState =
    routeEnvironmentRuntime?.connectionState ?? (environmentId ? "available" : connectionState);
  const routeConnectionError = routeEnvironmentRuntime?.connectionError ?? null;
  const signInEnded = routeEnvironmentRuntime?.signInEnded === true;
  const progress = composer.turnProgress;
  const coordinatorStepLive = quietHistory !== undefined && progress?.phase === "thinking";
  const coordinatorStep = useMemo(
    () =>
      coordinatorStepLive && selectedThreadDetail
        ? coordinatorActivity({
            activities: selectedThreadDetail.activities,
            turn: selectedThreadDetail.latestTurn,
            sessionActivity: composer.sessionActivity,
            agentTitle: (id) =>
              findAgentTitle(
                id,
                readThreadShells(),
                selectedThreadProject ? [selectedThreadProject] : [],
              ),
          })
        : null,
    [coordinatorStepLive, selectedThreadDetail, composer.sessionActivity, selectedThreadProject],
  );
  const selectedThreadWithDraftSettings = useMemo(
    () =>
      selectedThread
        ? {
            ...selectedThread,
            modelSelection: composer.modelSelection ?? selectedThread.modelSelection,
            runtimeMode: composer.runtimeMode ?? selectedThread.runtimeMode,
            interactionMode: composer.interactionMode ?? selectedThread.interactionMode,
          }
        : null,
    [composer.interactionMode, composer.modelSelection, composer.runtimeMode, selectedThread],
  );

  /* ─── Native header theming ──────────────────────────────────────── */
  const usesNativeHeaderGlass = NATIVE_LIQUID_GLASS_SUPPORTED;
  const knownTerminalSessions = useKnownTerminalSessions({
    environmentId: selectedThread?.environmentId ?? null,
    threadId: selectedThread?.id ?? null,
  });
  const terminalMenuSessions = useMemo(
    () =>
      buildTerminalMenuSessions({
        knownSessions: knownTerminalSessions,
        workspaceRoot: selectedThreadProject?.workspaceRoot ?? null,
      }),
    [knownTerminalSessions, selectedThreadProject?.workspaceRoot],
  );
  const selectedThreadDetailWorktreePath = selectedThreadDetail?.worktreePath ?? null;
  const handleReconnectEnvironment = useCallback(() => {
    if (!environmentId) {
      return;
    }
    if (signInEnded) {
      navigation.navigate("ConnectionsNew");
      return;
    }
    onReconnectEnvironment(environmentId);
  }, [environmentId, navigation, onReconnectEnvironment, signInEnded]);

  /* ─── Git action progress (for overlay banner) ──────────────────── */
  const gitActionProgressTarget = useMemo(
    () => ({
      environmentId: selectedThread?.environmentId ?? null,
      cwd: selectedThreadCwd,
    }),
    [selectedThread?.environmentId, selectedThreadCwd],
  );
  const gitActionProgress = useGitActionProgress(gitActionProgressTarget);

  const handleOpenGitInspector = useCallback(() => {
    if (!fileInspector.supported) {
      if (selectedThread === null) {
        return;
      }
      navigation.navigate("GitOverview", {
        environmentId: String(selectedThread.environmentId),
        threadId: String(selectedThread.id),
      });
      return;
    }
    setInspectorSelection({ routeThreadIdentity, mode: "git" });
    showAuxiliaryPane("inspector");
  }, [fileInspector.supported, navigation, routeThreadIdentity, selectedThread, showAuxiliaryPane]);
  const handleOpenFilesInspector = useCallback(() => {
    if (selectedThread === null || selectedThreadCwd === null) {
      return;
    }
    if (!fileInspector.supported) {
      navigation.navigate("ThreadFiles", {
        environmentId: String(selectedThread.environmentId),
        threadId: String(selectedThread.id),
      });
      return;
    }
    setInspectorSelection({
      routeThreadIdentity,
      mode: props.renderInspector === undefined ? "files" : "route",
    });
    showAuxiliaryPane("inspector");
  }, [
    fileInspector.supported,
    navigation,
    props.renderInspector,
    routeThreadIdentity,
    selectedThread,
    selectedThreadCwd,
    showAuxiliaryPane,
  ]);
  const inspectorToggleActionRef = useRef({
    inspectorMode,
    openFilesInspector: handleOpenFilesInspector,
    toggleAuxiliaryPane,
  });
  inspectorToggleActionRef.current = {
    inspectorMode,
    openFilesInspector: handleOpenFilesInspector,
    toggleAuxiliaryPane,
  };
  const handleToggleInspector = useCallback(() => {
    const action = inspectorToggleActionRef.current;
    if (action.inspectorMode === null) {
      action.openFilesInspector();
      return;
    }
    action.toggleAuxiliaryPane();
  }, []);
  const handleSelectInspectorFile = useCallback(
    (path: string) => {
      if (selectedThread === null) {
        return;
      }
      const params = {
        environmentId: String(selectedThread.environmentId),
        threadId: String(selectedThread.id),
        path: path.split("/").filter((segment) => segment.length > 0),
      };
      if (fileInspector.supported) {
        navigation.navigate("ThreadFile", params);
        return;
      }
      navigation.navigate("ThreadFile", params);
    },
    [fileInspector.supported, navigation, selectedThread],
  );
  // The workspace inspector column spans the full window height. On iOS the
  // panes bring their own nested native headers (which underlap the status
  // bar); elsewhere the pane content pads itself below the top inset.
  const inspectorHeaderInset = Platform.OS === "ios" ? 0 : safeAreaInsets.top;
  const GitInspector = useCallback(
    () => (
      <GitOverviewSheet
        headerInset={inspectorHeaderInset}
        presentation="inspector"
        route={{ params: props.route.params }}
      />
    ),
    [inspectorHeaderInset, props.route.params],
  );
  const FilesInspector = useCallback(
    () =>
      selectedThread !== null && selectedThreadCwd !== null ? (
        <ThreadFileNavigatorPane
          cwd={selectedThreadCwd}
          environmentId={selectedThread.environmentId}
          headerInset={inspectorHeaderInset}
          projectName={selectedThreadProject?.title ?? "Files"}
          selectedPath={null}
          onSelectFile={handleSelectInspectorFile}
        />
      ) : null,
    [
      handleSelectInspectorFile,
      inspectorHeaderInset,
      selectedThread,
      selectedThreadCwd,
      selectedThreadProject?.title,
    ],
  );
  const RouteInspector = useCallback(
    () => props.renderInspector?.(inspectorHeaderInset),
    [inspectorHeaderInset, props.renderInspector],
  );
  const renderInspectorStack = useCallback(
    () =>
      inspectorMode === null ? null : (
        <ThreadInspectorContentStack
          Files={FilesInspector}
          Git={showGitControls ? GitInspector : undefined}
          mode={inspectorMode}
          Route={props.renderInspector ? RouteInspector : undefined}
        />
      ),
    [
      FilesInspector,
      GitInspector,
      RouteInspector,
      inspectorMode,
      props.renderInspector,
      showGitControls,
    ],
  );
  const activeInspectorRenderer = inspectorMode === null ? undefined : renderInspectorStack;
  // Hand the inspector to the workspace so it renders beside the navigator,
  // outside this screen's native header — the terminal/git/files toolbar
  // stays anchored to the chat pane instead of floating above the inspector.
  useRegisterWorkspaceInspector(activeInspectorRenderer);

  const handleOpenConnectionEditor = useCallback(() => {
    void navigation.navigate("Connections");
  }, [navigation]);
  const handleStopThread = useCallback(() => {
    if (
      !selectedThread ||
      (selectedThread.session?.status !== "running" &&
        selectedThread.session?.status !== "starting")
    ) {
      return;
    }
    return interruptThreadTurn({
      environmentId: selectedThread.environmentId,
      input: {
        threadId: selectedThread.id,
        ...(selectedThread.session.activeTurnId
          ? { turnId: selectedThread.session.activeTurnId }
          : {}),
      },
    });
  }, [interruptThreadTurn, selectedThread]);

  const handleOpenTerminal = useCallback(
    (nextTerminalId?: string | null) => {
      terminalDebugLog("terminal-menu:open-existing", {
        terminalId: nextTerminalId ?? null,
        hasThread: Boolean(selectedThread),
        hasWorkspaceRoot: Boolean(selectedThreadProject?.workspaceRoot),
      });

      if (!selectedThread || !selectedThreadProject?.workspaceRoot) {
        return;
      }

      void navigation.navigate("ThreadTerminal", {
        environmentId: String(selectedThread.environmentId),
        threadId: String(selectedThread.id),
        ...(nextTerminalId ? { terminalId: nextTerminalId } : {}),
      });
    },
    [navigation, selectedThread, selectedThreadProject?.workspaceRoot],
  );

  const handleOpenNewTerminal = useCallback(() => {
    terminalDebugLog("terminal-menu:open-new", {
      hasThread: Boolean(selectedThread),
      hasWorkspaceRoot: Boolean(selectedThreadProject?.workspaceRoot),
      listedTerminalIds: terminalMenuSessions.map((session) => session.terminalId),
    });

    if (!selectedThread || !selectedThreadProject?.workspaceRoot) {
      return;
    }

    const nextId = nextOpenTerminalId({
      listedTerminalIds: terminalMenuSessions.map((session) => session.terminalId),
    });
    void navigation.navigate("ThreadTerminal", {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
      terminalId: nextId,
    });
  }, [navigation, selectedThread, selectedThreadProject?.workspaceRoot, terminalMenuSessions]);

  const handleRunProjectScript = useCallback(
    async (script: ProjectScript) => {
      terminalDebugLog("project-script:press", {
        scriptId: script.id,
        command: script.command,
        hasThread: Boolean(selectedThread),
        hasWorkspaceRoot: Boolean(selectedThreadProject?.workspaceRoot),
      });

      if (!selectedThread || !selectedThreadProject?.workspaceRoot) {
        terminalDebugLog("project-script:abort", {
          scriptId: script.id,
          reason: "no-thread-or-workspace",
        });
        return;
      }

      const targetTerminalId = resolveProjectScriptTerminalId({
        existingTerminalIds: terminalMenuSessions.map((session) => session.terminalId),
        hasRunningTerminal: terminalMenuSessions.some(
          (session) => session.status === "running" || session.status === "starting",
        ),
      });
      const preferredWorktreePath = resolvePreferredThreadWorktreePath({
        threadShellWorktreePath: selectedThread.worktreePath ?? null,
        threadDetailWorktreePath: selectedThreadDetailWorktreePath,
      });
      const cwd = projectScriptCwd({
        project: { cwd: selectedThreadProject.workspaceRoot },
        worktreePath: preferredWorktreePath,
      });
      const env = projectScriptRuntimeEnv({
        project: { cwd: selectedThreadProject.workspaceRoot },
        worktreePath: preferredWorktreePath,
      });
      stagePendingTerminalLaunch({
        target: {
          environmentId: selectedThread.environmentId,
          threadId: selectedThread.id,
          terminalId: targetTerminalId,
        },
        launch: {
          cwd,
          worktreePath: preferredWorktreePath,
          env,
          initialInput: `${script.command}\r`,
        },
      });
      terminalDebugLog("project-script:staged", {
        scriptId: script.id,
        terminalId: targetTerminalId,
        cwd,
        worktreePath: preferredWorktreePath,
      });

      void navigation.navigate("ThreadTerminal", {
        environmentId: String(selectedThread.environmentId),
        threadId: String(selectedThread.id),
        terminalId: targetTerminalId,
      });
    },
    [
      navigation,
      selectedThread,
      selectedThreadDetailWorktreePath,
      selectedThreadProject,
      terminalMenuSessions,
    ],
  );
  const canOpenBrowser =
    selectedThread !== null && browserSupport(routeEnvironmentRuntime?.serverConfig) !== "none";
  const handleOpenBrowser = useCallback(() => {
    if (!selectedThread) return;
    void navigation.navigate("ThreadBrowser", {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
    });
  }, [navigation, selectedThread]);
  const threadGitControlProps = {
    environmentId: environmentIdRaw ?? "",
    threadId: threadId ?? "",
    auxiliaryPaneControl:
      !layout.usesSplitView && fileInspector.supported && selectedThreadCwd !== null
        ? {
            accessibilityLabel: "Toggle inspector",
            onPress: handleToggleInspector,
          }
        : undefined,
    onOpenFilesInspector:
      fileInspector.supported && selectedThreadCwd !== null ? handleOpenFilesInspector : undefined,
    onOpenGitInspector: fileInspector.supported ? handleOpenGitInspector : undefined,
    currentBranch: selectedThread?.branch ?? null,
    gitStatus: gitStatus.data,
    gitOperationLabel: gitActionProgress.phase === "running" ? gitActionProgress.label : null,
    canOpenTerminal: Boolean(selectedThreadProject?.workspaceRoot),
    canOpenFiles: Boolean(selectedThreadProject?.workspaceRoot),
    projectScripts: selectedThreadProject
      ? resolveProjectScripts(
          routeEnvironmentRuntime?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
          selectedThreadProject,
        )
      : [],
    terminalSessions: terminalMenuSessions,
    showDirectFileControl: layout.usesSplitView,
    onOpenBrowser: canOpenBrowser ? handleOpenBrowser : undefined,
    onOpenTerminal: handleOpenTerminal,
    onOpenNewTerminal: handleOpenNewTerminal,
    onRunProjectScript: handleRunProjectScript,
    onPull: gitActions.onPullSelectedThreadBranch,
    onRunAction: gitActions.onRunSelectedThreadGitAction,
    showGitControls,
  };
  const threadCenterHeaderItems = useThreadGitCenterHeaderItems(threadGitControlProps);
  const compactRightHeaderItems = useThreadGitRightHeaderItems(
    threadGitControlProps,
    assistantHeader.compactProjectItems,
  );
  const splitLeftHeaderItems = useMemo<NativeHeaderItems>(
    () => [
      {
        // Match Mail's split-view detail toolbar: the first detail action sits
        // inside the content pane, not flush against the sidebar divider.
        spacing: 18,
        type: "spacing" as const,
      },
      ...(props.onReturnToThread
        ? [
            withNativeGlassHeaderItem({
              accessibilityLabel: "Return to chat",
              icon: { name: "chevron.left", type: "sfSymbol" as const },
              identifier: "thread-left-return",
              onPress: props.onReturnToThread,
              type: "button" as const,
            }),
          ]
        : []),
      withNativeGlassHeaderItem({
        accessibilityLabel: panes.primarySidebarVisible
          ? "Maximize content"
          : "Show thread sidebar",
        icon: {
          name: panes.primarySidebarVisible ? "arrow.up.left.and.arrow.down.right" : "sidebar.left",
          type: "sfSymbol" as const,
        },
        identifier: "thread-left-sidebar",
        onPress: togglePrimarySidebar,
        type: "button" as const,
      }),
      withNativeGlassHeaderItem({
        accessibilityLabel: "New task",
        icon: { name: "square.and.pencil", type: "sfSymbol" as const },
        identifier: "thread-left-new-task",
        onPress: () => navigation.navigate("NewTaskSheet", { screen: "NewTaskDraft" }),
        type: "button" as const,
      }),
    ],
    [panes.primarySidebarVisible, props.onReturnToThread, navigation, togglePrimarySidebar],
  );
  const androidHeaderActions = useMemo<ReadonlyArray<AndroidHeaderAction>>(() => {
    if (Platform.OS !== "android") return [];

    const actions: AndroidHeaderAction[] = [];
    if (props.onReturnToThread) {
      actions.push({
        accessibilityLabel: "Return to chat",
        icon: "chevron.left",
        onPress: props.onReturnToThread,
      });
    }
    actions.push(...assistantHeader.androidActions);
    if (selectedThreadCwd !== null) {
      const filesVisible = inspectorMode === "files" && panes.auxiliaryPaneVisible;
      actions.push({
        accessibilityLabel: filesVisible ? "Close files" : "Open files",
        selected: filesVisible,
        icon: "folder",
        onPress: filesVisible ? toggleAuxiliaryPane : handleOpenFilesInspector,
      });
    }
    if (selectedThreadProject?.workspaceRoot) {
      actions.push({
        accessibilityLabel: "Open terminal",
        icon: "terminal",
        onPress: () => handleOpenTerminal(null),
      });
    }
    if (canOpenBrowser) {
      actions.push({
        accessibilityLabel: "Open browser",
        icon: "globe",
        onPress: handleOpenBrowser,
      });
    }
    if (showGitControls) {
      actions.push({
        accessibilityLabel: "Open git controls",
        icon: "point.topleft.down.curvedto.point.bottomright.up",
        onPress: handleOpenGitInspector,
      });
    }
    return actions;
  }, [
    assistantHeader.androidActions,
    showGitControls,
    inspectorMode,
    panes.auxiliaryPaneVisible,
    canOpenBrowser,
    handleOpenBrowser,
    handleOpenFilesInspector,
    handleOpenTerminal,
    handleOpenGitInspector,
    toggleAuxiliaryPane,
    props.onReturnToThread,
    selectedThreadCwd,
    selectedThreadProject?.workspaceRoot,
  ]);

  const handleEditFailedCreation = useCallback(async () => {
    const creation = selectedThreadCreation?.message;
    if (!creation?.creation || routeThreadIdentity === null) {
      return;
    }
    // The drain restored the prompt and attachments into the recovery draft
    // the rejected creation owns. Open that draft by id: without it the sheet
    // mints a fresh empty one and the restored content is unreachable.
    try {
      await recoverFailedThreadDraft(creation);
    } catch (error) {
      Alert.alert(
        "Could not restore draft",
        error instanceof Error ? error.message : String(error),
      );
      return;
    }
    clearPendingThreadCreationOutcome(routeThreadIdentity);
    navigation.dispatch(
      StackActions.replace("NewTaskSheet", {
        screen: "NewTaskDraft",
        params: {
          draftId: restoredNewTaskDraftKey(creation.messageId),
          environmentId: String(creation.environmentId),
          projectId: String(creation.creation.projectId),
          ...(selectedThreadProject ? { title: selectedThreadProject.title } : {}),
        },
      }),
    );
  }, [navigation, routeThreadIdentity, selectedThreadCreation, selectedThreadProject]);
  const worktreeSetup = useWorktreeSetup({
    environmentId: selectedThread?.environmentId ?? null,
    threadId: selectedThread?.id ?? null,
    activities: selectedThreadDetail?.activities ?? [],
    preparing:
      selectedThreadCreation?.message.creation?.workspaceMode === "worktree" &&
      selectedThreadCreation.outcome == null,
    turnStarted: selectedThreadDetail?.latestTurn?.startedAt != null,
    followUpSent:
      composer.selectedThreadFeed.filter(
        (entry) => entry.type === "message" && entry.message.role === "user",
      ).length +
        composer.selectedThreadQueuedMessages.length >
      1,
  });
  const awaitingBootstrapTurn =
    worktreeSetup?.phase === "running" && !worktreeSetupAgentStarted(worktreeSetup);
  const cancelWorktreeSetup = useAtomCommand(vcsEnvironment.cancelWorktreeSetup);
  const handleCancelWorktreeSetup = useCallback(() => {
    if (!selectedThread) return;
    void cancelWorktreeSetup({
      environmentId: selectedThread.environmentId,
      input: { threadId: selectedThread.id },
    });
  }, [cancelWorktreeSetup, selectedThread]);
  const [localResendMessageId, setLocalResendMessageId] = useState<string | null>(null);
  const handleWorkLocally = useCallback(async () => {
    if (!selectedThread || !selectedThreadCreation) return;
    const result = await cancelWorktreeSetup({
      environmentId: selectedThread.environmentId,
      input: { threadId: selectedThread.id },
    });
    if (result._tag === "Success" && result.value.cancelled) {
      setLocalResendMessageId(selectedThreadCreation.message.messageId);
    }
  }, [cancelWorktreeSetup, selectedThread, selectedThreadCreation]);
  // Wait for the outbox to restore the cancelled send before queuing its replacement.
  useEffect(() => {
    const pending = selectedThreadCreation;
    if (
      !localResendMessageId ||
      pending?.message.messageId !== localResendMessageId ||
      pending.outcome?.kind !== "failed"
    )
      return;
    setLocalResendMessageId(null);
    const original = pending.message;
    if (!original.creation) return;
    const metadata = makeTurnCommandMetadata();
    const replacement = {
      ...original,
      commandId: CommandId.make(metadata.commandId),
      messageId: MessageId.make(metadata.messageId),
      threadId: ThreadId.make(metadata.threadId),
      createdAt: metadata.createdAt,
      creation: {
        ...original.creation,
        workspaceMode: "local" as const,
        branch: null,
        worktreePath: null,
      },
    };
    void enqueueThreadOutboxMessage(replacement)
      .then(() => {
        const draftKey = restoredNewTaskDraftKey(original.messageId);
        const restored = getComposerDraftSnapshot(draftKey);
        // Leave any edits made during cancellation in their recovery draft.
        if (
          restored.text === original.text &&
          JSON.stringify(restored.context) === JSON.stringify(original.context) &&
          restored.attachments.length === original.attachments.length &&
          restored.attachments.every(
            (attachment, index) => attachment.id === original.attachments[index]?.id,
          )
        ) {
          clearComposerDraftContent(draftKey, { deferAttachmentCleanup: true });
        }
        clearPendingThreadCreationOutcome(
          scopedThreadKey(original.environmentId, original.threadId),
        );
        navigation.dispatch(
          StackActions.replace("Thread", {
            environmentId: String(replacement.environmentId),
            threadId: String(replacement.threadId),
          }),
        );
      })
      .catch((error) =>
        Alert.alert(
          "Could not work locally",
          error instanceof Error ? error.message : String(error),
        ),
      );
  }, [localResendMessageId, navigation, selectedThreadCreation]);
  const creationState = ((): ThreadDetailScreenProps["creationState"] => {
    if (selectedThreadCreation === null) {
      return awaitingBootstrapTurn ? { kind: "preparing", preparingWorktree: true } : null;
    }
    if (selectedThreadCreation.outcome?.kind === "failed") {
      return {
        kind: "failed",
        reason: selectedThreadCreation.outcome.reason,
        onEditTask: handleEditFailedCreation,
      };
    }
    return {
      kind: "preparing",
      preparingWorktree: selectedThreadCreation.message.creation?.workspaceMode === "worktree",
    };
  })();
  // Deep links / cold starts land with Thread as the ONLY route, where the
  // native back button does not render. Provide an explicit Home escape for
  // that case; when history exists the native back button is used instead.
  const canGoBack = navigation.canGoBack();
  const compactHomeHeaderItems = useMemo<NativeHeaderItems>(
    () => [
      phoneMenuHeaderItem({
        accessibilityLabel: "Go to threads list",
        identifier: "thread-left-home",
        onPress: () => navigation.dispatch(StackActions.replace("Home")),
      }),
    ],
    [navigation],
  );

  const renderFeedFooter = useCallback<NonNullable<ThreadDetailScreenProps["feedFooter"]>>(
    (scrollCaretVisible) => (
      <>
        {quiet && selectedThreadProject && quietHistory?.updates.tail.length ? (
          // Project coordinators keep their history inline, never as a footer.
          <QuietInline
            key={routeThreadIdentity}
            project={selectedThreadProject}
            history={quietHistory}
            state={quiet}
            deck={quietDeck}
            reading={markReadingQuiet}
            messages={selectedThreadDetail?.messages ?? []}
          />
        ) : quiet && selectedThreadProject?.assistant?.scope === "global" ? (
          <QuietThreadSummary
            key={routeThreadIdentity}
            owner={selectedThreadProject}
            state={quiet}
            messages={selectedThreadDetail?.messages ?? []}
            deck={quietDeck}
            scrollCaretVisible={scrollCaretVisible}
            reading={markReadingQuiet}
            conversing={conversing}
          />
        ) : null}
        {selectedThread ? <ThreadTasksFooter threadId={selectedThread.id} /> : null}
      </>
    ),
    [
      quiet,
      selectedThreadProject,
      routeThreadIdentity,
      quietHistory,
      selectedThreadDetail?.messages,
      quietDeck,
      markReadingQuiet,
      conversing,
      selectedThread,
    ],
  );

  if (!environmentId || !threadId) {
    return <OpeningThreadLoadingScreen />;
  }

  if (!selectedThread) {
    return <OpeningThreadLoadingScreen />;
  }

  // A queued creation renders as ready content: its prompt is the whole
  // conversation until the server creates the thread. The subscription's
  // not-found error for that window is expected, not a load failure.
  const contentPresentation =
    creationState !== null
      ? { kind: "ready" as const }
      : projectThreadContentPresentation({
          hasDetail: selectedThreadDetail !== null,
          detailError: Option.getOrNull(selectedThreadDetailState.error),
          detailDeleted: selectedThreadDetailState.status === "deleted",
          connectionState: routeConnectionState,
        });
  const serverConfig = routeEnvironmentRuntime?.serverConfig ?? null;
  const renderThreadRouteBody = (showActionControls: boolean) => (
    <>
      <ThreadGitControls
        {...threadGitControlProps}
        showActionControls={showActionControls}
        leadingToolbarItems={assistantToolbarItems}
      />

      <GitActionProgressOverlay progress={gitActionProgress} onDismiss={dismissGitActionResult} />

      <View
        className="flex-1 bg-thread-canvas"
        style={
          Platform.OS === "android"
            ? {
                borderTopLeftRadius: 28,
                borderTopRightRadius: 28,
                overflow: "hidden",
              }
            : undefined
        }
      >
        <ReplyTitleProvider
          receipts={quiet?.answerReceipts}
          threadTitle={selectedThread.title}
          environmentId={selectedThread.environmentId}
          statuses={selectedThreadProject?.assistant?.statuses}
        >
          <ThreadDetailScreen
            statusOpener={statusOpener}
            statusTarget={statusTarget}
            consumeStatusTarget={() =>
              navigation.dispatch(
                CommonActions.setParams({ statusCard: undefined, decisionsOpen: false }),
              )
            }
            selectedThread={selectedThreadWithDraftSettings ?? selectedThread}
            repository={selectedThreadProject?.repositoryIdentity ?? null}
            contentPresentation={contentPresentation}
            screenTone={connectionTone(routeConnectionState)}
            connectionError={routeConnectionError}
            environmentLabel={selectedEnvironmentConnection?.environmentLabel ?? null}
            feedbackSubmissions={composer.feedbackSubmissions}
            onDismissFeedback={composer.dismissFeedback}
            selectedThreadFeed={shownFeed}
            checkpoints={selectedThreadDetail?.checkpoints ?? []}
            proposedPlans={selectedThreadDetail?.proposedPlans ?? []}
            activeWorkStartedAt={
              quietHistory
                ? (progress?.since ?? null)
                : (composer.activeWorkStartedAt ?? progress?.since ?? null)
            }
            coordinatorActivity={progress?.activity ?? coordinatorStep}
            sessionActivity={quietHistory ? null : composer.sessionActivity}
            creationState={creationState}
            setupWorkingStartedAt={
              composer.activeWorkStartedAt !== null &&
              selectedThreadDetail?.activities.some(
                (activity) => activity.kind === "worktree-setup",
              ) &&
              composer.selectedThreadFeed.filter(
                (entry) => entry.type === "message" && entry.message.role === "user",
              ).length <= 1
                ? composer.activeWorkStartedAt
                : null
            }
            worktreeSetup={
              worktreeSetup
                ? {
                    snapshot: worktreeSetup,
                    turnStartedAt: selectedThreadDetail?.latestTurn?.startedAt ?? null,
                    working: composer.activeWorkStartedAt !== null,
                    turnStarted: selectedThreadDetail?.latestTurn?.startedAt != null,
                    onCancel: handleCancelWorktreeSetup,
                    onWorkLocally:
                      selectedThreadCreation?.outcome == null && selectedThreadCreation
                        ? handleWorkLocally
                        : null,
                  }
                : null
            }
            activePendingApproval={requests.activePendingApproval}
            respondingApprovalId={requests.respondingApprovalId}
            activePendingUserInput={requests.activePendingUserInput}
            activePendingUserInputDrafts={requests.activePendingUserInputDrafts}
            activePendingUserInputAnswers={requests.activePendingUserInputAnswers}
            respondingUserInputId={requests.respondingUserInputId}
            draftMessage={composer.draftMessage}
            draftAttachments={composer.draftAttachments}
            connectionStateLabel={routeConnectionState}
            threadSyncStatus={selectedThreadDetailState.status}
            loadEarlier={loadEarlierTurns}
            assistantTimeline={assistantTimeline}
            savedAssistantChat={
              assistantScreen !== null && (selectedThreadDetail?.messages.length ?? 0) > 0
            }
            feedListHeader={assistantScreen?.listHeader ?? (hasSummary ? <></> : null)}
            renderBeforeMessage={renderBeforeMessage}
            renderFeedEntryAccessory={
              quiet?.answerReceipts?.length
                ? (entry, markdown) => {
                    const receipt = quietReceiptLabel(quiet.answerReceipts, entry.id);
                    return (
                      <>
                        {receipt ? (
                          <AppText
                            accessibilityLiveRegion="polite"
                            className={
                              receipt.failed
                                ? "text-right text-[12px] text-destructive"
                                : "text-right text-[12px] text-foreground-muted"
                            }
                          >
                            {receipt.text}
                          </AppText>
                        ) : null}
                        {receipt?.retryable ? (
                          <Pressable
                            accessibilityRole="button"
                            className="min-h-11 justify-center self-end"
                            onPress={() => retryQuietAnswer(entry.id)}
                          >
                            <AppText>Try again</AppText>
                          </Pressable>
                        ) : null}
                        {renderFeedEntryAccessory?.(entry, markdown)}
                      </>
                    );
                  }
                : renderFeedEntryAccessory
            }
            composerPlaceholder={assistantScreen?.composerPlaceholder}
            replaceComposer={!!quietDeck.deck && !requests.activePendingApproval}
            composerAccessory={quietDeck.deck ?? assistantScreen?.composerAccessory}
            composerBottomLift={
              assistantTab || projectChrome !== null ? PHONE_TAB_BAR_COMPOSER_LIFT : 0
            }
            quietDecisionContext={
              quiet
                ? {
                    state: quiet,
                    draftRevision: composer.draftQuietRevision,
                    statuses: selectedThreadProject?.assistant?.statuses ?? [],
                    auto:
                      !coordinatorBoard &&
                      autoDecision &&
                      cardForDecision(autoDecision, quietDeck.decisions)
                        ? {
                            target: autoDecision,
                            blocked: () => conversing || !!quietDeck.deck || readingQuiet.current,
                            open: () =>
                              quietDeck.open(
                                autoDecision,
                                quiet.decisions.indexOf(autoDecision) + 1,
                                quiet.decisions.length,
                              ),
                          }
                        : undefined,
                  }
                : undefined
            }
            quietRevision={quiet?.revision}
            unreadRevision={
              quiet && !conversing && quiet.readRevision < quiet.revision
                ? quiet.revision
                : undefined
            }
            quietUnread={!!quiet && quiet.readRevision < quiet.revision}
            feedFooter={renderFeedFooter}
            environmentId={selectedThread.environmentId}
            projectWorkspaceRoot={selectedThreadProject?.workspaceRoot ?? null}
            threadCwd={selectedThreadCwd}
            selectedThreadQueueCount={composer.selectedThreadQueueCount}
            queuedMessages={composer.selectedThreadQueuedMessages}
            dispatchingMessageId={composer.dispatchingQueuedMessageId}
            layoutVariant={layout.variant}
            usesAutomaticContentInsets={usesNativeHeaderGlass}
            onOpenConnectionEditor={handleOpenConnectionEditor}
            onChangeDraftMessage={composer.onChangeDraftMessage}
            onPickDraftMedia={composer.onPickDraftMedia}
            onPickDraftFiles={composer.onPickDraftFiles}
            onNativePasteText={composer.onNativePasteText}
            onRemoveDraftImage={composer.onRemoveDraftImage}
            serverConfig={serverConfig}
            onStopThread={awaitingBootstrapTurn ? handleCancelWorktreeSetup : handleStopThread}
            onSendMessage={composer.onSendMessage}
            signInEnded={signInEnded}
            onReconnectEnvironment={handleReconnectEnvironment}
            onUpdateThreadModelSelection={composer.onUpdateModelSelection}
            onUpdateThreadRuntimeMode={composer.onUpdateRuntimeMode}
            onUpdateThreadInteractionMode={composer.onUpdateInteractionMode}
            onRespondToApproval={requests.onRespondToApproval}
            onSelectUserInputOption={requests.onSelectUserInputOption}
            onChangeUserInputCustomAnswer={requests.onChangeUserInputCustomAnswer}
            onSubmitUserInput={requests.onSubmitUserInput}
            onDismissUserInput={requests.onDismissUserInput}
          />
        </ReplyTitleProvider>
      </View>
    </>
  );

  return (
    <>
      {activeInspectorRenderer ? <InspectorPaneRoleActivation /> : null}
      <NativeStackScreenOptions
        optionsVersion={[
          compactRightHeaderItems,
          projectTitleMaxWidth,
          showProjectHeader,
          showProjectHeader ? phoneProject?.title : null,
          showProjectHeader ? phoneProject?.mark : null,
          showProjectHeader ? phoneProject?.projectIcon : null,
          showProjectHeader ? phoneProject?.faviconPath : null,
          threadGitControlProps.projectScripts,
          showGitControls,
          assistantHeader.iosItems,
          assistantScreen?.iosRightItems ?? null,
          assistantScreen?.iosLeftItems ?? null,
          assistantTab,
          projectChrome !== null,
          projectChrome?.iosLeftItems ?? null,
          statusItem,
          themeAppearance,
        ]}
        options={{
          // Android draws its own in-flow header (AndroidScreenHeader below);
          // the native stack header stays iOS-only.
          headerShown: Platform.OS !== "android",
          headerTitle:
            assistantScreen !== null
              ? AssistantHeaderTitle
              : showProjectHeader
                ? projectHeader
                : selectedThread.title,
          // UIKit's editor style pins custom titles beside Back. Navigator centers them.
          unstable_navigationItemStyle: phoneCoordinator
            ? "navigator"
            : usesNativeHeaderGlass
              ? "editor"
              : undefined,
          headerTitleStyle: usesNativeHeaderGlass
            ? {
                fontSize: 17,
                fontWeight: "400",
              }
            : undefined,
          title: selectedThread.title,
          // The iPhone Assistant is a tab root (no back button, no swipe back).
          // The iPhone Project coordinator hides the back chevron so the menu button
          // stands alone on the left while keeping edge swipe back enabled.
          headerBackVisible: isThreadHeaderBackVisible({
            usesSplitView: layout.usesSplitView,
            assistantTab,
            hasProjectChrome: projectChrome !== null,
          }),
          ...(assistantTab ? { animation: "none" as const, gestureEnabled: false } : {}),
          // Compact uses the NATIVE back button when a previous route exists;
          // deep links / cold starts get an explicit Home button instead.
          // Split view always uses its custom left items.
          unstable_headerLeftItems:
            Platform.OS === "ios"
              ? assistantScreen !== null && assistantScreen.iosLeftItems.length > 0
                ? () => [...assistantScreen.iosLeftItems]
                : projectChrome !== null
                  ? () => [...projectChrome.iosLeftItems]
                  : layout.usesSplitView
                    ? () => splitLeftHeaderItems
                    : canGoBack
                      ? undefined
                      : () => compactHomeHeaderItems
              : undefined,
          // Search lives in the persistent sidebar, so the split header keeps
          // the git controls on the RIGHT (no center items — center space is
          // reserved for future breadcrumbs/status).
          unstable_headerRightItems:
            Platform.OS === "ios" && assistantScreen !== null
              ? () => [...assistantScreen.iosRightItems]
              : Platform.OS === "ios"
                ? () =>
                    statusHeaderItems<NativeStackHeaderItem | Record<string, unknown>>({
                      compactCoordinator: projectChrome !== null,
                      compactMenu: assistantHeader.compactProjectItems !== null,
                      split: layout.usesSplitView,
                      assistant: assistantHeader.iosItems,
                      compact: compactRightHeaderItems,
                      center: threadCenterHeaderItems,
                      status: statusItem,
                    })
                : undefined,
          unstable_headerSubtitle:
            assistantScreen !== null || showProjectHeader
              ? undefined
              : (assistantHeader.subtitle ?? undefined),
          contentStyle:
            Platform.OS === "android" && true ? { backgroundColor: headerColor } : undefined,
        }}
      />

      {Platform.OS === "android" ? (
        <AndroidScreenHeader
          title={assistantScreen !== null ? "Assistant" : selectedThread.title}
          subtitle={assistantScreen !== null ? "Today" : assistantHeader.subtitle}
          leading={<AndroidWorkspaceSidebarButton />}
          trailing={
            <>
              {fileInspector.supported && selectedThreadCwd !== null ? (
                <AndroidHeaderIconButton
                  accessibilityLabel={
                    inspectorMode !== null && panes.auxiliaryPaneVisible
                      ? "Hide inspector"
                      : "Show inspector"
                  }
                  icon="sidebar.right"
                  selected={inspectorMode !== null && panes.auxiliaryPaneVisible}
                  onPress={handleToggleInspector}
                />
              ) : null}
              {statusToggle}
            </>
          }
          onBack={
            layout.usesSplitView
              ? undefined
              : () => {
                  // A deep link or cold start has no previous route; Home is the way out.
                  // Read the history at press time: it changes without re-rendering this screen.
                  if (navigation.canGoBack()) navigation.goBack();
                  else navigation.dispatch(StackActions.replace("Home"));
                }
          }
          actions={assistantScreen?.androidActions ?? androidHeaderActions}
          overflowOnly
          hideBottomBorder
        />
      ) : null}

      {/* Android surfaces the git/files/inspector actions in its in-flow
          header above, so the fallback action toolbar stays iOS-only. */}
      {renderThreadRouteBody(
        Platform.OS !== "android" &&
          !layout.usesSplitView &&
          !usesNativeHeaderGlass &&
          assistantHeader.compactProjectItems === null,
      )}
      {assistantTab || projectChrome !== null ? <PhoneTopBand headerHeight={headerHeight} /> : null}
      {assistantTab ? (
        <PhoneTabBar current="assistant" />
      ) : projectChrome !== null ? (
        <PhoneTabBar current="main" onMainRoot={false} />
      ) : null}
      {assistantScreen?.menu}
      {projectChrome?.menu}
    </>
  );
}
