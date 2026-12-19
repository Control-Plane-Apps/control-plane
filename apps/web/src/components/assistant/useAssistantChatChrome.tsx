import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  askAnswerMessageIds,
  collectAskCards,
  collectPings,
  isGlobalAssistant,
} from "@t3tools/client-runtime/state/assistant-home";
import { taskCounts } from "@t3tools/client-runtime/state/projects";
import {
  requestOlderThreadTurns,
  threadHasOlderTurns,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  ASSISTANT_BRIEF_SCHEDULE_ID,
  type AssistantStatusBoard as StatusBoard,
  type EnvironmentId,
  type OrchestrationMessage,
  type OrchestrationThreadActivity,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { describeCadence } from "@t3tools/shared/schedules";
import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";

import { useMemoryInbox } from "../settings/useMemoryInbox";
import { useRightPanelStore } from "~/rightPanelStore";
import { useAssistantOverviewStore } from "./assistantOverviewStore";
import { useProjects, useThreadShellsForProjectRefs } from "~/state/entities";
import { useTaskToday, useTasks } from "~/state/tasks";
import { useEnvironmentThread } from "~/state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { AssistantHeader } from "./AssistantHeader";
import { AssistantInbox } from "./AssistantInbox";
import { useAssistantInboxState } from "./useAssistantInboxState";
import { AssistantOverview } from "./AssistantOverview";
import { AssistantStatusBoard } from "./AssistantStatusBoard";
import { AssistantTodayEmpty } from "./AssistantTodayEmpty";
import { showsEarlierChatsPill, showsTodayHome } from "./assistantTodayHome.logic";
import {
  AssistantTimelineCardsContext,
  type AssistantTimelineCardsValue,
} from "./AssistantTimelineCards";
import { useAssistantHomeEnvironment, useSendToThread } from "./useAssistant";

import { useAssistantNeedsYouState } from "./useAssistantNeedsYou";

// Fork-owned. Everything ChatView swaps in when the thread on screen is one
// of the Assistant's channels, kept here so ChatView only gains a few lines.

export interface AssistantChatChrome {
  readonly header: ReactNode;
  /** The Overview right-panel tab: Needs you, Working on and Today. */
  readonly overview: ReactNode;
  /** The Status right-panel tab: one Project's board at a time. */
  readonly statusBoard: ReactNode;
  /** Replaces the timeline: the Assistant home over the Today conversation. */
  readonly inbox: ReactNode | null;
  /** Shown in place of the empty timeline before a channel has messages. */
  readonly emptyTimeline: ReactNode;
  /** Answers shown inside ask cards, which the timeline leaves out. */
  readonly hiddenMessageIds: ReadonlySet<string>;
  readonly wrapTimeline: (timeline: ReactNode) => ReactNode;
}

const EMPTY_IDS: ReadonlySet<string> = new Set();

export function useAssistantChatChrome(input: {
  readonly project: EnvironmentProject | null;
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly runtimeMode: RuntimeMode;
  readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly messages: ReadonlyArray<OrchestrationMessage>;
  readonly rightPanelOpen: boolean;
}): AssistantChatChrome | null {
  const { project, environmentId, threadId } = input;
  const enabled = project !== null && environmentId !== null && isGlobalAssistant(project);
  const navigate = useNavigate();
  const projects = useProjects();
  const send = useSendToThread();
  const inboxKey = `${environmentId}:${threadId}`;
  const assistantSettings = useAssistantHomeEnvironment()?.serverConfig?.settings.assistant ?? null;
  const needsYouState = useAssistantNeedsYouState();
  const needsYou = needsYouState.items;
  const { tasks } = useTasks();
  const taskToday = useTaskToday();
  const tasksTodayCount = useMemo(
    () => (enabled ? taskCounts(tasks, taskToday).today : 0),
    [enabled, taskToday, tasks],
  );

  const projectRefs = useMemo(
    () =>
      enabled && project !== null
        ? [{ environmentId: project.environmentId, projectId: project.id }]
        : [],
    [enabled, project],
  );
  const homeThreads = useThreadShellsForProjectRefs(projectRefs);
  // Older turns on the server that this client has not loaded: an empty
  // timeline is not an empty conversation.
  const threadState = useEnvironmentThread(
    enabled ? environmentId : null,
    enabled ? threadId : null,
  );
  const hasOlderTurns = threadHasOlderTurns(threadState);

  const asks = useMemo(
    () => (enabled ? collectAskCards(input.activities, input.messages) : []),
    [enabled, input.activities, input.messages],
  );
  const pings = useMemo(
    () => (enabled ? collectPings(input.activities) : []),
    [enabled, input.activities],
  );
  const { unreadCount, onOpenChange } = useAssistantInboxState(inboxKey, pings);
  // Taken once when a thread opens: the home only covers Today when the user
  // has been away (see showsTodayHome), never re-evaluated on a timer.
  const [homeView, setHomeView] = useState(() => openHomeView(inboxKey));
  if (homeView.key !== inboxKey) {
    setHomeView(() => openHomeView(inboxKey));
  }
  // Remember when this client last saw the channel: on open, when the window
  // hides, and when the user leaves it.
  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;
    const remember = () => writeLastViewed(inboxKey, Date.now());
    const onVisibility = () => {
      if (document.visibilityState === "hidden") remember();
    };
    remember();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", remember);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", remember);
      remember();
    };
  }, [enabled, inboxKey]);
  const hiddenMessageIds = useMemo(
    () => (asks.length > 0 ? askAnswerMessageIds(asks) : EMPTY_IDS),
    [asks],
  );
  const projectsById = useMemo(
    () =>
      new Map(
        projects
          .filter((candidate) => candidate.environmentId === environmentId)
          .map((candidate) => [candidate.id as string, candidate] as const),
      ),
    [environmentId, projects],
  );

  const goToThread = useCallback(
    (env: EnvironmentId, target: ThreadId) =>
      navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(env, target)),
      }),
    [navigate],
  );

  const replyHere = useCallback(
    (text: string) => {
      if (environmentId === null || threadId === null) return;
      void send({ environmentId, threadId, text, runtimeMode: input.runtimeMode });
    },
    [environmentId, input.runtimeMode, send, threadId],
  );

  const cardsValue = useMemo<AssistantTimelineCardsValue>(
    () => ({
      asksByActivityId: new Map(asks.map((card) => [card.activityId, card] as const)),
      pingsByActivityId: new Map(pings.map((ping) => [ping.activityId, ping] as const)),
      projectsById,
      onOpenCoordinator: (projectId) => {
        const target = projectsById.get(projectId);
        if (target?.assistant == null) return;
        void goToThread(target.environmentId, target.assistant.coordinatorThreadId);
      },
      onPingReply: replyHere,
    }),
    [asks, goToThread, pings, projectsById, replyHere],
  );

  // Called on every render, Assistant or not: hooks must run in the same order.
  const memoryInbox = useMemoryInbox({ poll: true, enabled });
  const memoryWaiting =
    memoryInbox.state.phase === "ready" ? memoryInbox.state.proposals.length : 0;

  if (!enabled || project === null || environmentId === null || threadId === null) return null;
  const coordinatorId = project.assistant!.coordinatorThreadId;
  const channelThreads = homeThreads
    .filter((thread) => thread.pinnedAt != null && thread.id !== coordinatorId)
    .filter((thread) => thread.archivedAt == null)
    .toSorted((a, b) => (a.pinnedAt ?? "").localeCompare(b.pinnedAt ?? ""));
  const schedules = project.assistant?.schedules ?? [];
  const channelSchedule = schedules.find(
    (schedule) =>
      schedule.enabled &&
      (schedule.target === threadId ||
        (schedule.target === "coordinator" && threadId === coordinatorId)),
  );
  const description =
    threadId === coordinatorId
      ? "Talks to every Project coordinator and workspace"
      : channelSchedule
        ? `${channelLabelFor(channelThreads, threadId)} · ${describeCadence(channelSchedule.cron)}`
        : "Channel";
  const briefSchedule = schedules.find(
    (schedule) => schedule.id === ASSISTANT_BRIEF_SCHEDULE_ID && schedule.enabled,
  );
  const tasksReach = assistantSettings?.tasks ?? "edit";
  const openTasks = () => void navigate({ to: "/tasks/$view", params: { view: "today" } });
  const openSettings = () => void navigate({ to: "/settings/assistant" });
  const openMemoryInbox = () => void navigate({ to: "/settings/memory" });

  const ref = scopeThreadRef(environmentId, threadId);
  const openBoard = (board: StatusBoard) => {
    useAssistantOverviewStore
      .getState()
      .setStatusProjectKey(`${board.environmentId}:${board.projectId}`);
    useRightPanelStore.getState().open(ref, "status");
  };
  const homeItems = needsYouState.moves.map(({ board, status }) => ({
    since: status.kindSince ?? status.updatedAt,
    key: JSON.stringify([board.environmentId, board.projectId, status.id]),
    title: status.title,
    summary: status.action ?? status.summary,
    projectTitle: board.projectTitle,
    projectId: board.projectId,
    mark: projects.find(
      (project) => project.id === board.projectId && project.environmentId === board.environmentId,
    )?.mark,
    onOpen: () => openBoard(board),
  }));
  const todayHome = (
    <AssistantTodayEmpty
      kind={threadId === coordinatorId ? "today" : "channel"}
      channelLabel={channelLabelFor(channelThreads, threadId)}
      briefTime={briefSchedule ? (assistantSettings?.briefTime ?? "07:00") : null}
      briefDays={assistantSettings?.briefDays ?? "weekdays"}
      items={homeItems}
      questions={needsYou.length}
      loading={needsYouState.loading}
      incomplete={
        needsYouState.failed ||
        needsYouState.machines.some(
          (machine) =>
            machine.state !== "online" &&
            !needsYouState.liveEnvironmentIds.has(machine.environmentId),
        )
      }
      onOpenQuestions={() => useRightPanelStore.getState().open(ref, "status")}
      now={new Date()}
      onOpenSettings={openSettings}
    />
  );
  const homeCoversChat =
    input.messages.length > 0 &&
    showsTodayHome({
      today: threadId === coordinatorId,
      dismissed: homeView.key === inboxKey && homeView.dismissed,
      openedAt: homeView.openedAt,
      lastViewedAt: homeView.lastViewedAt,
      messages: input.messages,
    });

  return {
    header: (
      <AssistantHeader
        key={inboxKey}
        description={description}
        inboxCount={unreadCount}
        inbox={<AssistantInbox pings={pings} onReply={replyHere} />}
        onInboxOpenChange={onOpenChange}
        rightPanelOpen={input.rightPanelOpen}
        onShowEarlier={
          showsEarlierChatsPill({
            homeCoversChat,
            loadedMessages: input.messages.length,
            hasOlderTurns,
          })
            ? () => {
                setHomeView((view) => ({ ...view, dismissed: true }));
                if (input.messages.length === 0 && environmentId !== null && threadId !== null)
                  requestOlderThreadTurns(environmentId, threadId);
              }
            : undefined
        }
      />
    ),
    overview: (
      <AssistantOverview
        assistant={project}
        composerThreadId={threadId}
        needsYou={needsYou}
        needsYouStatus={needsYouState}
        tasksToday={tasksReach === "off" ? null : { count: tasksTodayCount, onOpen: openTasks }}
        memoryInbox={{ count: memoryWaiting, onOpen: openMemoryInbox }}
      />
    ),
    statusBoard: (
      <AssistantStatusBoard
        projects={projects}
        state={needsYouState}
        tasks={tasksReach === "off" ? null : { onOpen: openTasks }}
        memoryInbox={{ count: memoryWaiting, onOpen: openMemoryInbox }}
      />
    ),
    emptyTimeline: todayHome,
    inbox: homeCoversChat ? todayHome : null,
    hiddenMessageIds,
    wrapTimeline: (timeline) => (
      <AssistantTimelineCardsContext value={cardsValue}>{timeline}</AssistantTimelineCardsContext>
    ),
  };
}

function channelLabelFor(
  channels: ReadonlyArray<{ readonly id: string; readonly title: string }>,
  threadId: string,
): string {
  return channels.find((channel) => channel.id === threadId)?.title ?? "Channel";
}

const LAST_VIEWED_PREFIX = "assistant:lastViewedAt:";

function openHomeView(key: string) {
  return { key, openedAt: Date.now(), lastViewedAt: readLastViewed(key), dismissed: false };
}

function readLastViewed(key: string): number | null {
  try {
    const value = Number(window.localStorage.getItem(LAST_VIEWED_PREFIX + key));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function writeLastViewed(key: string, at: number): void {
  try {
    window.localStorage.setItem(LAST_VIEWED_PREFIX + key, String(at));
  } catch {
    // Storage can be unavailable (private mode); the message time still counts.
  }
}
