import { statusOpening } from "../status/phoneStatus.logic";
import type { StatusCardTarget } from "@cp/client-runtime/state/projectSummary";
import type { CoordinatorActivity } from "@cp/client-runtime/state/coordinator-activity";
import type { SessionActivityLabel } from "@cp/client-runtime/state/session-activity";
import {
  quietDraftChanged,
  type QuietDecision,
  type QuietThreadState,
  type ProjectStatus,
} from "@cp/contracts";
import { useIsFocused } from "@react-navigation/native";
import { AppText as Text } from "../../components/AppText";
import { switchQuietDraft } from "../../state/use-composer-drafts";
import { decisionDeckAttempt } from "../status/phoneStatus.logic";
import { usePhoneStatus } from "../status/usePhoneStatus";
import { statusReplyTagFor } from "../status/projectStatus.logic";
import { setStatusReplyTag } from "./replyContextStore";
import { useQuietRead } from "./useQuietRead";
import { ShareDestinationControl } from "../sharing/ShareDestinationControl";
import { useChatLoadingPresentation } from "../connection/useChatLoadingPresentation";
import { ConnectionStatusLine } from "../connection/ConnectionStatusLine";
import { useConnectionStatusVisible } from "../connection/useConnectionStatusVisible";
import type { WorktreeSetupCardProps } from "./worktree-setup-card";
import type { ComposerTextPaste } from "../../native/T3ComposerEditor.types";
import { type EnvironmentConnectionPhase } from "@cp/client-runtime/connection";
import {
  appendCodexArtifactTemplateUsePrompt,
  type CodexArtifactTemplate,
} from "@cp/client-runtime/codex-artifact-templates";
import type {
  CodexFeedbackSubmission,
  EnvironmentThreadStatus,
} from "@cp/client-runtime/state/threads";
import { useKeyboardChatComposerInset, useKeyboardScrollToEnd } from "@legendapp/list/keyboard";
import { resolveProviderSkillsForCwd } from "@cp/client-runtime/providerSkills";
import type { LegendListRef } from "@legendapp/list/react-native";
import { HeaderHeightContext } from "@react-navigation/elements";
import type {
  ApprovalRequestId,
  EnvironmentId,
  MessageId,
  ModelSelection,
  OrchestrationThreadShell,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  RuntimeMode,
  ServerConfig as T3ServerConfig,
  ThreadId,
  UsageLimitsReport,
  UserInputQuestion,
} from "@cp/contracts";
import * as Haptics from "expo-haptics";
import {
  memo,
  useCallback,
  useImperativeHandle,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  Alert,
  AppState,
  Pressable,
  Keyboard,
  Platform,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
} from "react-native";
import {
  KeyboardController,
  KeyboardStickyView,
  useKeyboardState,
  useReanimatedKeyboardAnimation,
} from "react-native-keyboard-controller";
import Animated, {
  Easing,
  FadeInDown,
  FadeOut,
  ReduceMotion,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useWorkspaceContentWidth } from "../layout/workspace-content-width";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { collectProviderUsageLimits } from "@cp/shared/usageLimits";
import type { ComposerEditorHandle } from "../../components/ComposerEditor";
import type { StatusTone } from "../../components/StatusPill";
import type { ComposerMediaSource, DraftComposerAttachment } from "../../lib/composerImages";
import {
  CHAT_CONTENT_MAX_WIDTH,
  THREAD_FEED_COMPOSER_GAP,
  type LayoutVariant,
} from "../../lib/layout";
import { IOS_NAV_BAR_HEIGHT } from "../../lib/layoutMetrics";
import { editPendingThreadMessage } from "../../state/edit-pending-thread-message";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import { scopedThreadKey } from "../../lib/scopedEntities";
import type {
  PendingApproval,
  PendingUserInput,
  PendingUserInputDraftAnswer,
  ThreadFeedEntry,
} from "../../lib/threadActivity";
import { PendingApprovalCard } from "./PendingApprovalCard";
import { ComposerFeedback } from "./ComposerFeedback";
import { ComposerUsageLimits } from "./ComposerUsageLimits";
import { ClaudeAccountOutCard } from "../claude-plans/ClaudeAccountOutCard";
import { isIPhone } from "../../lib/isIPhone";
import { PendingUserInputCard } from "./PendingUserInputCard";
import { ThreadCreationFailedCard } from "./ThreadCreationFailedCard";
import { awaitsEmptyFeedSync } from "./thread-feed-header-reveal";
import { hasNewMessagesBelow, latestFeedMessageId } from "./thread-feed-new-below";
import {
  FLOATING_WORKING_CONTROL_COVERAGE,
  FloatingWorkingControl,
} from "./floating-working-control";
import { connectionFloatingStatus, type FloatingWorkingStatus } from "./floating-working-status";
import { ComposerReplyBar } from "./ComposerReplyBar";
import { useReplyContext } from "./replyContextStore";
import {
  derivePendingUserInputMaxHeight,
  ESTIMATED_KEYBOARD_HEIGHT,
  USER_INPUT_TOGGLE_DURATION_MS,
} from "./pendingUserInputLayout";
import {
  COMPOSER_LAYOUT_TRANSITION,
  COMPOSER_TRANSITION_DURATION_MS,
  ThreadComposer,
} from "./ThreadComposer";
import { estimateComposerChromeHeight } from "./composerChrome";
import { chatComposerPlaceholder } from "./composerPlaceholder";
import { ThreadFeed, type ThreadFeedProps } from "./ThreadFeed";
import type { ThreadContentPresentation } from "./threadContentPresentation";
import { resolveThreadFeedSubmissionAnchor } from "./thread-feed-live-follow";

export interface ThreadDetailScreenProps {
  readonly statusOpener: React.RefObject<((target: StatusCardTarget) => void) | null>;
  readonly statusTarget?: StatusCardTarget | undefined;
  readonly consumeStatusTarget: () => void;
  readonly worktreeSetup?: WorktreeSetupCardProps | null;
  readonly setupWorkingStartedAt?: string | null;
  readonly selectedThread: OrchestrationThreadShell;
  readonly repository: ThreadFeedProps["repository"];
  readonly contentPresentation: ThreadContentPresentation;
  readonly screenTone: StatusTone;
  readonly connectionError: string | null;
  readonly environmentLabel: string | null;
  readonly feedbackSubmissions: ReadonlyArray<CodexFeedbackSubmission>;
  readonly onDismissFeedback: (id: MessageId) => void;
  readonly selectedThreadFeed: ReadonlyArray<ThreadFeedEntry>;
  readonly checkpoints: ThreadFeedProps["checkpoints"];
  readonly proposedPlans: ThreadFeedProps["proposedPlans"];
  readonly activeWorkStartedAt: string | null;
  readonly coordinatorActivity: CoordinatorActivity | null;
  readonly sessionActivity: SessionActivityLabel;
  /**
   * The server has not created this thread yet. "preparing" runs while the
   * queued creation is delivered (a worktree may be checking out); "failed"
   * is a rejected creation whose content went back to the project draft.
   */
  readonly creationState:
    | { readonly kind: "preparing"; readonly preparingWorktree: boolean }
    | { readonly kind: "failed"; readonly reason: string; readonly onEditTask: () => void }
    | null;
  readonly activePendingApproval: PendingApproval | null;
  readonly respondingApprovalId: ApprovalRequestId | null;
  readonly activePendingUserInput: PendingUserInput | null;
  readonly activePendingUserInputDrafts: Record<string, PendingUserInputDraftAnswer>;
  readonly activePendingUserInputAnswers: Record<string, string | ReadonlyArray<string>> | null;
  readonly respondingUserInputId: ApprovalRequestId | null;
  readonly draftMessage: string;
  readonly draftAttachments: ReadonlyArray<DraftComposerAttachment>;
  readonly connectionStateLabel: EnvironmentConnectionPhase;
  /** Message sync status for the selected thread (drives the composer status pill). */
  readonly threadSyncStatus?: EnvironmentThreadStatus;
  /** Non-null when older turns exist beyond the loaded window. */
  readonly loadEarlier?: { readonly loading: boolean; readonly onLoadEarlier: () => void } | null;
  readonly assistantTimeline?: ThreadFeedProps["assistantTimeline"];
  /** This is the Assistant and its thread has messages, even if the feed shows none. */
  readonly savedAssistantChat?: boolean;
  /** The Assistant's overview above the conversation. */
  readonly feedListHeader?: ThreadFeedProps["listHeader"];
  /** The Assistant's ask cards under their replies. */
  readonly renderBeforeMessage?: ThreadFeedProps["renderBeforeMessage"];
  readonly renderFeedEntryAccessory?: ThreadFeedProps["renderEntryAccessory"];
  readonly composerPlaceholder?: string;
  /** Drawn right above the composer: Make decisions and its deck on the Assistant and coordinators. */
  readonly composerAccessory?: ReactNode;
  readonly replaceComposer?: boolean;
  /** iPhone: extra space under the composer for a bar drawn below it (the Assistant's tab bar). */
  readonly composerBottomLift?: number;
  /** After the last message: a coordinator's proposed tasks, a thread's linked task. */
  readonly feedFooter?: (scrollCaretVisible: boolean) => ReactElement;
  readonly quietDecisionContext?:
    | {
        state: QuietThreadState;
        draftRevision: number | undefined;
        statuses: readonly ProjectStatus[];
        auto: { blocked: () => boolean; target: QuietDecision; open: () => void } | undefined;
      }
    | undefined;
  readonly quietRevision?: number | undefined;
  readonly quietUnread?: boolean;
  readonly unreadRevision?: number | undefined;
  readonly environmentId: EnvironmentId;
  readonly projectWorkspaceRoot: string | null;
  readonly threadCwd: string | null;
  readonly selectedThreadQueueCount: number;
  readonly queuedMessages: ReadonlyArray<QueuedThreadMessage>;
  readonly dispatchingMessageId: MessageId | null;
  readonly serverConfig: T3ServerConfig | null;
  readonly layoutVariant?: LayoutVariant;
  readonly usesAutomaticContentInsets?: boolean;
  readonly onHeaderMaterialVisibilityChange?: (visible: boolean) => void;
  readonly onOpenConnectionEditor: () => void;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onPickDraftMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickDraftFiles: () => Promise<void>;
  readonly onNativePasteText: (paste: ComposerTextPaste) => Promise<void>;
  readonly onRemoveDraftImage: (imageId: string) => void;
  readonly onStopThread: () => void;
  readonly onSendMessage: () => Promise<MessageId | null>;
  readonly signInEnded: boolean;
  /** Reconnects, or opens pairing when `signInEnded`. */
  readonly onReconnectEnvironment: () => void;
  readonly onUpdateThreadModelSelection: (modelSelection: ModelSelection) => void;
  readonly onUpdateThreadRuntimeMode: (runtimeMode: RuntimeMode) => void;
  readonly onUpdateThreadInteractionMode: (interactionMode: ProviderInteractionMode) => void;
  readonly onRespondToApproval: (
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  readonly onSelectUserInputOption: (
    requestId: ApprovalRequestId,
    question: UserInputQuestion,
    value: string,
  ) => void;
  readonly onChangeUserInputCustomAnswer: (
    requestId: ApprovalRequestId,
    questionId: string,
    customAnswer: string,
  ) => void;
  readonly onSubmitUserInput: () => Promise<unknown>;
  readonly onDismissUserInput: () => Promise<unknown>;
  readonly showContent?: boolean;
}

function latestStreamingAssistantMessage(
  feed: ReadonlyArray<ThreadFeedEntry>,
): { readonly id: string; readonly textLength: number } | null {
  for (let index = feed.length - 1; index >= 0; index -= 1) {
    const entry = feed[index];
    if (entry?.type !== "message") {
      continue;
    }
    if (entry.message.role !== "assistant" || !entry.message.streaming) {
      continue;
    }
    return {
      id: entry.message.id,
      textLength: entry.message.text.length,
    };
  }

  return null;
}

function useStreamingHaptics(threadId: ThreadId, feed: ReadonlyArray<ThreadFeedEntry>) {
  const lastStreamingAssistantRef = useRef<{
    readonly id: string;
    readonly textLength: number;
  } | null>(null);
  const lastStreamHapticAtRef = useRef(0);
  const hydratedRef = useRef(false);
  const previousThreadIdRef = useRef(threadId);

  useEffect(() => {
    if (previousThreadIdRef.current !== threadId) {
      previousThreadIdRef.current = threadId;
      hydratedRef.current = false;
    }

    const latestStreamingMessage = latestStreamingAssistantMessage(feed);

    if (!hydratedRef.current) {
      hydratedRef.current = true;
      lastStreamingAssistantRef.current = latestStreamingMessage;
      return;
    }

    if (!latestStreamingMessage) {
      lastStreamingAssistantRef.current = null;
      return;
    }

    const previousStreamingMessage = lastStreamingAssistantRef.current;
    lastStreamingAssistantRef.current = latestStreamingMessage;

    const isNewStream = previousStreamingMessage?.id !== latestStreamingMessage.id;
    const textGrew =
      previousStreamingMessage?.id === latestStreamingMessage.id &&
      latestStreamingMessage.textLength > previousStreamingMessage.textLength;

    if (!isNewStream && !textGrew) {
      return;
    }

    const now = Date.now();
    if (!isNewStream && now - lastStreamHapticAtRef.current < 320) {
      return;
    }

    lastStreamHapticAtRef.current = now;
    void Haptics.selectionAsync();
  }, [threadId, feed]);
}

const USER_INPUT_TOGGLE_TIMING = {
  duration: USER_INPUT_TOGGLE_DURATION_MS,
  easing: Easing.out(Easing.cubic),
};

/** Space between the iPhone composer card and the top of the open keyboard. */
const PHONE_COMPOSER_KEYBOARD_GAP = 8;

export const ThreadDetailScreen = memo(function ThreadDetailScreen(props: ThreadDetailScreenProps) {
  const insets = useSafeAreaInsets();
  const isKeyboardVisible = useKeyboardState((state) => state.isVisible);
  const liveKeyboardHeight = useKeyboardState((state) => state.height);
  // Android can swallow the IME hide callbacks when the app is backgrounded
  // mid keyboard-hide (the reported repro: send — which blurs and starts the
  // hide — then Home within a second). The keyboard library's height AND
  // visibility then stay frozen open, so gating the sticky translation on
  // visibility alone still strands the composer after resume. Quarantine the
  // translation on every Android resume instead; any sign of a live keyboard
  // stream — an owned input gaining focus, or any visibility/height movement —
  // lifts it. A healthy resume sees no visual difference (the translation is
  // already zero while the keyboard is closed).
  const [keyboardStateSuspect, setKeyboardStateSuspect] = useState(false);
  useEffect(() => {
    if (Platform.OS !== "android") {
      return;
    }
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        setKeyboardStateSuspect(true);
      }
    });
    return () => {
      subscription.remove();
    };
  }, []);
  useEffect(() => {
    setKeyboardStateSuspect(false);
  }, [isKeyboardVisible, liveKeyboardHeight]);
  const handleOwnedInputFocusChange = useCallback((focused: boolean) => {
    if (focused) {
      setKeyboardStateSuspect(false);
    }
  }, []);
  const windowHeight = useWindowDimensions().height;
  const navigationHeaderHeight = useContext(HeaderHeightContext) || insets.top + IOS_NAV_BAR_HEIGHT;
  const agentLabel = `${props.selectedThread.modelSelection.instanceId} agent`;
  const selectedThreadKey = scopedThreadKey(props.environmentId, props.selectedThread.id);
  const composerEditorRef = useRef<ComposerEditorHandle>(null);
  const reply = useReplyContext(selectedThreadKey);
  const draftMessageRef = useRef(props.draftMessage);
  draftMessageRef.current = props.draftMessage;
  const composerOverlayRef = useRef<View>(null);
  const listRef = useRef<LegendListRef>(null);
  const feedTouchStartRef = useRef<{ pageX: number; pageY: number } | null>(null);
  const selectedThreadKeyRef = useRef(selectedThreadKey);
  const lastScrolledSubmittedMessageIdRef = useRef<MessageId | null>(null);
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);
  const handleComposerFocusChange = useCallback(
    (focused: boolean) => {
      setComposerFocused(focused);
      handleOwnedInputFocusChange(focused);
    },
    [handleOwnedInputFocusChange],
  );
  const [anchorMessageId, setAnchorMessageId] = useState<MessageId | null>(null);
  const [submittedMessageId, setSubmittedMessageId] = useState<MessageId | null>(null);
  const [endFollowEnabled, setEndFollowEnabled] = useState(true);
  // On iPhone keep the safe area in the measured dock. Translate it below
  // the keyboard as it opens, so the card follows the keyboard frame, but
  // keep PHONE_COMPOSER_KEYBOARD_GAP of it so the card does not sit flush on
  // the keyboard (the composer has no bottom padding of its own on iPhone).
  const phoneComposer = Platform.OS === "ios" && !Platform.isPad;
  const composerLift = phoneComposer ? (props.composerBottomLift ?? 0) : 0;
  const keyboardDockOffset = phoneComposer
    ? Math.max(0, insets.bottom + composerLift - PHONE_COMPOSER_KEYBOARD_GAP)
    : 0;
  const { progress: keyboardProgress } = useReanimatedKeyboardAnimation();
  const composerBottomInset = phoneComposer
    ? insets.bottom + composerLift
    : (Platform.OS === "android" ? isKeyboardVisible : composerExpanded || composerFocused)
      ? 0
      : Math.max(insets.bottom, 12);
  const focusedThread = useIsFocused();
  const opening = statusOpening({
    approval: !!props.activePendingApproval,
    userInput: !!props.activePendingUserInput,
    composerReplaced: !!props.replaceComposer,
    syncing: props.threadSyncStatus === "synchronizing",
    focused: focusedThread,
  });
  const statusCard = usePhoneStatus(
    focusedThread ? props.assistantTimeline : null,
    selectedThreadKey,
    opening.notification === "open" ? props.statusTarget : undefined,
    props.consumeStatusTarget,
  );
  useImperativeHandle(props.statusOpener, () => (target: StatusCardTarget) => {
    if (opening.tap === "decline") {
      Alert.alert(
        "Status",
        props.threadSyncStatus === "synchronizing"
          ? "Wait for this conversation to sync, then try again."
          : "Finish the current request, then open Status again.",
      );
      return;
    }
    statusCard.show(target);
  });
  const contentPresentationKind = props.contentPresentation.kind;
  // One floating pill above the composer: it reads the connection phase while
  // disconnected, the sync state while messages load, then the working timer
  // once the feed is settled.
  const connectionStatusVisible = useConnectionStatusVisible(
    props.connectionStateLabel !== "connected",
    props.connectionStateLabel === "offline",
    props.environmentId,
  );
  // Loading lines replace the sync pill; on iPhone the connection line takes the composer
  // placeholder's place, so only iPad and Android keep it in the floating pill.
  const chatLoading = useChatLoadingPresentation({
    scope: selectedThreadKey,
    contentKind: contentPresentationKind,
    syncStatus: props.threadSyncStatus,
    connectionPhase: props.connectionStateLabel,
    environmentLabel: props.environmentLabel,
    signInEnded: props.signInEnded,
  });
  const composerConnectionLine =
    phoneComposer && chatLoading.connection !== null ? (
      <ConnectionStatusLine line={chatLoading.connection} onRetry={props.onReconnectEnvironment} />
    ) : null;
  const floatingStatus = ((): FloatingWorkingStatus | null => {
    if (phoneComposer && props.connectionStateLabel !== "connected") {
      return null;
    }
    const connectionStatus = connectionFloatingStatus({
      connectionError: props.connectionError,
      connectionState: props.connectionStateLabel,
      environmentLabel: props.environmentLabel,
      signInEnded: props.signInEnded,
      onReconnect: props.onReconnectEnvironment,
    });
    if (connectionStatus !== null) {
      return connectionStatusVisible ? connectionStatus : null;
    }
    if (props.activePendingApproval !== null || props.activePendingUserInput !== null) {
      return null;
    }
    if (props.creationState?.kind === "preparing") {
      // The setup header already reports progress in the feed.
      if (props.worktreeSetup) return null;
      return {
        kind: "preparing",
        label: props.creationState.preparingWorktree ? "Setting up worktree…" : "Starting…",
      };
    }
    if (props.creationState?.kind === "failed") {
      return null;
    }
    if (props.sessionActivity && contentPresentationKind === "ready") {
      return { kind: "session", label: props.sessionActivity };
    }
    // No "Working for" pill (Loading-Flow: Gone). The feed's live row says
    // what the agent is doing.
    return null;
  })();
  const showWorkingControl = floatingStatus !== null;
  // Connection and working status occupy the same space. Keep the feed inset
  // stable when reconnecting hands off to syncing and then to a running turn.
  const showFloatingStatus =
    showWorkingControl ||
    (!phoneComposer && props.connectionStateLabel !== "connected") ||
    props.queuedMessages.length > 0 ||
    props.selectedThreadFeed.some(
      (entry) => "acknowledged" in entry && entry.acknowledged === true,
    );
  const selectedThreadFeed = props.selectedThreadFeed;
  const hasCompactableConversation =
    selectedThreadFeed.some(
      (entry) =>
        entry.type === "message" &&
        entry.message.role === "user" &&
        ((entry.message.attachments?.length ?? 0) > 0 ||
          entry.message.text.trim().toLowerCase() !== "/compact"),
    ) ||
    (Boolean(props.loadEarlier) && props.selectedThread.latestUserMessageAt !== null);
  const approvalInComposer =
    phoneComposer &&
    props.activePendingUserInput === null &&
    props.creationState?.kind !== "failed";
  const composerChrome = estimateComposerChromeHeight({
    phoneComposer,
    expanded: composerExpanded,
    hasDraftContent: props.draftMessage.trim().length > 0 || props.draftAttachments.length > 0,
    hasReplyBar: reply != null,
    hasApprovalPanel: approvalInComposer && props.activePendingApproval !== null,
  });
  const composerOverlapHeight = composerChrome + composerBottomInset;
  // While a user-input request is pending, the questionnaire owns the
  // composer slot outright: expanded it is the full card, collapsed it is a
  // composer-style bar in the same place (with its own stop control). The
  // composer never mounts into the transition, which keeps the collapse and
  // keyboard animations coherent. Collapse state is keyed by request id so a
  // new request re-expands automatically.
  const [collapsedUserInputRequestId, setCollapsedUserInputRequestId] =
    useState<ApprovalRequestId | null>(null);
  const activeUserInputRequestId = props.activePendingUserInput?.requestId ?? null;
  // The open /usage-limits panel for this thread, model and turn. Only the open
  // moment is stored: the rows read live provider data, so a redeemed reset
  // credit or refreshed probe shows through. Anything that spends quota closes
  // it: a new turn from any source, or the agent resuming after an approval or
  // answered question.
  const [usageLimitsPanel, setUsageLimitsPanel] = useState<{
    readonly key: string;
    readonly threadKey: string;
    readonly now: number;
  } | null>(null);
  // A pending approval or question is part of the key: once it is answered,
  // from this client or any other, the agent resumes and spends quota.
  const usageLimitsKey = [
    selectedThreadKey,
    props.selectedThread.modelSelection.instanceId,
    props.selectedThread.latestTurn?.turnId ?? "",
    props.activePendingApproval?.requestId ?? props.activePendingUserInput?.requestId ?? "",
  ].join(":");
  // Drop the snapshot as soon as the key changes so it cannot resurface stale.
  if (usageLimitsPanel !== null && usageLimitsPanel.key !== usageLimitsKey) {
    setUsageLimitsPanel(null);
  }
  const usageLimitsReport = useMemo(
    () =>
      usageLimitsPanel !== null && usageLimitsPanel.key === usageLimitsKey
        ? collectProviderUsageLimits(
            props.selectedThread.modelSelection.instanceId,
            props.serverConfig?.providers ?? [],
            props.serverConfig?.usageLimitSources ?? [],
            usageLimitsPanel.now,
          )
        : null,
    [
      props.selectedThread.modelSelection.instanceId,
      props.serverConfig,
      usageLimitsKey,
      usageLimitsPanel,
    ],
  );
  const showUsageLimits = useCallback(
    (report: UsageLimitsReport | null) =>
      setUsageLimitsPanel(
        report === null
          ? null
          : {
              key: usageLimitsKey,
              threadKey: selectedThreadKey,
              now: Date.parse(report.createdAt),
            },
      ),
    [selectedThreadKey, usageLimitsKey],
  );
  const dismissUsageLimits = useCallback(() => setUsageLimitsPanel(null), []);
  // A send may resolve after navigating away, so only the originating
  // thread's panel is cleared; a panel opened elsewhere in the meantime stays.
  const clearUsageLimitsFor = useCallback(
    (threadKey: string) =>
      setUsageLimitsPanel((current) =>
        current !== null && current.threadKey === threadKey ? null : current,
      ),
    [],
  );
  const userInputCollapsed =
    activeUserInputRequestId !== null && collapsedUserInputRequestId === activeUserInputRequestId;
  // The card's height RESERVES keyboard space at all times instead of
  // tracking the keyboard: transforms (the sticky translation) apply
  // same-frame on the UI thread while layout props lag a Yoga pass behind,
  // so any height that follows the keyboard flashes the card over the nav
  // header on the way up. With a constant height the keyboard transition is
  // pure translation — frame-perfect by construction — and the resting card
  // stays compact over the transcript. Before the first open the reserve is
  // an estimate; once a real height is known the card corrects once,
  // discretely.
  const [lastKnownKeyboardHeight, setLastKnownKeyboardHeight] = useState(0);
  useEffect(() => {
    if (liveKeyboardHeight > 0 && liveKeyboardHeight !== lastKnownKeyboardHeight) {
      setLastKnownKeyboardHeight(liveKeyboardHeight);
    }
  }, [lastKnownKeyboardHeight, liveKeyboardHeight]);
  const pendingUserInputMaxHeight = derivePendingUserInputMaxHeight({
    windowHeight,
    keyboardHeight:
      lastKnownKeyboardHeight > 0 ? lastKnownKeyboardHeight : ESTIMATED_KEYBOARD_HEIGHT,
    navigationHeaderHeight,
    // The questionnaire owns the composer slot, so only the composer's
    // bottom inset still overlaps.
    composerOverlapHeight: composerBottomInset,
  });
  const estimatedOverlayHeight = composerOverlapHeight;
  // The overlay's measured height includes the home-indicator inset (the
  // composer pads it), but contentInsetAdjustmentBehavior="automatic" makes
  // UIKit add the safe-area bottom to the content inset AGAIN — leaving a
  // dead strip between the resting content and the composer. Report the
  // overlay height minus the safe area; UIKit adds it back, and ThreadFeed
  // hands LegendList the same delta via contentInsetEndStaticAdjustment so
  // its end-scroll math matches the real resting position.
  const nativeInsetOvercount =
    props.usesAutomaticContentInsets === true && Platform.OS === "ios" ? insets.bottom : 0;
  const { contentInsetEndAdjustment, onComposerLayout } = useKeyboardChatComposerInset(
    listRef,
    composerOverlayRef,
    Math.max(0, estimatedOverlayHeight - nativeInsetOvercount),
    -nativeInsetOvercount,
    Platform.OS === "ios" ? COMPOSER_TRANSITION_DURATION_MS : 0,
  );
  // The expanded questionnaire is an absolute overlay on iOS, so it never
  // changes the measured overlay height (that constancy is what keeps the
  // feed from snapping on collapse/expand). The toggle choreography runs on
  // SHARED VALUES set directly in the tap handler — one JS hop, then the
  // card's rise/sink and the feed's end-inset glide animate in lockstep on
  // the UI thread, keyboard-style, instead of waiting on React mount +
  // onLayout + state round trips. Coverage (how far the card extends above
  // the bar) is measured straight into a shared value by the card's
  // onLayout, with no re-render.
  const userInputCardProgress = useSharedValue(1);
  const userInputInsetProgress = useSharedValue(1);
  const userInputCardCoverage = useSharedValue(0);
  const floatingControlCoverage = useSharedValue(
    showFloatingStatus ? FLOATING_WORKING_CONTROL_COVERAGE : 0,
  );
  useEffect(() => {
    floatingControlCoverage.value = withTiming(
      showFloatingStatus ? FLOATING_WORKING_CONTROL_COVERAGE : 0,
      { duration: 180, reduceMotion: ReduceMotion.System },
    );
  }, [floatingControlCoverage, showFloatingStatus]);
  // Android renders the expanded card in-flow (it cannot hit-test the iOS
  // overlay outside the bar's bounds), so its measured overlay height already
  // includes the card — the coverage extra is iOS-only.
  const userInputCoverageApplies = Platform.OS === "ios" && activeUserInputRequestId !== null;
  const combinedContentInsetEndAdjustment = useSharedValue(
    Math.max(0, estimatedOverlayHeight - nativeInsetOvercount) + THREAD_FEED_COMPOSER_GAP,
  );
  useAnimatedReaction(
    () =>
      contentInsetEndAdjustment.value +
      THREAD_FEED_COMPOSER_GAP -
      keyboardDockOffset * keyboardProgress.value +
      floatingControlCoverage.value +
      (userInputCoverageApplies ? userInputInsetProgress.value * userInputCardCoverage.value : 0),
    (value) => {
      combinedContentInsetEndAdjustment.value = value;
    },
    [userInputCoverageApplies, keyboardDockOffset, keyboardProgress],
  );
  const { freeze, scrollMessageToEnd } = useKeyboardScrollToEnd({ listRef });
  const endFollowEnabledRef = useRef(true);
  endFollowEnabledRef.current = endFollowEnabled;
  const overlayRepinTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previousWorkingControlStateRef = useRef({
    threadKey: selectedThreadKey,
    visible: false,
  });
  // The list's own corrections for these inset changes drift on short
  // content (and the error compounds across toggles), so deterministically
  // re-pin the end once a toggle settles: a no-op when the resting position
  // is already right, corrective when it is not. Follow state is re-checked
  // inside the callback — the user may grab the list during the settle
  // window, and yanking them back would override a live gesture.
  const scheduleOverlayRepin = useCallback(
    (delayMs: number) => {
      if (overlayRepinTimerRef.current !== null) {
        clearTimeout(overlayRepinTimerRef.current);
      }
      overlayRepinTimerRef.current = setTimeout(() => {
        overlayRepinTimerRef.current = null;
        if (!endFollowEnabledRef.current) {
          return;
        }
        void scrollMessageToEnd({ animated: false, closeKeyboard: false }).catch(() => {
          freeze.set(false);
        });
      }, delayMs);
    },
    [freeze, scrollMessageToEnd],
  );
  useEffect(
    () => () => {
      if (overlayRepinTimerRef.current !== null) {
        clearTimeout(overlayRepinTimerRef.current);
      }
    },
    [],
  );
  useEffect(() => {
    const previous = previousWorkingControlStateRef.current;
    const threadChanged = previous.threadKey !== selectedThreadKey;
    const visibilityChanged = previous.visible !== showFloatingStatus;
    previousWorkingControlStateRef.current = {
      threadKey: selectedThreadKey,
      visible: showFloatingStatus,
    };
    if ((!threadChanged && !visibilityChanged) || (threadChanged && !showFloatingStatus)) {
      return;
    }
    // LegendList applies the larger inset but does not re-anchor short
    // followed conversations when this floating coverage changes after the
    // initial load. Re-pin after the finite inset transition; the callback
    // checks follow state again so a user who scrolled up stays put.
    scheduleOverlayRepin(230);
  }, [scheduleOverlayRepin, selectedThreadKey, showFloatingStatus]);
  const handleToggleUserInputCollapsed = useCallback(() => {
    if (activeUserInputRequestId === null) {
      return;
    }
    if (userInputCollapsed) {
      // Expanding: card and feed glide start NOW, on the UI thread.
      userInputCardProgress.value = withTiming(1, USER_INPUT_TOGGLE_TIMING);
      userInputInsetProgress.value = withTiming(1, USER_INPUT_TOGGLE_TIMING);
      setCollapsedUserInputRequestId(null);
      scheduleOverlayRepin(USER_INPUT_TOGGLE_DURATION_MS + 50);
    } else {
      // Collapsing hides the custom-answer inputs; release the keyboard with
      // them instead of leaving it up over a dead responder.
      Keyboard.dismiss();
      userInputCardProgress.value = withTiming(0, USER_INPUT_TOGGLE_TIMING);
      // Instant: the sinking card still covers the strip being revealed, and
      // animating the inset downward is what drifted the short-content end
      // anchor.
      userInputInsetProgress.value = 0;
      setCollapsedUserInputRequestId(activeUserInputRequestId);
      scheduleOverlayRepin(60);
    }
  }, [
    activeUserInputRequestId,
    scheduleOverlayRepin,
    userInputCardProgress,
    userInputCollapsed,
    userInputInsetProgress,
  ]);
  useEffect(() => {
    // A new request always arrives expanded.
    userInputCardProgress.value = 1;
    userInputInsetProgress.value = 1;
  }, [activeUserInputRequestId, userInputCardProgress, userInputInsetProgress]);
  const showContent = props.showContent ?? true;
  const layoutVariant = props.layoutVariant ?? "compact";
  const isSplitLayout = layoutVariant === "split";
  const contentMaxWidth = isSplitLayout ? CHAT_CONTENT_MAX_WIDTH : undefined;
  const workspaceContentWidth = useWorkspaceContentWidth();
  const composerWidthStyle = useAnimatedStyle(() =>
    isSplitLayout && workspaceContentWidth !== null
      ? { width: workspaceContentWidth.value, right: undefined }
      : { width: undefined, right: 0 },
  );
  const selectedInstanceId = props.selectedThread.modelSelection.instanceId;
  const selectedProviderDriver = props.serverConfig?.providers.find(
    (candidate) => candidate.instanceId === selectedInstanceId,
  )?.driver;
  useStreamingHaptics(props.selectedThread.id, props.selectedThreadFeed);
  const selectedProviderSkills = useMemo(() => {
    const provider = props.serverConfig?.providers.find(
      (candidate) => candidate.instanceId === selectedInstanceId,
    );
    return provider
      ? resolveProviderSkillsForCwd(provider, props.threadCwd ?? props.projectWorkspaceRoot)
      : [];
  }, [props.projectWorkspaceRoot, props.serverConfig, props.threadCwd, selectedInstanceId]);

  useLayoutEffect(() => {
    selectedThreadKeyRef.current = selectedThreadKey;
    // A replaced or unmounted native editor may not emit a blur event.
    setComposerFocused(false);
  }, [selectedThreadKey, showContent]);

  useEffect(() => {
    setAnchorMessageId(null);
    setSubmittedMessageId(null);
    lastScrolledSubmittedMessageIdRef.current = null;
    setEndFollowEnabled(true);
    freeze.set(false);
  }, [freeze, selectedThreadKey]);

  useEffect(() => {
    if (
      submittedMessageId === null ||
      anchorMessageId !== submittedMessageId ||
      lastScrolledSubmittedMessageIdRef.current === submittedMessageId ||
      contentPresentationKind !== "ready" ||
      (!selectedThreadFeed.some(
        (entry) => entry.type === "message" && entry.id === submittedMessageId,
      ) &&
        !props.queuedMessages.some((message) => message.messageId === submittedMessageId))
    ) {
      return;
    }

    const targetThreadKey = selectedThreadKey;
    const frame = requestAnimationFrame(() => {
      if (selectedThreadKeyRef.current !== targetThreadKey) {
        return;
      }
      lastScrolledSubmittedMessageIdRef.current = submittedMessageId;
      // Wait for the keyboard dismissal (started by blur() on send) to finish
      // before scrolling: scrollMessageToEnd freezes keyboard-driven inset
      // updates while it runs, and a close event swallowed by that freeze
      // leaves the keyboard padding permanently applied — overshooting the
      // anchor and leaving a phantom bottom inset once the reply streams in.
      void KeyboardController.dismiss()
        .then(() => {
          if (
            selectedThreadKeyRef.current !== targetThreadKey ||
            lastScrolledSubmittedMessageIdRef.current !== submittedMessageId
          ) {
            return;
          }
          return scrollMessageToEnd({ animated: true, closeKeyboard: false });
        })
        .catch(() => {
          if (
            selectedThreadKeyRef.current !== targetThreadKey ||
            lastScrolledSubmittedMessageIdRef.current !== submittedMessageId
          ) {
            return;
          }
          lastScrolledSubmittedMessageIdRef.current = null;
          freeze.set(false);
        });
    });
    return () => cancelAnimationFrame(frame);
  }, [
    anchorMessageId,
    submittedMessageId,
    freeze,
    contentPresentationKind,
    props.queuedMessages,
    selectedThreadFeed,
    scrollMessageToEnd,
    selectedThreadKey,
  ]);

  const handleSendMessage = useCallback(async () => {
    const targetThreadKey = selectedThreadKey;
    const hasUserMessage = selectedThreadFeed.some(
      (entry) => entry.type === "message" && entry.message.role === "user",
    );
    const messageId = await props.onSendMessage();
    if (messageId === null || selectedThreadKeyRef.current !== targetThreadKey) {
      return messageId;
    }

    // A sent message makes the snapshot stale; a refused send leaves it in place.
    clearUsageLimitsFor(targetThreadKey);

    setSubmittedMessageId(messageId);
    setAnchorMessageId(
      resolveThreadFeedSubmissionAnchor({
        currentAnchorMessageId: anchorMessageId,
        submittedMessageId: messageId,
        hasStartedTurn: props.selectedThread.latestTurn !== null,
        hasUserMessage,
        queuedMessageCount: props.selectedThreadQueueCount,
      }),
    );
    composerEditorRef.current?.blur();
    return messageId;
  }, [
    anchorMessageId,
    clearUsageLimitsFor,
    props.onSendMessage,
    props.selectedThread.latestTurn,
    props.selectedThreadQueueCount,
    selectedThreadFeed,
    selectedThreadKey,
  ]);

  const handleEditPendingMessage = useCallback(async (message: QueuedThreadMessage) => {
    try {
      if (
        (await editPendingThreadMessage(message)) &&
        selectedThreadKeyRef.current === scopedThreadKey(message.environmentId, message.threadId)
      ) {
        composerEditorRef.current?.focus();
      }
    } catch (error) {
      Alert.alert(
        "Could not edit message",
        error instanceof Error ? error.message : "Please try again.",
      );
    }
  }, []);

  const collapseComposer = useCallback(() => {
    composerEditorRef.current?.blur();
  }, []);

  const handleUseArtifactTemplate = useCallback(
    (template: CodexArtifactTemplate) => {
      const currentDraft = draftMessageRef.current;
      const nextDraft = appendCodexArtifactTemplateUsePrompt(currentDraft, template);
      if (nextDraft !== currentDraft) {
        draftMessageRef.current = nextDraft;
        props.onChangeDraftMessage(nextDraft);
      }
      requestAnimationFrame(() => {
        composerEditorRef.current?.focus();
        composerEditorRef.current?.setSelection({ start: nextDraft.length, end: nextDraft.length });
      });
    },
    [props.onChangeDraftMessage],
  );

  const handleScrollToEnd = useCallback(() => {
    void Haptics.selectionAsync();
    void scrollMessageToEnd({ animated: true, closeKeyboard: false }).catch(() => {
      freeze.set(false);
    });
  }, [freeze, scrollMessageToEnd]);

  const quietContext = props.quietDecisionContext;
  const question = quietContext?.auto;
  const attempted = useRef<string | null>(null);
  useEffect(() => {
    if (
      !question ||
      !focusedThread ||
      !showContent ||
      contentPresentationKind !== "ready" ||
      props.threadSyncStatus !== "live"
    )
      return;
    const key = JSON.stringify([selectedThreadKey, question.target.id, question.target.version]);
    const attempt = decisionDeckAttempt(
      attempted.current,
      key,
      statusCard.open || !!props.statusTarget,
    );
    attempted.current = attempt.attempted;
    if (!attempt.open) return;
    if (
      !question.blocked() &&
      endFollowEnabled &&
      AppState.currentState === "active" &&
      !reply &&
      !props.draftMessage.trim() &&
      !props.draftAttachments.length &&
      !props.activePendingApproval &&
      !props.activePendingUserInput
    )
      question.open();
  }, [
    question,
    statusCard.open,
    props.statusTarget,
    focusedThread,
    showContent,
    contentPresentationKind,
    props.threadSyncStatus,
    selectedThreadKey,
    endFollowEnabled,
    reply,
    props.draftMessage,
    props.draftAttachments,
    props.activePendingApproval,
    props.activePendingUserInput,
  ]);
  const updatedQuestion =
    reply?.kind === "status" && reply.tag.openedAt
      ? quietContext?.statuses.find(
          (row) =>
            row.id === reply.tag.statusId &&
            row.decision &&
            !row.decision.answeredAt &&
            row.decision.openedAt !== reply.tag.openedAt,
        )
      : undefined;
  const changedDraft =
    !reply &&
    !!props.draftMessage.trim() &&
    quietDraftChanged(quietContext?.state, quietContext?.draftRevision);
  const decisionWarning =
    quietContext && (updatedQuestion || changedDraft) ? (
      <View className="px-5">
        <Text accessibilityLiveRegion="polite" className="text-[15px] text-foreground-muted">
          {updatedQuestion
            ? "This question changed."
            : "The decision list changed while you were typing."}
        </Text>
        {updatedQuestion || quietContext.state.decisions.length ? (
          <Pressable
            accessibilityRole="button"
            className="min-h-11 justify-center"
            onPress={() => {
              if (updatedQuestion)
                setStatusReplyTag(selectedThreadKey, statusReplyTagFor(updatedQuestion, "answer"));
              switchQuietDraft(selectedThreadKey, quietContext.state.revision);
            }}
          >
            <Text>{updatedQuestion ? "Answer the new one" : "Use the current questions"}</Text>
          </Pressable>
        ) : null}
      </View>
    ) : null;
  useQuietRead(
    props.environmentId,
    props.selectedThread.id,
    showContent &&
      endFollowEnabled &&
      contentPresentationKind === "ready" &&
      props.threadSyncStatus === "live" &&
      !props.activePendingApproval &&
      !props.activePendingUserInput
      ? props.unreadRevision
      : undefined,
  );
  const showScrollToEndButton = contentPresentationKind === "ready" && !endFollowEnabled;
  const latestMessageId = useMemo(
    () => latestFeedMessageId(props.selectedThreadFeed),
    [props.selectedThreadFeed],
  );
  // The newest message the reader had at the end; anything newer while scrolled up earns the dot.
  const [seenMessageId, setSeenMessageId] = useState(latestMessageId);
  if (endFollowEnabled && seenMessageId !== latestMessageId) {
    setSeenMessageId(latestMessageId);
  }
  const [seenRevision, setSeenRevision] = useState(props.quietRevision);
  if (endFollowEnabled && seenRevision !== props.quietRevision) {
    setSeenRevision(props.quietRevision);
  }
  const newMessagesBelow =
    (!endFollowEnabled &&
      (props.quietUnread || (props.quietRevision ?? 0) > (seenRevision ?? 0))) ||
    hasNewMessagesBelow({
      followingEnd: endFollowEnabled,
      latestMessageId,
      seenMessageId,
    });
  const { themeAppearance } = useAppearancePreferences();
  const isDarkMode = themeAppearance === "dark";

  const handleFeedTouchStart = useCallback((event: GestureResponderEvent) => {
    feedTouchStartRef.current = {
      pageX: event.nativeEvent.pageX,
      pageY: event.nativeEvent.pageY,
    };
  }, []);

  const handleFeedTouchMove = useCallback((event: GestureResponderEvent) => {
    const start = feedTouchStartRef.current;
    if (!start) {
      return;
    }
    const deltaX = event.nativeEvent.pageX - start.pageX;
    const deltaY = event.nativeEvent.pageY - start.pageY;
    if (Math.hypot(deltaX, deltaY) > 8) {
      feedTouchStartRef.current = null;
    }
  }, []);

  const handleFeedTouchEnd = useCallback(() => {
    if (feedTouchStartRef.current) {
      collapseComposer();
    }
    feedTouchStartRef.current = null;
  }, [collapseComposer]);

  const handleFeedTouchCancel = useCallback(() => {
    feedTouchStartRef.current = null;
  }, []);

  const approvalPanel = props.activePendingApproval ? (
    <PendingApprovalCard
      approval={props.activePendingApproval}
      embedded={approvalInComposer}
      respondingApprovalId={props.respondingApprovalId}
      onRespond={props.onRespondToApproval}
    />
  ) : null;

  return (
    <View className="flex-1">
      {statusCard.screen(decisionWarning)}
      {showContent ? (
        <View
          style={{
            flex: 1,
            opacity:
              props.activePendingApproval || (props.activePendingUserInput && !userInputCollapsed)
                ? 0.55
                : 1,
          }}
          onTouchStart={handleFeedTouchStart}
          onTouchMove={handleFeedTouchMove}
          onTouchEnd={handleFeedTouchEnd}
          onTouchCancel={handleFeedTouchCancel}
        >
          <View pointerEvents="none" className="absolute inset-0 bg-thread-canvas" />
          <ThreadFeed
            key={selectedThreadKey}
            environmentId={props.environmentId}
            threadId={props.selectedThread.id}
            repository={props.repository}
            linkedPullRequestUrl={props.selectedThread.linkedPullRequest?.url ?? null}
            workspaceRoot={props.threadCwd}
            feed={props.selectedThreadFeed}
            checkpoints={props.checkpoints}
            proposedPlans={props.proposedPlans}
            planSettings={props.selectedThread}
            planActionsDisabled={
              props.activeWorkStartedAt !== null ||
              props.activePendingApproval !== null ||
              props.activePendingUserInput !== null ||
              props.connectionStateLabel !== "connected"
            }
            worktreeSetup={props.worktreeSetup}
            setupWorkingStartedAt={props.setupWorkingStartedAt}
            queuedMessages={props.queuedMessages}
            dispatchingMessageId={props.dispatchingMessageId}
            onEditPendingMessage={handleEditPendingMessage}
            contentPresentation={props.contentPresentation}
            agentLabel={agentLabel}
            latestTurn={props.selectedThread.latestTurn}
            activeWorkStartedAt={props.activeWorkStartedAt}
            coordinatorActivity={props.coordinatorActivity}
            listRef={listRef}
            freeze={freeze}
            anchorMessageId={anchorMessageId}
            submittedMessageId={submittedMessageId}
            contentInsetEndAdjustment={combinedContentInsetEndAdjustment}
            contentTopInset={0}
            contentBottomInset={
              estimatedOverlayHeight +
              THREAD_FEED_COMPOSER_GAP +
              (showFloatingStatus ? FLOATING_WORKING_CONTROL_COVERAGE : 0)
            }
            contentMaxWidth={contentMaxWidth}
            layoutVariant={layoutVariant}
            usesAutomaticContentInsets={props.usesAutomaticContentInsets}
            onHeaderMaterialVisibilityChange={props.onHeaderMaterialVisibilityChange}
            onEndFollowEnabledChange={setEndFollowEnabled}
            skills={selectedProviderSkills}
            onUseArtifactTemplate={handleUseArtifactTemplate}
            loadEarlier={props.loadEarlier ?? null}
            assistantTimeline={props.assistantTimeline ?? null}
            listHeader={props.feedListHeader}
            awaitingEmptyFeedSync={awaitsEmptyFeedSync({
              syncStatus: props.threadSyncStatus,
              connection: props.connectionStateLabel,
              savedAssistantChat: props.savedAssistantChat === true,
            })}
            renderBeforeMessage={props.renderBeforeMessage}
            renderEntryAccessory={props.renderFeedEntryAccessory}
            footer={props.feedFooter?.(showScrollToEndButton)}
            loadingLines={chatLoading.lines}
          />
        </View>
      ) : (
        <View className="flex-1" />
      )}

      {/* Floating composer — sticks to keyboard via KeyboardStickyView */}
      {showContent ? (
        <KeyboardStickyView
          // iOS emits a native animated height target on both will-show and
          // will-hide, so stay subscribed for the full transition. Android
          // retains its background/resume stale-state quarantine.
          enabled={Platform.OS === "ios" || (isKeyboardVisible && !keyboardStateSuspect)}
          pointerEvents="box-none"
          style={{ position: "absolute", bottom: 0, left: 0, right: 0, top: 0 }}
          offset={{ closed: 0, opened: keyboardDockOffset }}
        >
          {/* The fixed sticky host gives this bottom-anchored child a stable
              coordinate space. Its top and height can then animate together
              instead of the auto-sized host jumping to Yoga's destination. */}
          <Animated.View
            layout={COMPOSER_LAYOUT_TRANSITION}
            pointerEvents="box-none"
            style={[{ position: "absolute", bottom: 0, left: 0, right: 0 }, composerWidthStyle]}
          >
            {/* No paddingTop here: the overlay's measured height becomes the
                list's bottom inset, so any padding above the pill/composer
                pushes the resting content floor up by the same amount. */}
            <View ref={composerOverlayRef} onLayout={onComposerLayout} className="w-full">
              <FloatingWorkingControl
                colorScheme={isDarkMode ? "dark" : "light"}
                status={floatingStatus}
                showScrollToEnd={showScrollToEndButton}
                newMessagesBelow={newMessagesBelow}
                onScrollToEnd={handleScrollToEnd}
              />
              <View className="w-full self-center" style={{ maxWidth: contentMaxWidth }}>
                {props.feedbackSubmissions.map((submission) => (
                  <ComposerFeedback
                    key={submission.id}
                    submission={submission}
                    onDismiss={() => props.onDismissFeedback(submission.id)}
                  />
                ))}
                {/* Phone-Accounts-Chat: when the Claude plan Projects run on is
                    out, offer the plan with the most left just above the composer. */}
                {isIPhone && activeUserInputRequestId === null ? (
                  <ClaudeAccountOutCard
                    providerDriver={selectedProviderDriver}
                    style={{ marginHorizontal: 20, marginBottom: 10 }}
                  />
                ) : null}
                {usageLimitsReport && activeUserInputRequestId === null ? (
                  <Animated.View
                    className="shrink-0 px-4 pb-3"
                    entering={FadeInDown.duration(220)}
                    exiting={FadeOut.duration(140)}
                  >
                    <ComposerUsageLimits
                      report={usageLimitsReport}
                      environmentId={props.environmentId}
                      onClose={dismissUsageLimits}
                    />
                  </Animated.View>
                ) : null}
                {props.creationState?.kind === "failed" ? (
                  <Animated.View
                    className="shrink-0 px-4"
                    style={{ paddingBottom: composerBottomInset }}
                    entering={FadeInDown.duration(220)}
                    exiting={FadeOut.duration(140)}
                  >
                    <ThreadCreationFailedCard
                      reason={props.creationState.reason}
                      onEditTask={props.creationState.onEditTask}
                    />
                  </Animated.View>
                ) : null}
                {!statusCard.isCoordinator && decisionWarning}
                {props.composerAccessory && activeUserInputRequestId === null ? (
                  <View
                    className="shrink-0 px-5 pb-1"
                    style={
                      props.replaceComposer ? { paddingBottom: composerBottomInset } : undefined
                    }
                  >
                    {props.composerAccessory}
                  </View>
                ) : null}
                {(!approvalInComposer && approvalPanel) || props.activePendingUserInput ? (
                  <Animated.View
                    className="shrink-0 gap-3 px-4 pb-3"
                    // The questionnaire replaces the composer, so it must pad
                    // the home indicator the composer normally covers.
                    style={
                      activeUserInputRequestId !== null
                        ? { paddingBottom: composerBottomInset }
                        : undefined
                    }
                    entering={FadeInDown.duration(220)}
                    exiting={FadeOut.duration(140)}
                  >
                    {!approvalInComposer ? approvalPanel : null}
                    {props.activePendingUserInput ? (
                      <PendingUserInputCard
                        pendingUserInput={props.activePendingUserInput}
                        maxHeight={pendingUserInputMaxHeight}
                        collapsed={userInputCollapsed}
                        onToggleCollapsed={handleToggleUserInputCollapsed}
                        onStopThread={props.onStopThread}
                        cardProgress={userInputCardProgress}
                        cardCoverage={userInputCardCoverage}
                        onInputFocusChange={handleOwnedInputFocusChange}
                        drafts={props.activePendingUserInputDrafts}
                        answers={props.activePendingUserInputAnswers}
                        respondingUserInputId={props.respondingUserInputId}
                        onSelectOption={props.onSelectUserInputOption}
                        onChangeCustomAnswer={props.onChangeUserInputCustomAnswer}
                        onSubmit={props.onSubmitUserInput}
                        onDismiss={props.onDismissUserInput}
                      />
                    ) : null}
                  </Animated.View>
                ) : null}
              </View>

              {/* Hidden (not unmounted) while a user-input request owns the
                composer slot, so composer drafts and editor state survive.
                A rejected creation has no thread to send to; the failure card
                owns the slot instead. */}
              <View
                style={
                  activeUserInputRequestId !== null ||
                  props.replaceComposer ||
                  props.creationState?.kind === "failed"
                    ? { display: "none" }
                    : undefined
                }
              >
                {props.draftAttachments.some(
                  (a) => a.type === "image" && a.id.startsWith("share-"),
                ) &&
                Platform.OS === "ios" &&
                !Platform.isPad ? (
                  <ShareDestinationControl
                    draftKey={selectedThreadKey}
                    attachments={props.draftAttachments}
                  />
                ) : null}
                <ThreadComposer
                  replyContext={reply}
                  replyBar={
                    reply ? (
                      <ComposerReplyBar
                        threadKey={selectedThreadKey}
                        reply={reply}
                        empty={props.draftMessage.length === 0}
                      />
                    ) : null
                  }
                  approvalPanel={approvalInComposer ? approvalPanel : null}
                  editorRef={composerEditorRef}
                  draftMessage={props.draftMessage}
                  draftAttachments={props.draftAttachments}
                  placeholder={
                    props.composerPlaceholder ??
                    (Platform.OS === "ios" && !Platform.isPad
                      ? chatComposerPlaceholder(props.selectedThreadFeed)
                      : props.assistantTimeline?.role === "coordinator"
                        ? "Message the coordinator"
                        : "Ask anything")
                  }
                  contentMaxWidth={contentMaxWidth}
                  connectionState={props.connectionStateLabel}
                  placeholderAccessory={composerConnectionLine}
                  environmentLabel={props.environmentLabel}
                  selectedThread={props.selectedThread}
                  hasCompactableConversation={hasCompactableConversation && !props.sessionActivity}
                  serverConfig={props.serverConfig}
                  queueCount={props.selectedThreadQueueCount}
                  environmentId={props.environmentId}
                  projectCwd={props.threadCwd ?? props.projectWorkspaceRoot}
                  // Follow-ups typed during setup wait in the draft: queueing
                  // them against a thread id the server may still reject
                  // would strand them in the outbox.
                  sendBlockedReason={
                    props.creationState?.kind === "preparing" ? "Starting the task…" : null
                  }
                  bottomInset={composerBottomInset}
                  onChangeDraftMessage={props.onChangeDraftMessage}
                  onPickDraftMedia={props.onPickDraftMedia}
                  onPickDraftFiles={props.onPickDraftFiles}
                  onNativePasteText={props.onNativePasteText}
                  onRemoveDraftImage={props.onRemoveDraftImage}
                  onStopThread={props.onStopThread}
                  onSendMessage={handleSendMessage}
                  onShowUsageLimits={showUsageLimits}
                  onUpdateModelSelection={props.onUpdateThreadModelSelection}
                  onUpdateRuntimeMode={props.onUpdateThreadRuntimeMode}
                  onUpdateInteractionMode={props.onUpdateThreadInteractionMode}
                  onExpandedChange={setComposerExpanded}
                  onEditorFocusChange={handleComposerFocusChange}
                />
              </View>
            </View>
          </Animated.View>
        </KeyboardStickyView>
      ) : null}
    </View>
  );
});
