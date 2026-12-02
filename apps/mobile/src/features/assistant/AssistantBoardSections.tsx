import { statusKindSince, type AssistantStatusBoard, type EnvironmentId } from "@t3tools/contracts";
import { todayTasks } from "@t3tools/client-runtime/state/projects";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { FoundationCard } from "../../components/FoundationSurfaces";
import { useMinuteNow } from "../../lib/useMinuteNow";
import {
  formatElapsed,
  statusGroupOf,
  groupProjectStatuses,
  STATUS_GROUP_LABEL,
} from "../status/projectStatus.logic";
import { YourMoveActions } from "../status/YourMoveActions";
import { UndoBanner, useUndoNotice } from "../tasks/taskUi";
import { useMobileTaskStore, useTaskToday } from "../tasks/useMobileTasks";
import { useAppNavigation } from "../threads/sidebar-navigation-shell";
import { StatusProjectTag } from "./StatusProjectTag";
import { AssistantSectionHeader, NeedsYouList } from "./NeedsYouList";
import { useSentNeedsYouKeys, type NeedsYouActions } from "./useNeedsYouActions";
import { type useMobileStatusOverview } from "./useMobileNeedsYou";

type Overview = ReturnType<typeof useMobileStatusOverview>;

export function AssistantInputs({
  overview,
  actions,
}: {
  readonly overview: Pick<Overview, "decisions" | "moves">;
  readonly actions: NeedsYouActions;
}) {
  const undo = useUndoNotice();
  const sentKeys = useSentNeedsYouKeys();
  const now = useMinuteNow();
  return (
    <>
      {overview.decisions.length ? (
        <View>
          <AssistantSectionHeader label="Decide" count={overview.decisions.length} />
          <NeedsYouList items={overview.decisions} actions={actions} sentKeys={sentKeys} />
        </View>
      ) : null}
      {overview.moves.length ? (
        <View className="gap-1">
          <AssistantSectionHeader label="Your move" count={overview.moves.length} />
          {overview.moves.map(({ board, status, via, statusActions }) => (
            <FoundationCard
              key={JSON.stringify([board.environmentId, board.projectId, status.id])}
              className="gap-2"
            >
              <StatusProjectTag
                projectId={board.projectId}
                title={board.projectTitle}
                mark={board.mark}
              />
              <View className="flex-row items-center gap-2">
                <Text className="flex-1 text-base font-t3-semibold">{status.title}</Text>
                <Text className="text-xs tabular-nums text-foreground-muted">
                  {formatElapsed(statusKindSince(status), now)}
                </Text>
              </View>
              {status.action !== status.title ? (
                <Text className="text-[15px] text-foreground-secondary">
                  {status.action ?? status.summary}
                </Text>
              ) : null}
              <YourMoveActions
                onDone={undo.show}
                {...board}
                via={via}
                statusActions={statusActions}
                status={status}
              />
            </FoundationCard>
          ))}
        </View>
      ) : null}
      <UndoBanner inline notice={undo.notice} onDismiss={undo.dismiss} />
    </>
  );
}

export function AssistantBoardSections({
  overview,
  actions,
  homeId,
}: {
  readonly overview: Overview;
  readonly actions: NeedsYouActions;
  readonly homeId: EnvironmentId;
}) {
  const navigation = useAppNavigation();
  const { tasks, actions: taskActions } = useMobileTaskStore();
  const today = useTaskToday();
  const rows = todayTasks(tasks, today);
  return (
    <>
      <View>
        <AssistantSectionHeader
          label="Today"
          count={rows.length}
          action={{
            label: "Tasks",
            onPress: () => navigation.navigate("PlanTasks", { view: "today" }),
          }}
        />
        {rows.map((task) => (
          <Pressable
            key={task.id}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: false }}
            accessibilityLabel={`Complete ${task.title}`}
            onPress={() => void taskActions.setCompleted(task, true)}
            className="min-h-11 flex-row items-center gap-2"
          >
            <View className="size-4 rounded-full border border-border" />
            <Text className="flex-1 text-base">{task.title}</Text>
          </Pressable>
        ))}
      </View>
      {overview.remoteBoardsNotice ? (
        <Text className="text-sm text-foreground-muted">{overview.remoteBoardsNotice}</Text>
      ) : null}
      <AssistantInputs overview={overview} actions={actions} />
      {overview.boards.map((board) => (
        <ProjectSummary
          key={JSON.stringify([board.environmentId, board.projectId])}
          board={board}
          onPress={() =>
            navigation.navigate("ProjectStatus", {
              environmentId: board.environmentId,
              projectId: board.projectId,
              homeId,
            })
          }
        />
      ))}
    </>
  );
}

function ProjectSummary({
  board,
  onPress,
}: {
  readonly board: AssistantStatusBoard;
  readonly onPress: () => void;
}) {
  const count = (group: "in-progress" | "waiting" | "queued") =>
    board.statuses.filter((row) => statusGroupOf(row) === group).length;
  const waiting = count("waiting");
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      className="min-h-11 flex-row items-center gap-2 border-t border-border"
    >
      <Text className="flex-1 text-[14px]">
        <Text className="font-t3-semibold">{board.projectTitle}</Text> · {count("in-progress")}{" "}
        moving ·{" "}
        <Text className={waiting ? "text-warning-foreground" : undefined}>{waiting} waiting</Text> ·{" "}
        {count("queued")} queued
      </Text>
      <Text className="text-foreground-muted">›</Text>
    </Pressable>
  );
}

export function LinkedBoard({
  board,
  overview,
  actions,
}: {
  readonly board: AssistantStatusBoard;
  readonly overview: Overview;
  readonly actions: NeedsYouActions;
}) {
  const now = useMinuteNow();
  const groups = groupProjectStatuses(board.statuses);
  return (
    <View className="gap-2 px-4 py-3">
      <Text className="text-xl font-t3-semibold">{board.projectTitle}</Text>
      <AssistantInputs
        actions={actions}
        overview={{
          moves: overview.moves.filter((m) => m.board === board),
          decisions: overview.decisions.filter(
            (d) => d.projectId === board.projectId && d.environmentId === board.environmentId,
          ),
        }}
      />
      {groups
        .filter((g) => g.group !== "your-move" && g.group !== "needs-you")
        .map(({ group, statuses }) => (
          <View key={group}>
            <AssistantSectionHeader label={STATUS_GROUP_LABEL[group]} count={statuses.length} />
            {statuses.map((status) => (
              <View key={status.id} className="gap-1 py-2">
                <Text className="font-t3-semibold">{status.title}</Text>
                <Text className="text-sm text-foreground-muted">
                  {group === "waiting"
                    ? `${status.waitingOn ?? status.summary} · ${formatElapsed(statusKindSince(status), now)}`
                    : status.summary}
                </Text>
              </View>
            ))}
          </View>
        ))}
    </View>
  );
}
