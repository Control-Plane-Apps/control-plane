import { scopedThreadKey } from "../../lib/scopedEntities";
import { setStatusReplyTag } from "../status/statusReplyStore";
import { StatusReplyAction } from "../status/StatusReplyAction";
import { statusKindSince, type AssistantStatusBoard } from "@t3tools/contracts";
import { todayTasks } from "@t3tools/client-runtime/state/projects";
import { useState } from "react";
import { OverviewStatusDisclosure } from "./OverviewStatusDisclosure";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { FoundationCard } from "../../components/FoundationSurfaces";
import { useMinuteNow } from "../../lib/useMinuteNow";
import {
  formatElapsed,
  statusReplyTagFor,
  groupProjectStatuses,
  STATUS_GROUP_LABEL,
} from "../status/projectStatus.logic";
import { YourMoveActions } from "../status/YourMoveActions";
import { UndoBanner, useUndoNotice } from "../tasks/taskUi";
import { useMobileTaskStore, useTaskToday } from "../tasks/useMobileTasks";
import { useAppNavigation } from "../threads/sidebar-navigation-shell";
import { StatusProjectTag } from "./StatusProjectTag";
import { AssistantSectionHeader, NeedsYouList } from "./NeedsYouList";
import { useOpenThread, useSentNeedsYouKeys, type NeedsYouActions } from "./useNeedsYouActions";
import { type useMobileStatusOverview } from "./useMobileNeedsYou";

type Overview = ReturnType<typeof useMobileStatusOverview>;

function AssistantInputs({
  overview,
  actions,
  showEmpty = false,
}: {
  readonly overview: Pick<Overview, "decisions" | "moves">;
  readonly actions: NeedsYouActions;
  readonly showEmpty?: boolean;
}) {
  const undo = useUndoNotice();
  const sentKeys = useSentNeedsYouKeys();
  const now = useMinuteNow();
  return (
    <>
      {overview.decisions.length || showEmpty ? (
        <View>
          <AssistantSectionHeader label="Decide" count={overview.decisions.length} />
          <NeedsYouList items={overview.decisions} actions={actions} sentKeys={sentKeys} />
        </View>
      ) : null}
      {overview.moves.length || showEmpty ? (
        <View className="gap-1">
          <AssistantSectionHeader label="Your move" count={overview.moves.length} />
          {overview.moves.map((move) => (
            <MoveCard
              key={JSON.stringify([move.board.environmentId, move.board.projectId, move.status.id])}
              move={move}
              now={now}
              onDone={undo.show}
            />
          ))}
        </View>
      ) : null}
      <UndoBanner inline notice={undo.notice} onDismiss={undo.dismiss} />
    </>
  );
}

function MoveCard({
  move,
  now,
  onDone,
}: {
  move: Overview["moves"][number];
  now: number;
  onDone: Parameters<typeof YourMoveActions>[0]["onDone"];
}) {
  const [expanded, setExpanded] = useState(false);
  const { board, status, via } = move;
  const openThread = useOpenThread();
  const direct = via === board.environmentId && !board.stale;
  const reply = () => {
    if (!direct) return;
    setStatusReplyTag(
      scopedThreadKey(board.environmentId, board.coordinatorThreadId),
      statusReplyTagFor(status, false),
    );
    openThread(board.environmentId, board.coordinatorThreadId);
  };
  return (
    <FoundationCard className="gap-2">
      <StatusProjectTag projectId={board.projectId} title={board.projectTitle} mark={board.mark} />
      <OverviewStatusDisclosure
        {...board}
        status={status}
        direct={direct}
        now={now}
        ask={status.action !== status.title ? (status.action ?? status.summary) : undefined}
        expanded={expanded}
        onToggle={() => setExpanded((value) => !value)}
      />
      <View className="flex-row items-center gap-1">
        <View className="min-w-0 flex-1">
          <YourMoveActions
            onDone={onDone}
            {...board}
            via={via}
            statusActions={move.statusActions}
            status={status}
          />
        </View>
        <StatusReplyAction
          onPress={reply}
          disabledHint={direct ? undefined : `Connect to ${board.machineLabel} to reply.`}
        />
      </View>
    </FoundationCard>
  );
}

export function AssistantBoardSections({
  overview,
  actions,
  showEmpty = false,
}: {
  readonly overview: Overview;
  readonly actions: NeedsYouActions;
  readonly showEmpty?: boolean;
}) {
  const navigation = useAppNavigation();
  const { tasks, actions: taskActions } = useMobileTaskStore();
  const today = useTaskToday();
  const rows = todayTasks(tasks, today);
  return (
    <View className="gap-3">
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
      <AssistantInputs overview={overview} actions={actions} showEmpty={showEmpty} />
    </View>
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
