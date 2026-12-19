import { assistantSummaryTodayTasks } from "@t3tools/client-runtime/state/assistantSummary";
import type { Task } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";

import { cn } from "../../lib/utils";
import { useTaskToday, useTasks } from "../../state/tasks";
import { SummarySection, ViewAllRow } from "../status/ProjectSummary";
import { TaskCheckbox, useTaskCompletion } from "../tasks/TaskRow";
import { useTaskActions, type TaskActions } from "../tasks/useTaskActions";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

// Fork-owned. Today on the Assistant's Summary: open tasks due today or
// earlier, late ones first and in the same plain style, 5 then View all.

/** How many of today's tasks there are, for the Summary's section list. */
export function useAssistantTodayTaskCount(): number {
  const today = useTaskToday();
  const { tasks } = useTasks();
  return useMemo(() => assistantSummaryTodayTasks(tasks, today).total, [tasks, today]);
}

export function AssistantTodayTasks(props: { readonly onOpenTasks: () => void }) {
  const today = useTaskToday();
  const { environmentId, tasks } = useTasks();
  const { setCompleted } = useTaskActions(environmentId);
  const { shown, total, viewAll } = useMemo(
    () => assistantSummaryTodayTasks(tasks, today),
    [tasks, today],
  );
  if (total === 0) return null;
  return (
    <SummarySection title="Today" count={total}>
      <ul aria-label="Today's tasks" className="m-0 list-none p-0">
        {shown.map((task) => (
          <TodayTask key={task.id} task={task} setCompleted={setCompleted} />
        ))}
      </ul>
      {viewAll ? <ViewAllRow onClick={props.onOpenTasks} /> : null}
    </SummarySection>
  );
}

/** The circle completes the task; the title opens it in Tasks. */
function TodayTask(props: {
  readonly task: Task;
  readonly setCompleted: TaskActions["setCompleted"];
}) {
  const { task } = props;
  const { completed, completing, toggleCompleted } = useTaskCompletion(task, props.setCompleted);
  return (
    <li data-task-id={task.id} className="flex min-h-8 min-w-0 items-center gap-2.5">
      <span className="flex w-[17px] shrink-0 justify-center">
        <TaskCheckbox
          checked={completed}
          completing={completing}
          label={`Complete ${task.title}`}
          onToggle={toggleCompleted}
        />
      </span>
      <Tooltip>
        <TooltipTrigger
          render={
            <Link
              to="/tasks/$view"
              params={{ view: "today" }}
              search={{ expand: task.id }}
              className={cn(
                "min-w-0 flex-1 truncate rounded-sm text-(--text) outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring",
                completed && "text-(--text-3) line-through",
                completing && "opacity-50",
              )}
            >
              {task.title}
            </Link>
          }
        />
        <TooltipPopup className="max-w-80">{task.title}</TooltipPopup>
      </Tooltip>
    </li>
  );
}
