import {
  askAnswerMessageIds,
  assistantWorkingOn,
  collectAskCards,
  isGlobalAssistant,
} from "@t3tools/client-runtime/state/assistant-home";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { NativeStackHeaderItem } from "@react-navigation/native-stack";
import type { OrchestrationThread, ThreadId } from "@t3tools/contracts";
import { useCallback, useMemo, type ReactNode } from "react";

import type { AndroidHeaderAction } from "../../components/AndroidScreenHeader";
import { useEnvironmentServerConfig, useProjects } from "../../state/entities";
import { withNativeGlassHeaderItem } from "../layout/native-glass-header-items";
import { useAppNavigation } from "../threads/sidebar-navigation-shell";
import { AssistantAskCards, AssistantOverview } from "./AssistantScreenParts";
import {
  anchorAskCards,
  withoutAskActivities,
  latestAssistantBrief,
  withoutAnsweredMessages,
} from "./assistantScreen.logic";
import { useMobileNeedsYou } from "./useMobileNeedsYou";
import { useNeedsYouActions } from "./useNeedsYouActions";

// Fork-owned. Turns the thread screen into the iPhone Assistant when the open
// thread is the cross-Project Assistant's coordinator: its compact header,
// the overview above the conversation, ask cards inside it, and the
// Needs-you pill above the composer. Null for every other thread.

export interface AssistantScreen<E> {
  readonly feed: ReadonlyArray<E>;
  readonly listHeader: ReactNode;
  readonly renderEntryAccessory: (
    entry: { readonly id: string },
    renderMarkdown: (markdown: string) => ReactNode,
  ) => ReactNode;
  readonly composerPlaceholder: string;
  readonly iosRightItems: ReadonlyArray<NativeStackHeaderItem>;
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
  const needsYou = useMobileNeedsYou(active ? environmentId : null);
  const workingOn = useMemo(() => (active ? assistantWorkingOn(project) : []), [active, project]);
  const brief = useMemo(
    () => (active && detail !== null ? latestAssistantBrief(detail.messages, project.id) : null),
    [active, detail, project],
  );
  const askCards = useMemo(
    () => (active && detail !== null ? collectAskCards(detail.activities, detail.messages) : []),
    [active, detail],
  );
  const feed = useMemo(
    () =>
      active
        ? withoutAskActivities(
            withoutAnsweredMessages(input.feed, askAnswerMessageIds(askCards)),
            new Set(askCards.map((card) => card.activityId)),
          )
        : input.feed,
    [active, askCards, input.feed],
  );
  const anchoredCards = useMemo(() => anchorAskCards(feed, askCards), [askCards, feed]);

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
    const iosRightItems: NativeStackHeaderItem[] = [
      ...(needsYou.length > 0
        ? [
            withNativeGlassHeaderItem({
              type: "button",
              label: "",
              accessibilityLabel: `Needs you, ${needsYou.length} questions`,
              icon: { type: "sfSymbol" as const, name: "tray" as const },
              identifier: "assistant-needs-you",
              onPress: seeAllNeedsYou,
            }),
          ]
        : []),
      ...(canSchedule
        ? [
            withNativeGlassHeaderItem({
              type: "button",
              label: "",
              accessibilityLabel: "Schedules",
              icon: { type: "sfSymbol" as const, name: "clock" as const },
              identifier: "assistant-schedules",
              onPress: openSchedules,
            }),
          ]
        : []),
      withNativeGlassHeaderItem({
        type: "button",
        label: "",
        accessibilityLabel: "Assistant settings",
        icon: { type: "sfSymbol" as const, name: "gearshape" as const },
        identifier: "assistant-settings",
        onPress: openSettings,
      }),
    ];
    const androidActions: AndroidHeaderAction[] = [
      ...(needsYou.length > 0
        ? [
            {
              accessibilityLabel: "Needs you",
              icon: "bell.badge" as const,
              onPress: seeAllNeedsYou,
            },
          ]
        : []),
      ...(canSchedule
        ? [{ accessibilityLabel: "Schedules", icon: "clock" as const, onPress: openSchedules }]
        : []),
      { accessibilityLabel: "Assistant settings", icon: "gearshape", onPress: openSettings },
    ];
    return { iosRightItems, androidActions };
  }, [canSchedule, needsYou.length, openSchedules, openSettings, seeAllNeedsYou]);

  const hasConversation = feed.some(
    (entry) => entry.type === "message" && entry.message?.role === "assistant",
  );
  const listHeader = useMemo(
    () =>
      hasConversation && workingOn.length === 0 ? null : (
        <AssistantOverview
          brief={hasConversation ? null : brief}
          needsYou={hasConversation ? [] : needsYou}
          workingOn={workingOn}
          actions={actions}
          onSeeAllNeedsYou={seeAllNeedsYou}
        />
      ),
    [actions, brief, hasConversation, needsYou, seeAllNeedsYou, workingOn],
  );
  if (!active) return null;
  return {
    feed,
    listHeader,
    renderEntryAccessory,
    composerPlaceholder: "Ask anything",
    iosRightItems: header.iosRightItems,
    androidActions: header.androidActions,
  };
}
