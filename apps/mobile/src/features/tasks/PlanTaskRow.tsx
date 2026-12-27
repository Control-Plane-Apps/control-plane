import type { EnvironmentProject } from "@cp/client-runtime/state/shell";
import type { TaskAgentState } from "@cp/client-runtime/state/projects";
import type { ProjectStatus, Task, ThreadId } from "@cp/contracts";
import { memo, useRef } from "react";
import { Pressable, View } from "react-native";
import ReanimatedSwipeable, {
  SwipeDirection,
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { ProjectMark } from "../../components/ProjectMark";
import { cn } from "../../lib/cn";
import { taskRowDetail, type TaskRowDetail } from "./taskRowMeta";
import { symbol, TaskCheckbox, useTaskPalette } from "./taskUi";
import type { TaskActions } from "./useMobileTasks";

// Fork-owned. One personal task. Swipe right to select, swipe left to Move
// or Schedule; tap the title to open it as a sheet (TaskDetailSheet).

export interface PlanTaskRowContext {
  readonly today: string;
  readonly actions: TaskActions;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly onComplete: (task: Task) => void;
  readonly onMove: (task: Task, mode?: "schedule") => void;
  readonly onEnterSelect: (task: Task) => void;
  readonly onHandToAssistant: (task: Task) => void;
  readonly onOpenStatus: (project: EnvironmentProject, status: ProjectStatus) => void;
  readonly onAnswerStatus: (project: EnvironmentProject, status: ProjectStatus) => void;
  readonly onReplyStatus: (project: EnvironmentProject, status: ProjectStatus) => void;
  readonly onOpenThread: (project: EnvironmentProject, threadId: ThreadId) => void;
}

const SWIPE_ACTION_WIDTH = 88;

export const PlanTaskRow = memo(function PlanTaskRow(props: {
  readonly task: Task;
  readonly state: TaskAgentState;
  readonly context: PlanTaskRowContext;
  /** Opens the task as a sheet. */
  readonly onOpen: (taskId: string) => void;
  readonly selecting: boolean;
  readonly selected: boolean;
  readonly onToggleSelected: (taskId: string) => void;
  /** The list already names a period or backlog home. */
  readonly hideHome?: boolean;
  /** Upcoming hides a row's day, which its section already names. */
  readonly hideDay?: boolean;
  /** A list of repeating tasks spells out the cadence. */
  readonly repeatsAsText?: boolean;
  /** Lit up briefly when opened from a chat's proposal block. */
  readonly highlighted?: boolean;
}) {
  const { task, state, context, selecting, selected } = props;
  const palette = useTaskPalette();
  const swipeRef = useRef<SwipeableMethods | null>(null);
  const project = context.projects.find((p) => p.id === task.links?.projectId) ?? null;
  // Lucive mobile's check-off (taskCheckOff.ts): the tap writes at once; the
  // list keeps the checked, struck-through row for CHECK_OFF_LINGER_MS.
  const completed = task.status === "completed";
  const detail = taskRowDetail(task, context.today, {
    hideHome: props.hideHome,
    hideDay: props.hideDay,
    repeatsAsText: props.repeatsAsText,
    hasProject: project !== null,
  });
  const agentActive = state.kind === "agent-working" || state.kind === "handed-off";

  // Parts-Spec row: 24pt circle centered on the first 17/24 line, 12pt to the
  // title, one detail at the right, no divider.
  const body = (
    <View
      className={cn(
        "flex-row items-start gap-0.5 pl-[10px] pr-5",
        selected || props.highlighted === true ? "bg-subtle-strong" : "bg-screen",
      )}
    >
      <View className="pt-px">
        {selecting ? (
          <TaskCheckbox
            checked={selected}
            selecting
            label={selected ? `Deselect ${task.title}` : `Select ${task.title}`}
            onPress={() => props.onToggleSelected(task.id)}
          />
        ) : (
          <TaskCheckbox
            checked={completed}
            label={completed ? `Reopen ${task.title}` : `Complete ${task.title}`}
            onPress={() =>
              task.status === "completed"
                ? void context.actions.setCompleted(task, false)
                : context.onComplete(task)
            }
          />
        )}
      </View>
      <View className="min-w-0 flex-1 py-[11px]">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={task.title}
          accessibilityHint={selecting ? "Selects the task" : "Opens the task"}
          onPress={() => (selecting ? props.onToggleSelected(task.id) : props.onOpen(task.id))}
          hitSlop={{ top: 11, bottom: 11 }}
          className="flex-row items-start gap-3"
        >
          <View className="min-w-0 flex-1 flex-row items-center gap-2">
            <Text
              className={cn(
                "shrink text-[17px] leading-[24px] text-foreground",
                completed && "font-t3 text-foreground-muted line-through",
              )}
            >
              {task.title}
            </Text>
            {agentActive ? (
              <View
                accessibilityRole="image"
                accessibilityLabel={
                  state.kind === "agent-working"
                    ? "An agent is working on this"
                    : "Handed to an agent"
                }
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 3.5,
                  backgroundColor: palette.working,
                  opacity: state.kind === "agent-working" ? 1 : 0.5,
                }}
              />
            ) : null}
          </View>
          <RowDetail detail={detail} project={project} />
        </Pressable>
        {!selecting && (state.kind === "workstream-done" || state.kind === "needs-you") ? (
          <LifecycleLine task={task} state={state} project={project} context={context} />
        ) : null}
      </View>
    </View>
  );

  if (selecting) return body;

  return (
    <ReanimatedSwipeable
      ref={swipeRef}
      friction={1.6}
      leftThreshold={SWIPE_ACTION_WIDTH * 0.6}
      rightThreshold={SWIPE_ACTION_WIDTH * 0.6}
      overshootLeft={false}
      overshootRight={false}
      onSwipeableOpen={(direction) => {
        // Opening the left (Select) side enters select mode with this row.
        if (direction === SwipeDirection.RIGHT) {
          swipeRef.current?.close();
          context.onEnterSelect(task);
        }
      }}
      renderLeftActions={() => (
        <SwipeCell
          label="Select"
          icon="checkmark.circle.fill"
          background={palette.swipeSelect}
          foreground={palette.accent}
          labelClassName="text-foreground"
          onPress={() => {
            swipeRef.current?.close();
            context.onEnterSelect(task);
          }}
        />
      )}
      renderRightActions={() => (
        <View className="flex-row">
          <SwipeCell
            label="Move"
            icon="arrow.left.arrow.right"
            background={palette.swipeMove}
            foreground={palette.accentForeground}
            onPress={() => {
              swipeRef.current?.close();
              context.onMove(task);
            }}
          />
          <SwipeCell
            label="Schedule"
            icon="calendar"
            background={palette.swipeSchedule}
            foreground={palette.accentForeground}
            onPress={() => {
              swipeRef.current?.close();
              context.onMove(task, "schedule");
            }}
          />
        </View>
      )}
    >
      {body}
    </ReanimatedSwipeable>
  );
});

/** The row's one detail: 15pt grey text, or an 18pt repeat or Project mark. */
function RowDetail(props: {
  readonly detail: TaskRowDetail;
  readonly project: EnvironmentProject | null;
}) {
  const { detail, project } = props;
  if (detail === null) return null;
  if (detail.kind === "text") {
    return (
      <Text className="text-[15px] leading-[24px] text-foreground-muted" numberOfLines={1}>
        {detail.text}
      </Text>
    );
  }
  return (
    <View className="h-6 justify-center">
      {detail.kind === "repeat" ? (
        <SymbolView
          name={symbol("repeat", "check")}
          size={17}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
          accessibilityLabel="Repeats"
        />
      ) : project !== null ? (
        <ProjectMark
          projectId={project.id}
          projectTitle={project.title}
          assistant={project.assistant}
          mark={project.mark}
          size={18}
        />
      ) : null}
    </View>
  );
}

function SwipeCell(props: {
  readonly label: string;
  readonly icon: Parameters<typeof symbol>[0];
  readonly background: string;
  readonly foreground: string;
  readonly labelClassName?: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      style={{
        width: SWIPE_ACTION_WIDTH,
        backgroundColor: props.background,
        alignItems: "center",
        justifyContent: "center",
        gap: 4,
      }}
    >
      <SymbolView
        name={symbol(props.icon)}
        size={20}
        tintColor={props.foreground}
        type="monochrome"
      />
      <Text
        className={cn("text-[13px] font-t3-bold", props.labelClassName)}
        style={props.labelClassName ? undefined : { color: props.foreground }}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

export function LifecycleLine(props: {
  readonly task: Task;
  readonly state: Extract<TaskAgentState, { kind: "needs-you" | "workstream-done" }>;
  readonly project: EnvironmentProject | null;
  readonly context: PlanTaskRowContext;
}) {
  const { task, state, project, context } = props;
  const palette = useTaskPalette();
  if (state.kind === "needs-you") {
    return (
      <View className="min-h-9 flex-row items-center gap-2">
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: palette.needsYou }} />
        <Text className="text-[14px] font-t3-medium" style={{ color: palette.warningText }}>
          Needs you
        </Text>
        <Text className="min-w-0 flex-1 text-[14px] text-foreground-muted" numberOfLines={1}>
          {state.status.decision?.question ?? state.status.summary}
        </Text>
        {project !== null ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Answer ${state.status.title}`}
            onPress={() => context.onOpenStatus(project, state.status)}
            className="min-h-9 justify-center px-1"
          >
            <Text className="text-[14px] font-t3-bold" style={{ color: palette.warningText }}>
              Answer
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  }
  return (
    <View className="min-h-9 flex-row flex-wrap items-center gap-x-3">
      <Text className="text-[15px]" style={{ color: palette.doneText }} numberOfLines={1}>
        {state.status.title} is done
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Complete ${task.title}`}
        onPress={() => context.onComplete(task)}
        className="min-h-9 justify-center"
      >
        <Text className="text-[15px] font-t3-bold" style={{ color: palette.doneText }}>
          Complete
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Not yet, keep ${task.title} open`}
        onPress={() =>
          void context.actions.patch(task, {
            completionPromptDismissedAt: new Date().toISOString(),
          })
        }
        className="min-h-9 justify-center"
      >
        <Text className="text-[15px] text-foreground-muted">Not yet</Text>
      </Pressable>
    </View>
  );
}
