import { projectSourceLabel } from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { addAllProposalsLabel, formatTaskHome } from "@t3tools/client-runtime/state/projects";
import type { Task } from "@t3tools/contracts";
import { Pressable, View } from "react-native";

import { ProjectMark } from "../../components/ProjectMark";
import { ControlPill } from "../../components/ControlPill";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { RowSeparator, TaskCard } from "./taskUi";
import type { TaskActions } from "./useMobileTasks";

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
  if (tasks.length === 0) return null;
  const addAllLabel = addAllProposalsLabel(tasks.length);
  const rows = tasks.map((task, index) => (
    <View key={task.id}>
      {index > 0 ? <RowSeparator /> : null}
      <ProposedTaskRow
        task={task}
        project={projects.find((project) => project.id === task.proposal?.projectId)}
        home={props.showHome ? formatTaskHome(task.home, today) : null}
        actions={actions}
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
            onPress={() => {
              for (const task of tasks) void actions.respond(task, true);
            }}
            className="ml-auto min-h-11 justify-center pl-3"
          >
            <Text className="text-[14px] font-t3-bold text-foreground">{addAllLabel}</Text>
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
      {actions.macReachable ? (
        <ProposalButtons task={task} actions={actions} />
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

function ProposalButtons(props: { readonly task: Task; readonly actions: TaskActions }) {
  const { task, actions } = props;
  return (
    <View className="flex-row items-center gap-1.5">
      <ControlPill
        variant="primary"
        label="Add"
        accessibilityLabel={`Add ${task.title}`}
        onPress={() => void actions.respond(task, true)}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Dismiss ${task.title}`}
        onPress={() => void actions.respond(task, false)}
        hitSlop={3}
        className="min-h-[38px] justify-center rounded-full px-4"
      >
        <Text className="text-[14.5px] font-t3-medium text-foreground-secondary">Dismiss</Text>
      </Pressable>
    </View>
  );
}
