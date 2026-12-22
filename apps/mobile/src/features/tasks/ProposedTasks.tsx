import { projectSourceLabel } from "@cp/contracts";
import type { EnvironmentProject } from "@cp/client-runtime/state/shell";
import { addAllProposalsLabel, formatTaskHome } from "@cp/client-runtime/state/projects";
import type { Task } from "@cp/contracts";
import { Pressable, View } from "react-native";

import { ProjectMark } from "../../components/ProjectMark";
import { ControlPill } from "../../components/ControlPill";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { RowSeparator, TaskCard } from "./taskUi";
import { usePendingProposalAnswers, type TaskActions } from "./useMobileTasks";

export function ProposedTasks(props: {
  readonly tasks: ReadonlyArray<Task>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly today: string;
  readonly showHome?: boolean;
  readonly actions: TaskActions;
  /** Rows lit up briefly when opened from a chat's proposal block. */
  readonly highlightIds?: ReadonlySet<string>;
  /** Already inside a card (an Upcoming day): rows only, no card of their own. */
  readonly inline?: boolean;
}) {
  const { tasks, projects, today, actions } = props;
  const pending = usePendingProposalAnswers();
  if (tasks.length === 0) return null;
  const addAllLabel = addAllProposalsLabel(tasks.length);
  const allPending = tasks.every((task) => pending.has(task.id));
  const rows = tasks.map((task, index) => (
    <View key={task.id}>
      {index > 0 ? <RowSeparator /> : null}
      <ProposedTaskRow
        task={task}
        project={projects.find((project) => project.id === task.proposal?.projectId)}
        home={props.showHome ? formatTaskHome(task.home, today) : null}
        actions={actions}
        pending={pending.get(task.id)}
        highlighted={props.highlightIds?.has(task.id) === true}
      />
    </View>
  ));
  return (
    <View>
      <View className="flex-row items-center gap-1.5 px-5 pb-2 pt-[22px]">
        <Text className="text-[13px] font-t3-medium text-foreground-muted" numberOfLines={1}>
          Proposed
        </Text>
        {tasks.length > 1 ? (
          <Text className="text-[13px] tabular-nums text-foreground-tertiary">{tasks.length}</Text>
        ) : null}
        {tasks.length > 1 && actions.macReachable ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={addAllLabel}
            accessibilityState={{ disabled: allPending, busy: allPending }}
            disabled={allPending}
            onPress={() => {
              for (const task of tasks) void actions.respond(task, true);
            }}
            className="ml-auto min-h-11 justify-center pl-3"
          >
            <Text
              className={cn(
                "text-[14px] font-t3-bold",
                allPending ? "text-foreground-muted" : "text-foreground",
              )}
            >
              {addAllLabel}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {props.inline === true ? rows : <TaskCard>{rows}</TaskCard>}
    </View>
  );
}

function ProposedTaskRow(props: {
  readonly task: Task;
  readonly project: EnvironmentProject | undefined;
  readonly home: string | null;
  readonly actions: TaskActions;
  readonly pending: "add" | "dismiss" | undefined;
  readonly highlighted: boolean;
}) {
  const { task, actions, project } = props;
  return (
    <View className={cn("gap-2.5 px-4 py-3.5", props.highlighted && "bg-subtle-strong")}>
      <Text className="text-[15.5px] leading-[22px] text-foreground">{task.title}</Text>
      <View className="flex-row items-center gap-1.5">
        {project ? (
          <ProjectMark
            projectId={project.id}
            projectTitle={project.title}
            assistant={project.assistant}
            mark={project.mark}
            size={15}
          />
        ) : null}
        <Text className="shrink text-[13px] text-foreground-tertiary">
          {project ? projectSourceLabel(project, "coordinator") : "Coordinator"}
          {props.home ? ` · ${props.home}` : ""}
        </Text>
      </View>
      {/* An answer under way keeps its buttons while the Mac reconnects. */}
      {actions.macReachable || props.pending !== undefined ? (
        <ProposalButtons task={task} actions={actions} pending={props.pending} />
      ) : (
        // Proposals live on the Mac: say so instead of failing on tap.
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${task.title} needs your Mac`}
          onPress={() => void actions.respond(task, true)}
          className="h-11 justify-center px-2"
        >
          <Text className="text-[14px] text-foreground-muted">Needs your Mac</Text>
        </Pressable>
      )}
    </View>
  );
}

function ProposalButtons(props: {
  readonly task: Task;
  readonly actions: TaskActions;
  readonly pending: "add" | "dismiss" | undefined;
}) {
  const { task, actions, pending } = props;
  const busy = pending !== undefined;
  return (
    <View className="flex-row items-center gap-1.5">
      <ControlPill
        variant="primary"
        label={pending === "add" ? "Adding" : "Add"}
        accessibilityLabel={`${pending === "add" ? "Adding" : "Add"} ${task.title}`}
        disabled={busy}
        busy={pending === "add"}
        onPress={() => void actions.respond(task, true)}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${pending === "dismiss" ? "Dismissing" : "Dismiss"} ${task.title}`}
        accessibilityState={{ disabled: busy, busy: pending === "dismiss" }}
        disabled={busy}
        onPress={() => void actions.respond(task, false)}
        hitSlop={3}
        className="min-h-[38px] justify-center rounded-full px-4"
      >
        <Text
          className={cn(
            "text-[14.5px] font-t3-medium",
            busy ? "text-foreground-muted" : "text-foreground-secondary",
          )}
        >
          {pending === "dismiss" ? "Dismissing" : "Dismiss"}
        </Text>
      </Pressable>
    </View>
  );
}
