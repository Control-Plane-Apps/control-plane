import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { todayTasks } from "@t3tools/client-runtime/state/projects";
import { summaryAgeShort, summaryWorking } from "@t3tools/client-runtime/state/projectSummary";
import { EnvironmentId, statusKindSince } from "@t3tools/contracts";
import { useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { ProjectMark } from "../../components/ProjectMark";
import { useMinuteNow } from "../../lib/useMinuteNow";
import { FloatingHeader, HeaderCircleButton } from "../status/statusUi";
import {
  RowTitle,
  RowTrailing,
  SummaryRow,
  SummarySection,
  ViewAllRow,
} from "../status/summaryRows";
import { YourMoveActions } from "../status/YourMoveActions";
import { UndoBanner, useUndoNotice } from "../tasks/taskUi";
import { useMobileTaskStore, useTaskToday } from "../tasks/useMobileTasks";
import { MakeDecisions } from "./MakeDecisions";
import { OverviewQuestionAction } from "./OverviewQuestionAction";
import { useMobileStatusOverview } from "./useMobileNeedsYou";
import { useNeedsYouActions } from "./useNeedsYouActions";

// Fork-owned. Summary on the Assistant (design Phone-Overview): what needs
// you across every Project. Make decisions, your moves, today's tasks, then
// each Project with how much is working; a Project opens its own Summary.
// A section with nothing in it is left out with its heading.

export type AssistantNeedsYouRouteParams = {
  readonly environmentId: string;
};

const TODAY_TASKS_SHOWN = 5;

export function AssistantNeedsYouRouteScreen({
  route,
}: StaticScreenProps<AssistantNeedsYouRouteParams>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const overview = useMobileStatusOverview(environmentId);
  const actions = useNeedsYouActions();
  const now = useMinuteNow();
  const undo = useUndoNotice();
  const { tasks, actions: taskActions } = useMobileTaskStore();
  const today = useTaskToday();
  const dueToday = todayTasks(tasks, today);
  const [openMove, setOpenMove] = useState<string | null>(null);

  const openBoard = (board: (typeof overview.boards)[number]) =>
    navigation.navigate("ProjectStatus", {
      environmentId: String(board.environmentId),
      projectId: String(board.projectId),
      homeId: String(environmentId),
    });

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
          <SummarySection label="Your move" count={overview.moves.length}>
            {overview.moves.map((move) => {
              const { board, status, via } = move;
              const key = JSON.stringify([board.environmentId, board.projectId, status.id]);
              const expanded = openMove === key;
              return (
                <View key={key}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={status.title}
                    accessibilityState={{ expanded }}
                    onPress={() => setOpenMove(expanded ? null : key)}
                    className="min-h-11 w-full flex-row items-center gap-2.5"
                    style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
                  >
                    <ProjectMark
                      projectId={board.projectId}
                      projectTitle={board.projectTitle}
                      mark={board.mark}
                      size={22}
                    />
                    <Text
                      className={
                        expanded
                          ? "min-w-0 flex-1 text-[17px] leading-[24px] font-t3-medium text-foreground"
                          : "min-w-0 flex-1 text-[17px] leading-[24px] text-foreground"
                      }
                      numberOfLines={1}
                    >
                      {status.title}
                    </Text>
                    <RowTrailing>{summaryAgeShort(statusKindSince(status), now)}</RowTrailing>
                  </Pressable>
                  {expanded ? (
                    <View className="gap-2.5 pb-3 pl-8">
                      <Text className="text-[15px] leading-[21px] text-foreground-secondary">
                        {status.action ?? status.summary}
                      </Text>
                      <View className="flex-row items-center gap-1">
                        <View className="min-w-0 flex-1">
                          <YourMoveActions
                            onDone={undo.show}
                            {...board}
                            via={via}
                            statusActions={move.statusActions}
                            status={status}
                          />
                        </View>
                        {move.canAsk ? (
                          <OverviewQuestionAction
                            {...board}
                            homeId={move.homeId}
                            status={status}
                            direct={via === board.environmentId && !board.stale}
                          />
                        ) : null}
                      </View>
                    </View>
                  ) : null}
                </View>
              );
            })}
          </SummarySection>
        ) : null}

        {dueToday.length > 0 ? (
          <SummarySection label="Today" count={dueToday.length}>
            {dueToday.slice(0, TODAY_TASKS_SHOWN).map((task) => (
              <Pressable
                key={task.id}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: false }}
                accessibilityLabel={`Complete ${task.title}`}
                onPress={() => void taskActions.setCompleted(task, true)}
                className="min-h-11 flex-row items-center gap-2.5"
              >
                <View className="w-[22px] items-center">
                  <View className="size-[18px] rounded-full border border-border" />
                </View>
                <RowTitle>{task.title}</RowTitle>
              </Pressable>
            ))}
            {dueToday.length > TODAY_TASKS_SHOWN ? (
              <ViewAllRow onPress={() => navigation.navigate("PlanTasks", { view: "today" })} />
            ) : null}
          </SummarySection>
        ) : null}

        {overview.boards.length > 0 ? (
          <SummarySection label="Projects">
            {overview.boards.map((board) => {
              const working = summaryWorking(board.statuses).length;
              return (
                <SummaryRow
                  key={`${board.environmentId}:${board.projectId}`}
                  label={
                    working > 0 ? `${board.projectTitle}, ${working} working` : board.projectTitle
                  }
                  onPress={() => openBoard(board)}
                >
                  <ProjectMark
                    projectId={board.projectId}
                    projectTitle={board.projectTitle}
                    mark={board.mark}
                    size={22}
                  />
                  <RowTitle>{board.projectTitle}</RowTitle>
                  <RowTrailing>{working > 0 ? `${working} working` : ""}</RowTrailing>
                </SummaryRow>
              );
            })}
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
