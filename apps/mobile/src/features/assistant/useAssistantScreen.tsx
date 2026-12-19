import {
  askAnswerMessageIds,
  assistantWorkingOn,
  collectAskCards,
  isGlobalAssistant,
  showsTodayHome,
} from "@t3tools/client-runtime/state/assistant-home";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type {
  NativeStackHeaderItem,
  NativeStackHeaderItemButton,
  NativeStackHeaderItemMenu,
} from "@react-navigation/native-stack";
import type { OrchestrationThread, ThreadId } from "@t3tools/contracts";
import { statusKindSince } from "@t3tools/contracts";
import { useIsFocused } from "@react-navigation/native";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { AppState } from "react-native";

import type { AndroidHeaderAction } from "../../components/AndroidScreenHeader";
import { isIPhone } from "../../lib/isIPhone";
import { useEnvironmentServerConfig, useProjects } from "../../state/entities";
import { PhoneSideMenu } from "../layout/PhoneSideMenu";
import { ProjectMark } from "../../components/ProjectMark";
import { formatElapsed } from "../status/projectStatus.logic";
import { AssistantMark } from "./AssistantMark";
import { withNativeGlassHeaderItem } from "../layout/native-glass-header-items";
import { useAppNavigation } from "../threads/sidebar-navigation-shell";
import { AssistantBoardSections } from "./AssistantBoardSections";
import {
  AssistantAskCards,
  AssistantOverview,
  AssistantToday,
  ShowEarlierChatsButton,
  type AssistantTodayRow,
} from "./AssistantScreenParts";
import {
  anchorAskCards,
  assistantGreeting,
  assistantOverviewVisible,
  withoutAskActivities,
  latestAssistantBrief,
  withoutAnsweredMessages,
} from "./assistantScreen.logic";
import { readAssistantLastViewed, writeAssistantLastViewed } from "./assistantLastViewed";
import { useComposerDecisions } from "./MakeDecisions";
import { useMobileStatusOverview, type NeedsYouItem } from "./useMobileNeedsYou";
import { useNeedsYouActions, useOpenThread } from "./useNeedsYouActions";
import { chatComposerPlaceholder } from "../threads/composerPlaceholder";

// Fork-owned. Turns the thread screen into the iPhone Assistant when the open
// thread is the cross-Project Assistant's coordinator: its compact header,
// the overview above the conversation, ask cards inside it, and the
// Needs-you pill above the composer. Null for every other thread.

const NO_DECISIONS: ReadonlyArray<NeedsYouItem> = [];

export interface AssistantScreen<E> {
  readonly feed: ReadonlyArray<E>;
  readonly listHeader: ReactNode;
  readonly renderEntryAccessory: (
    entry: { readonly id: string },
    renderMarkdown: (markdown: string) => ReactNode,
  ) => ReactNode;
  readonly composerPlaceholder: string;
  readonly iosRightItems: ReadonlyArray<NativeStackHeaderItem>;
  /** iPhone: the leading menu button that opens `menu`. */
  readonly iosLeftItems: ReadonlyArray<NativeStackHeaderItem>;
  /** iPhone: the Assistant menu drawer, mounted once by the thread screen. */
  readonly menu: ReactNode;
  /** iPhone: Make decisions or its deck, drawn right above the composer. */
  readonly composerAccessory: ReactNode;
  /** iPhone: the screen shows the Assistant / Main screen tab bar under the composer. */
  readonly showTabBar: boolean;
  readonly androidActions: ReadonlyArray<AndroidHeaderAction>;
}

export function useAssistantScreen<
  E extends {
    readonly id: string;
    readonly type: string;
    readonly createdAt: string;
    readonly message?: { readonly id: string; readonly role: string };
  },
>(input: {
  readonly project: EnvironmentProject | null;
  readonly threadId: ThreadId | null;
  readonly detail: Pick<OrchestrationThread, "messages" | "activities"> | null;
  readonly feed: ReadonlyArray<E>;
}): AssistantScreen<E> | null {
  const { project, detail } = input;
  const active =
    project !== null &&
    isGlobalAssistant(project) &&
    project.assistant?.coordinatorThreadId === input.threadId;
  const navigation = useAppNavigation();
  const projects = useProjects();
  const serverConfig = useEnvironmentServerConfig(active ? project.environmentId : null);
  const actions = useNeedsYouActions();
  const environmentId = project?.environmentId ?? null;

  const environmentProjects = useMemo(
    () => (active ? projects.filter((candidate) => candidate.environmentId === environmentId) : []),
    [active, environmentId, projects],
  );
  const projectsById = useMemo(
    () => new Map(environmentProjects.map((candidate) => [candidate.id as string, candidate])),
    [environmentProjects],
  );
  const overview = useMobileStatusOverview(active ? environmentId : null);
  const inputCount = overview.decisions.length + overview.moves.length;
  const workingOn = useMemo(() => (active ? assistantWorkingOn(project) : []), [active, project]);
  const brief = useMemo(
    () => (active && detail !== null ? latestAssistantBrief(detail.messages, project.id) : null),
    [active, detail, project],
  );
  const askCards = useMemo(
    () => (active && detail !== null ? collectAskCards(detail.activities, detail.messages) : []),
    [active, detail],
  );
  const fullFeed = useMemo(
    () =>
      active
        ? withoutAskActivities(
            withoutAnsweredMessages(input.feed, askAnswerMessageIds(askCards)),
            new Set(askCards.map((card) => card.activityId)),
          )
        : input.feed,
    [active, askCards, input.feed],
  );
  // The welcome covers Today only when it is empty or after 6 h away, the
  // same rule as web (showsTodayHome); the conversation then waits behind
  // "Show earlier chats".
  const now = useMinuteNowWhile(active);
  const homeView = useAssistantHomeView(
    active && isIPhone,
    `${environmentId ?? ""}:${input.threadId ?? ""}`,
  );
  const homeCoversChat =
    active &&
    isIPhone &&
    detail !== null &&
    detail.messages.length > 0 &&
    showsTodayHome({
      today: true,
      dismissed: homeView.dismissed,
      openedAt: homeView.openedAt,
      lastViewedAt: homeView.lastViewedAt,
      messages: detail.messages,
    });
  const split = useMemo(
    () =>
      homeCoversChat
        ? { today: [] as ReadonlyArray<E>, earlierCount: fullFeed.length }
        : { today: fullFeed, earlierCount: 0 },
    [fullFeed, homeCoversChat],
  );
  const feed = split.today;
  const anchoredCards = useMemo(() => anchorAskCards(feed, askCards), [askCards, feed]);
  const [menuOpen, setMenuOpen] = useState(false);
  // Make decisions (boards Phone-Assistant-Decide, Phone-Decide): the pill
  // under the greeting, or above the composer once there's a conversation;
  // the deck answers them one at a time above the composer.
  const decide = useComposerDecisions(
    active && isIPhone ? overview.decisions : NO_DECISIONS,
    actions,
  );
  const openThread = useOpenThread();

  const seeAllNeedsYou = useCallback(() => {
    if (environmentId === null) return;
    navigation.navigate("AssistantNeedsYou", { environmentId: String(environmentId) });
  }, [environmentId, navigation]);
  const openSettings = useCallback(() => {
    navigation.navigate("SettingsSheet", {
      screen: "SettingsContent",
      params: { screen: "Settings" },
    });
  }, [navigation]);

  const canSchedule = serverConfig?.environment.capabilities.projectSchedules !== undefined;
  const assistantProjectId = active ? project.id : null;
  const openSchedules = useCallback(() => {
    if (environmentId === null || assistantProjectId === null) return;
    navigation.navigate("ProjectSheet", {
      screen: "ProjectSchedules",
      params: { environmentId: String(environmentId), projectId: String(assistantProjectId) },
    });
  }, [assistantProjectId, environmentId, navigation]);

  const renderEntryAccessory = useCallback(
    (entry: { readonly id: string }, renderMarkdown: (markdown: string) => ReactNode) => {
      const cards = anchoredCards.get(entry.id);
      if (cards === undefined || environmentId === null) return null;
      return (
        <AssistantAskCards
          environmentId={environmentId}
          cards={cards}
          renderMarkdown={renderMarkdown}
          projectsById={projectsById}
        />
      );
    },
    [anchoredCards, environmentId, projectsById],
  );

  const header = useMemo(() => {
    const summaryLabel = inputCount > 0 ? `Summary (${inputCount})` : "Summary";
    const actions = [
      {
        label: summaryLabel,
        icon: "tray" as const,
        identifier: "assistant-needs-you",
        onPress: seeAllNeedsYou,
      },
      ...(canSchedule
        ? [
            {
              label: "Schedules",
              icon: "clock" as const,
              identifier: "assistant-schedules",
              onPress: openSchedules,
            },
          ]
        : []),
      {
        label: "Assistant settings",
        icon: "gearshape" as const,
        identifier: "assistant-settings",
        onPress: openSettings,
      },
    ];
    const iosRightItems: NativeStackHeaderItem[] = isIPhone
      ? [
          withNativeGlassHeaderItem<NativeStackHeaderItemMenu>({
            type: "menu",
            label: "",
            accessibilityLabel:
              inputCount > 0 ? `Assistant actions, ${inputCount} need you` : "Assistant actions",
            icon: { type: "sfSymbol", name: "ellipsis" },
            identifier: "assistant-actions",
            width: 44,
            menu: {
              title: "",
              items: actions.map(({ label, icon, onPress }) => ({
                type: "action",
                label,
                icon: { type: "sfSymbol", name: icon },
                onPress,
              })),
            },
          }),
        ]
      : actions.map(({ label, icon, identifier, onPress }) =>
          withNativeGlassHeaderItem<NativeStackHeaderItemButton>({
            type: "button",
            label: "",
            accessibilityLabel:
              identifier === "assistant-needs-you" ? `Summary, ${inputCount} need you` : label,
            icon: { type: "sfSymbol" as const, name: icon },
            identifier,
            onPress,
          }),
        );
    const androidActions: AndroidHeaderAction[] = [
      ...[
        {
          accessibilityLabel: "Summary",
          icon: "bell.badge" as const,
          onPress: seeAllNeedsYou,
        },
      ],
      ...(canSchedule
        ? [{ accessibilityLabel: "Schedules", icon: "clock" as const, onPress: openSchedules }]
        : []),
      { accessibilityLabel: "Assistant settings", icon: "gearshape", onPress: openSettings },
    ];
    if (isIPhone) {
      // Boards Main and Phone-Assistant-Chat: the menu on the left, the count of
      // what needs the user on the right.
      iosRightItems.splice(
        0,
        iosRightItems.length,
        withNativeGlassHeaderItem<NativeStackHeaderItemButton>({
          type: "button",
          label: inputCount > 0 ? String(inputCount) : "",
          accessibilityLabel: inputCount > 0 ? `Summary, ${inputCount} need you` : "Summary",
          ...(inputCount > 0 ? {} : { icon: { type: "sfSymbol" as const, name: "tray" } }),
          identifier: "assistant-needs-you",
          width: 44,
          onPress: seeAllNeedsYou,
        }),
      );
    }
    const iosLeftItems: NativeStackHeaderItem[] = isIPhone
      ? [
          withNativeGlassHeaderItem<NativeStackHeaderItemButton>({
            type: "button",
            label: "",
            accessibilityLabel: "Assistant menu",
            icon: { type: "sfSymbol", name: "line.3.horizontal" },
            identifier: "assistant-menu",
            onPress: () => setMenuOpen(true),
          }),
        ]
      : [];
    return { iosRightItems, iosLeftItems, androidActions };
  }, [canSchedule, inputCount, openSchedules, openSettings, seeAllNeedsYou]);

  const menu = useMemo(
    () =>
      !active || !isIPhone ? null : (
        <PhoneSideMenu
          open={menuOpen}
          onClose={() => setMenuOpen(false)}
          title="Assistant"
          mark={<AssistantMark size={26} />}
          actions={[
            { key: "summary", label: "Summary", icon: "status", onPress: seeAllNeedsYou },
            ...(canSchedule
              ? [
                  {
                    key: "schedules",
                    label: "Schedules",
                    icon: "schedule" as const,
                    onPress: openSchedules,
                  },
                ]
              : []),
            {
              key: "settings",
              label: "Assistant settings",
              icon: "settings",
              onPress: openSettings,
            },
          ]}
        />
      ),
    [active, canSchedule, menuOpen, openSchedules, openSettings, seeAllNeedsYou],
  );

  const todayRows = useMemo<AssistantTodayRow[]>(() => {
    if (!active || !isIPhone) return [];
    const rows: AssistantTodayRow[] = overview.moves.map((move) => {
      const { board, status } = move;
      const direct = move.via === board.environmentId && !board.stale;
      return {
        key: JSON.stringify([board.environmentId, board.projectId, status.id]),
        title: status.title,
        detail: status.action && status.action !== status.title ? status.action : status.summary,
        age: formatElapsed(statusKindSince(status), now),
        icon: (
          <ProjectMark
            projectId={board.projectId}
            projectTitle={board.projectTitle}
            mark={board.mark}
            size={26}
          />
        ),
        onPress: () =>
          direct ? openThread(board.environmentId, board.coordinatorThreadId) : seeAllNeedsYou(),
      };
    });
    // Decisions are answered from Make decisions, not listed here.
    return rows;
  }, [active, now, openThread, overview.moves, seeAllNeedsYou]);

  const hasConversation = feed.some(
    (entry) => entry.type === "message" && entry.message?.role === "assistant",
  );
  // The overview sits above the conversation, so it waits for the messages:
  // drawn alone while they load, it showed Today and Tasks first on launch and
  // then scrolled away when the chat arrived.
  const showOverview = assistantOverviewVisible({
    active,
    hasEnvironment: environmentId !== null,
    detailLoaded: detail !== null,
  });
  const earlierCount = split.earlierCount;
  const listHeader = useMemo(() => {
    if (!showOverview) return null;
    if (isIPhone) {
      const earlier =
        earlierCount > 0 ? <ShowEarlierChatsButton onPress={homeView.dismiss} /> : null;
      if (hasConversation) return earlier;
      return (
        <>
          {earlier}
          <AssistantToday
            greeting={assistantGreeting(new Date(now).getHours())}
            rows={todayRows}
            action={decide.button}
          />
        </>
      );
    }
    return (
      <AssistantOverview brief={hasConversation ? null : brief} workingOn={workingOn}>
        <AssistantBoardSections overview={overview} actions={actions} />
      </AssistantOverview>
    );
  }, [
    actions,
    decide.button,
    showOverview,
    brief,
    earlierCount,
    hasConversation,
    homeView.dismiss,
    now,
    overview,
    todayRows,
    workingOn,
  ]);
  if (!active) return null;
  return {
    feed,
    listHeader,
    renderEntryAccessory,
    composerPlaceholder: chatComposerPlaceholder(feed),
    iosRightItems: header.iosRightItems,
    iosLeftItems: header.iosLeftItems,
    menu,
    composerAccessory: isIPhone
      ? (decide.deck ?? (hasConversation || !showOverview ? decide.button : null))
      : null,
    showTabBar: isIPhone,
    androidActions: header.androidActions,
  };
}

/** A minute clock that only ticks while `enabled`, so other threads never re-render on it. */
function useMinuteNowWhile(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const interval = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(interval);
  }, [enabled]);
  return now;
}

interface AssistantHomeView {
  readonly openedAt: number;
  readonly lastViewedAt: number | null;
  readonly dismissed: boolean;
  readonly dismiss: () => void;
}

/**
 * Web takes the open time once per thread open. A phone keeps the screen
 * mounted for days, so an open is also coming back to it: the screen
 * regaining focus or the app returning to the foreground. The last view is
 * remembered on open, on leaving the screen and when the app backgrounds.
 */
function useAssistantHomeView(enabled: boolean, key: string): AssistantHomeView {
  const focused = useIsFocused();
  const visible = enabled && focused;
  const [view, setView] = useState(() => ({ ...openHomeView(key), visible }));
  const dismiss = useCallback(() => setView((current) => ({ ...current, dismissed: true })), []);
  // A new thread, or coming back to this one, is a new open.
  if (view.key !== key || (visible && !view.visible)) {
    setView({ ...openHomeView(key), visible });
  } else if (!visible && view.visible) {
    setView({ ...view, visible: false });
  }

  useEffect(() => {
    if (!visible) return;
    const remember = () => writeAssistantLastViewed(key, Date.now());
    remember();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") setView({ ...openHomeView(key), visible: true });
      remember();
    });
    return () => {
      subscription.remove();
      remember();
    };
  }, [key, visible]);

  return {
    openedAt: view.openedAt,
    lastViewedAt: view.lastViewedAt,
    dismissed: view.dismissed,
    dismiss,
  };
}

function openHomeView(key: string) {
  return {
    key,
    openedAt: Date.now(),
    lastViewedAt: readAssistantLastViewed(key),
    dismissed: false,
  };
}
