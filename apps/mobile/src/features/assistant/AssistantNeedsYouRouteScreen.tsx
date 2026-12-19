import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  SUMMARY_SECTION_LIMIT,
  groupSummaryWaiting,
  summaryAgents,
  summaryPullRequests,
  summaryWorking,
} from "@t3tools/client-runtime/state/projectSummary";
import { EnvironmentId, type ProjectStatus } from "@t3tools/contracts";
import { useMemo, useState, type ReactNode } from "react";
import { Linking, Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppGlyph } from "../../components/AppSymbolGlyph";
import { AppText as Text } from "../../components/AppText";
import { ProjectMark } from "../../components/ProjectMark";
import { useThreadShells } from "../../state/entities";
import { FloatingHeader, HeaderCircleButton, WorkingDot } from "../status/statusUi";
import { useTaskPalette, UndoBanner, useUndoNotice } from "../tasks/taskUi";
import { ShimmeringWorkContent } from "../threads/thread-work-log";
import { MakeDecisions } from "./MakeDecisions";
import { useMobileStatusOverview } from "./useMobileNeedsYou";
import { useNeedsYouActions } from "./useNeedsYouActions";
import { MoveCard } from "./AssistantBoardSections";
import { useMinuteNow } from "../../lib/useMinuteNow";

// Fork-owned. Summary (design Phone-Status-Simple): Make decisions, then
// Working, Waiting on, Agents and Pull requests across the Assistant's
// Projects. A section with nothing in it is left out with its heading.

export type AssistantNeedsYouRouteParams = {
  readonly environmentId: string;
};

const AGENT_MARKS = 4;

export function AssistantNeedsYouRouteScreen({
  route,
}: StaticScreenProps<AssistantNeedsYouRouteParams>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const overview = useMobileStatusOverview(environmentId);
  const actions = useNeedsYouActions();
  const threads = useThreadShells();
  const palette = useTaskPalette();
  const now = useMinuteNow();
  const undo = useUndoNotice();
  const [allWaiting, setAllWaiting] = useState(false);
  const [allPullRequests, setAllPullRequests] = useState(false);

  const boards = overview.boards;
  const statuses = useMemo(
    () => boards.flatMap((board) => board.statuses.map((status) => ({ status, board }))),
    [boards],
  );
  const working = useMemo(() => {
    const byStatus = new Map<ProjectStatus, (typeof statuses)[number]>(
      statuses.map((entry) => [entry.status, entry]),
    );
    return summaryWorking(statuses.map((entry) => entry.status)).map((status) =>
      byStatus.get(status)!,
    );
  }, [statuses]);
  const waiting = useMemo(
    () => groupSummaryWaiting(statuses.map((entry) => entry.status)),
    [statuses],
  );
  // Agents and pull requests come from the threads this phone can see in the
  // Assistant's Projects; boards from other machines carry no thread shells.
  // Each Project's coordinator is left out of Agents, as on desktop.
  const projectThreads = useMemo(() => {
    const keys = new Set(boards.map((board) => `${board.environmentId}:${board.projectId}`));
    const coordinators = new Set(boards.map((board) => String(board.coordinatorThreadId)));
    return threads.filter(
      (thread) =>
        thread.archivedAt === null &&
        !coordinators.has(String(thread.id)) &&
        keys.has(`${thread.environmentId}:${thread.projectId}`),
    );
  }, [boards, threads]);
  const agents = useMemo(() => summaryAgents(projectThreads, null), [projectThreads]);
  const pullRequests = useMemo(() => {
    const all = summaryPullRequests(projectThreads);
    return {
      active: all.filter((pullRequest) => pullRequest.active),
      inactive: all.filter((pullRequest) => !pullRequest.active),
    };
  }, [projectThreads]);
  const boardOf = (projectId: string, environment: string) =>
    boards.find((board) => board.projectId === projectId && board.environmentId === environment);

  const openBoard = (board: (typeof boards)[number]) =>
    navigation.navigate("ProjectStatus", {
      environmentId: String(board.environmentId),
      projectId: String(board.projectId),
      homeId: String(environmentId),
    });

  const waitingRows = allWaiting
    ? { shown: waiting, more: false }
    : {
        shown: waiting.slice(0, SUMMARY_SECTION_LIMIT),
        more: waiting.length > SUMMARY_SECTION_LIMIT,
      };
  const prRows = allPullRequests
    ? { shown: [...pullRequests.active, ...pullRequests.inactive], more: false }
    : {
        shown: pullRequests.active.slice(0, SUMMARY_SECTION_LIMIT),
        more:
          pullRequests.active.length > SUMMARY_SECTION_LIMIT || pullRequests.inactive.length > 0,
      };

  const marksOf = (list: typeof agents.working) => {
    const seen = new Set<string>();
    const marks: ReactNode[] = [];
    for (const thread of list) {
      const key = `${thread.environmentId}:${thread.projectId}`;
      if (seen.has(key) || marks.length >= AGENT_MARKS) continue;
      seen.add(key);
      const board = boardOf(thread.projectId, thread.environmentId);
      marks.push(
        <ProjectMark
          key={key}
          projectId={thread.projectId}
          projectTitle={board?.projectTitle ?? thread.title}
          mark={board?.mark}
          size={22}
        />,
      );
    }
    return marks;
  };

  return (
    // A page sheet on iPhone already sits below the status bar.
    <View
      className="flex-1 bg-screen"
      style={{ paddingTop: Platform.OS === "ios" ? 0 : insets.top }}
    >
      <FloatingHeader
        left={
          <HeaderCircleButton
            label="Close Summary"
            glyph="close"
            onPress={() => navigation.goBack()}
          />
        }
        title="Summary"
      />
      <ScrollView
        contentContainerStyle={{
          paddingHorizontal: 22,
          paddingTop: 12,
          paddingBottom: Math.max(insets.bottom, 24),
          gap: 20,
        }}
      >
        <MakeDecisions items={overview.decisions} actions={actions} />

        {overview.moves.length > 0 ? (
          <SummarySection label="Your move">
            {overview.moves.map((move) => (
              <MoveCard
                key={JSON.stringify([
                  move.board.environmentId,
                  move.board.projectId,
                  move.status.id,
                ])}
                move={move}
                now={now}
                onDone={undo.show}
              />
            ))}
          </SummarySection>
        ) : null}

        {working.length > 0 ? (
          <SummarySection label="Working">
            {working.map(({ status, board }) => (
              <SummaryRow
                key={`${board.environmentId}:${board.projectId}:${status.id}`}
                label={`${status.title}, working`}
                onPress={() => openBoard(board)}
              >
                <ShimmeringWorkContent
                  icon="clock"
                  showIcon={false}
                  iconSubtleColor={palette.mutedForeground}
                  label={status.title}
                  textClassName="text-[17px] leading-[24px] text-foreground-muted"
                />
              </SummaryRow>
            ))}
          </SummarySection>
        ) : null}

        {waiting.length > 0 ? (
          <SummarySection label="Waiting on">
            {waitingRows.shown.map((row) => (
              <SummaryRow key={row.label} label={`${row.label}, ${row.count}`}>
                <RowTitle>{row.label}</RowTitle>
                <RowTrailing>{String(row.count)}</RowTrailing>
              </SummaryRow>
            ))}
            {waitingRows.more ? <ViewAllRow onPress={() => setAllWaiting(true)} /> : null}
          </SummarySection>
        ) : null}

        {agents.working.length > 0 || agents.failed.length > 0 || agents.finished.length > 0 ? (
          <SummarySection label="Agents">
            {agents.working.length > 0 ? (
              <View className="h-11 flex-row items-center gap-2.5">
                <View className="flex-row gap-[5px]">{marksOf(agents.working)}</View>
                <Text className="text-[17px] leading-[20px] text-foreground">
                  {agents.working.length} working
                </Text>
                <WorkingDot />
              </View>
            ) : null}
            {agents.failed.length > 0 ? (
              <View className="h-11 flex-row items-center gap-2.5">
                <View className="flex-row gap-[5px]">{marksOf(agents.failed)}</View>
                <Text className="text-[17px] leading-[20px] text-foreground-secondary">
                  {agents.failed.length} failed
                </Text>
              </View>
            ) : null}
            {agents.finished.length > 0 ? (
              <View className="h-11 flex-row items-center gap-2.5">
                <View className="flex-row gap-[5px]">{marksOf(agents.finished)}</View>
                <Text className="text-[17px] leading-[20px] text-foreground-secondary">
                  {agents.finished.length} finished
                </Text>
              </View>
            ) : null}
          </SummarySection>
        ) : null}

        {pullRequests.active.length > 0 ? (
          <SummarySection label="Pull requests" count={pullRequests.active.length}>
            {prRows.shown.map((pullRequest) => (
              <SummaryRow
                key={pullRequest.key}
                label={`${pullRequest.title}, ${pullRequest.label}`}
                onPress={() => void Linking.openURL(pullRequest.url)}
              >
                <AppGlyph
                  name="pull-request"
                  size={18}
                  colorClassName="accent-foreground-secondary"
                />
                <RowTitle>{pullRequest.title}</RowTitle>
                <RowTrailing>{pullRequest.label}</RowTrailing>
              </SummaryRow>
            ))}
            {prRows.more ? <ViewAllRow onPress={() => setAllPullRequests(true)} /> : null}
          </SummarySection>
        ) : null}

        {overview.remoteBoardsNotice ? (
          <Text className="text-[15px] text-foreground-muted">{overview.remoteBoardsNotice}</Text>
        ) : null}
      </ScrollView>
      <UndoBanner notice={undo.notice} onDismiss={undo.dismiss} />
    </View>
  );
}

function SummarySection(props: {
  readonly label: string;
  readonly count?: number;
  readonly children: ReactNode;
}) {
  return (
    <View>
      <View className="flex-row items-center gap-1.5 pb-0.5">
        <Text
          accessibilityRole="header"
          className="text-[15px] leading-[24px] text-foreground-muted"
        >
          {props.label}
        </Text>
        {props.count !== undefined ? (
          <Text className="text-[15px] leading-[24px] tabular-nums text-foreground-muted">
            {props.count}
          </Text>
        ) : null}
      </View>
      {props.children}
    </View>
  );
}

function SummaryRow(props: {
  readonly label: string;
  readonly onPress?: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole={props.onPress ? "button" : "text"}
      accessibilityLabel={props.label}
      disabled={props.onPress === undefined}
      onPress={props.onPress}
      className="min-h-11 w-full flex-row items-center gap-2.5"
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      {props.children}
    </Pressable>
  );
}

function RowTitle(props: { readonly children: string }) {
  return (
    <Text className="min-w-0 flex-1 text-[17px] leading-[24px] text-foreground" numberOfLines={1}>
      {props.children}
    </Text>
  );
}

function RowTrailing(props: { readonly children: string }) {
  return (
    <Text className="text-[15px] tabular-nums text-foreground-muted" numberOfLines={1}>
      {props.children}
    </Text>
  );
}

function ViewAllRow(props: { readonly onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      className="min-h-11 w-full justify-center"
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <Text className="text-[17px] leading-[24px] text-foreground-muted">View all</Text>
    </Pressable>
  );
}
