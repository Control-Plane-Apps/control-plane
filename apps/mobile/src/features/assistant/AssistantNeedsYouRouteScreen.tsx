import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  assistantSummaryMemoriesLabel,
  assistantSummarySections,
  assistantSummaryTodayTasks,
  assistantSummaryUnreachableLine,
  assistantSummaryYourMove,
  type AssistantSummarySectionId,
} from "@t3tools/client-runtime/state/assistantSummary";
import { summaryAgeShort, summaryWorking } from "@t3tools/client-runtime/state/projectSummary";
import { EnvironmentId, statusKindSince, type Task } from "@t3tools/contracts";
import { useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppGlyph } from "../../components/AppSymbolGlyph";
import { AppText as Text } from "../../components/AppText";
import { ProjectMark } from "../../components/ProjectMark";
import { useMinuteNow } from "../../lib/useMinuteNow";
import { ChatPill, FloatingHeader, HeaderCircleButton } from "../status/statusUi";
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
import { useMobileMemoryInbox } from "./useMobileMemoryInbox";
import { useMobileStatusOverview } from "./useMobileNeedsYou";
import { useNeedsYouActions } from "./useNeedsYouActions";

// Fork-owned. Summary on the Assistant (design Phone-Overview): Make
// decisions, Today, Your move (with Review N memories last), then each
// Project with how much is working. A Your move row opens its own page
// (Open-Phone-Item) and the memories row the memory inbox, both inside this
// sheet with a way back. A section with nothing in it is left out with its
// heading; a machine that can't be reached gets one short line.

export type AssistantNeedsYouRouteParams = {
  readonly environmentId: string;
};

type Page = { readonly kind: "move"; readonly key: string } | { readonly kind: "memories" };

type Overview = ReturnType<typeof useMobileStatusOverview>;
type Move = Overview["moves"][number];

const moveKey = (move: Move) =>
  JSON.stringify([move.board.environmentId, move.board.projectId, move.status.id]);

export function AssistantNeedsYouRouteScreen({
  route,
}: StaticScreenProps<AssistantNeedsYouRouteParams>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const overview = useMobileStatusOverview(environmentId);
  const actions = useNeedsYouActions();
  const memories = useMobileMemoryInbox(environmentId);
  const now = useMinuteNow();
  const undo = useUndoNotice();
  const { tasks, actions: taskActions } = useMobileTaskStore();
  const today = useTaskToday();
  const dueToday = assistantSummaryTodayTasks(tasks, today);
  const [page, setPage] = useState<Page | null>(null);

  // A move resolved elsewhere leaves nothing to show, so Summary shows instead.
  const openMove =
    page?.kind === "move" ? overview.moves.find((move) => moveKey(move) === page.key) : undefined;

  const close = () => navigation.goBack();
  const back = () => setPage(null);

  const home = openMove === undefined && page?.kind !== "memories";
  let body;
  if (openMove !== undefined) {
    body = (
      <MovePage
        move={openMove}
        onDone={(label, undoDone) => {
          setPage(null);
          undo.show(label, undoDone);
        }}
      />
    );
  } else if (page?.kind === "memories") {
    body = <MemoriesPage inbox={memories} />;
  } else {
    body = (
      <SummaryHome
        overview={overview}
        actions={actions}
        dueToday={dueToday}
        memoryCount={memories.proposals.length}
        now={now}
        onCompleteTask={(task) => void taskActions.setCompleted(task, true)}
        onOpenTask={(task) => navigation.navigate("TaskDetail", { taskId: task.id })}
        onViewAllTasks={() => navigation.navigate("PlanTasks", { view: "today" })}
        onOpenMove={(move) => setPage({ kind: "move", key: moveKey(move) })}
        onOpenMemories={() => setPage({ kind: "memories" })}
        onOpenBoard={(board) =>
          navigation.navigate("ProjectStatus", {
            environmentId: String(board.environmentId),
            projectId: String(board.projectId),
            homeId: String(environmentId),
          })
        }
      />
    );
  }

  return (
    // A page sheet on iPhone already sits below the status bar.
    <View
      className="flex-1 bg-screen"
      style={{ paddingTop: Platform.OS === "ios" ? 0 : insets.top }}
    >
      <FloatingHeader
        left={
          home ? (
            <HeaderCircleButton label="Close Summary" glyph="close" onPress={close} />
          ) : (
            <HeaderCircleButton label="Back to Summary" icon="chevron.left" onPress={back} />
          )
        }
        title={home ? "Summary" : ""}
        right={
          home ? undefined : <HeaderCircleButton label="Close" glyph="close" onPress={close} />
        }
      />
      <ScrollView
        contentContainerStyle={{
          paddingHorizontal: 22,
          paddingTop: 12,
          paddingBottom: Math.max(insets.bottom, 24),
          gap: home ? 20 : 22,
        }}
      >
        {body}
      </ScrollView>
      <UndoBanner notice={undo.notice} onDismiss={undo.dismiss} />
    </View>
  );
}

function SummaryHome(props: {
  readonly overview: Overview;
  readonly actions: ReturnType<typeof useNeedsYouActions>;
  readonly dueToday: ReturnType<typeof assistantSummaryTodayTasks>;
  readonly memoryCount: number;
  readonly now: number;
  readonly onCompleteTask: (task: Task) => void;
  readonly onOpenTask: (task: Task) => void;
  readonly onViewAllTasks: () => void;
  readonly onOpenMove: (move: Move) => void;
  readonly onOpenMemories: () => void;
  readonly onOpenBoard: (board: Overview["boards"][number]) => void;
}) {
  const { overview, dueToday, now } = props;
  const yourMove = assistantSummaryYourMove(overview.moves, props.memoryCount);
  const unreachable = assistantSummaryUnreachableLine(overview.unreachableLabels);
  const sections = assistantSummarySections({
    decisions: overview.decisions.length,
    today: dueToday.total,
    yourMove: yourMove.length,
    projects: overview.boards.length,
  });
  const section = (id: AssistantSummarySectionId) => {
    switch (id) {
      case "decisions":
        return <MakeDecisions key={id} items={overview.decisions} actions={props.actions} />;
      case "today":
        return (
          <SummarySection key={id} label="Today" count={dueToday.total}>
            {dueToday.shown.map((task) => (
              <View key={task.id} className="min-h-11 flex-row items-center gap-3">
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: false }}
                  accessibilityLabel={`Complete ${task.title}`}
                  hitSlop={10}
                  onPress={() => props.onCompleteTask(task)}
                  className="w-[22px] items-center"
                >
                  <View className="size-[21px] rounded-full border-[1.4px] border-input-border" />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={task.title}
                  onPress={() => props.onOpenTask(task)}
                  className="min-h-11 min-w-0 flex-1 justify-center"
                  style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
                >
                  <RowTitle>{task.title}</RowTitle>
                </Pressable>
              </View>
            ))}
            {dueToday.viewAll ? <ViewAllRow onPress={props.onViewAllTasks} /> : null}
          </SummarySection>
        );
      case "your-move":
        return (
          <SummarySection key={id} label="Your move" count={yourMove.length}>
            {yourMove.map((row) =>
              row.kind === "move" ? (
                <SummaryRow
                  key={moveKey(row.move)}
                  label={row.move.status.title}
                  onPress={() => props.onOpenMove(row.move)}
                >
                  <View className="w-[22px] items-center">
                    <ProjectMark
                      projectId={row.move.board.projectId}
                      projectTitle={row.move.board.projectTitle}
                      mark={row.move.board.mark}
                      size={22}
                    />
                  </View>
                  <RowTitle>{row.move.status.title}</RowTitle>
                  <RowTrailing>
                    {summaryAgeShort(statusKindSince(row.move.status), now)}
                  </RowTrailing>
                </SummaryRow>
              ) : (
                <SummaryRow
                  key="memories"
                  label={assistantSummaryMemoriesLabel(row.count)}
                  onPress={props.onOpenMemories}
                >
                  <View className="w-[22px] items-center">
                    <AppGlyph name="memory" size={22} colorClassName="accent-foreground-muted" />
                  </View>
                  <RowTitle>{assistantSummaryMemoriesLabel(row.count)}</RowTitle>
                </SummaryRow>
              ),
            )}
          </SummarySection>
        );
      case "projects":
        return (
          <SummarySection key={id} label="Projects">
            {overview.boards.map((board) => {
              const working = summaryWorking(board.statuses).length;
              return (
                <SummaryRow
                  key={`${board.environmentId}:${board.projectId}`}
                  label={
                    working > 0 ? `${board.projectTitle}, ${working} working` : board.projectTitle
                  }
                  onPress={() => props.onOpenBoard(board)}
                >
                  <View className="w-[22px] items-center">
                    <ProjectMark
                      projectId={board.projectId}
                      projectTitle={board.projectTitle}
                      mark={board.mark}
                      size={22}
                    />
                  </View>
                  <RowTitle>{board.projectTitle}</RowTitle>
                  <RowTrailing>{working > 0 ? `${working} working` : ""}</RowTrailing>
                </SummaryRow>
              );
            })}
          </SummarySection>
        );
    }
  };
  return (
    <>
      {unreachable ? (
        <Text className="text-[15px] leading-[21px] text-foreground-muted">{unreachable}</Text>
      ) : null}
      {sections.map(section)}
      {overview.remoteBoardsNotice ? (
        <Text className="text-[15px] text-foreground-muted">{overview.remoteBoardsNotice}</Text>
      ) : null}
    </>
  );
}

/** One Your move item (design Open-Phone-Item) with its actions. */
function MovePage(props: {
  readonly move: Move;
  readonly onDone: Parameters<typeof YourMoveActions>[0]["onDone"];
}) {
  const { board, status, via } = props.move;
  return (
    <>
      <View>
        <Text className="text-[22px] leading-[28px] font-t3-semibold text-foreground">
          {status.title}
        </Text>
        <Text className="mt-2 text-[17px] leading-[25px] text-foreground">
          {status.action ?? status.summary}
        </Text>
      </View>
      <View className="flex-row flex-wrap items-center gap-1.5">
        <YourMoveActions
          onDone={props.onDone}
          {...board}
          via={via}
          statusActions={props.move.statusActions}
          status={status}
        />
        {props.move.canAsk ? (
          <OverviewQuestionAction
            {...board}
            homeId={props.move.homeId}
            status={status}
            direct={via === board.environmentId && !board.stale}
            renderTrigger={(ask) => <ChatPill tone="soft" label="Ask about this" onPress={ask} />}
          />
        ) : null}
      </View>
    </>
  );
}

/** The memory inbox: each proposal with Keep and Drop. */
function MemoriesPage(props: { readonly inbox: ReturnType<typeof useMobileMemoryInbox> }) {
  const { proposals, busyId, error } = props.inbox;
  return (
    <>
      <Text className="text-[22px] leading-[28px] font-t3-semibold text-foreground">Memories</Text>
      {error ? <Text className="text-[15px] text-foreground-muted">{error}</Text> : null}
      {proposals.length === 0 ? (
        <Text className="text-[17px] leading-[25px] text-foreground-muted">Nothing waiting.</Text>
      ) : (
        proposals.map((proposal) => (
          <View key={proposal.id} className="gap-2">
            <Text className="text-[17px] leading-[24px] font-t3-medium text-foreground">
              {proposal.title}
            </Text>
            <Text
              className="text-[15px] leading-[21px] text-foreground-secondary"
              numberOfLines={6}
            >
              {proposal.body}
            </Text>
            <View className="flex-row items-center gap-1.5">
              <ChatPill
                tone="soft"
                label={busyId === proposal.id ? "Saving" : "Keep"}
                accessibilityLabel={`Keep ${proposal.title}`}
                disabled={busyId !== null || proposal.duplicateOf !== undefined}
                onPress={() => void props.inbox.keep(proposal.id)}
              />
              <ChatPill
                tone="ghost"
                label="Drop"
                accessibilityLabel={`Drop ${proposal.title}`}
                disabled={busyId !== null}
                onPress={() => void props.inbox.drop(proposal.id)}
              />
            </View>
          </View>
        ))
      )}
    </>
  );
}
