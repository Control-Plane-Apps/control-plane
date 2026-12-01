import type { Task } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";

import { cn } from "../../lib/utils";
import { useTaskToday, useTasks } from "../../state/tasks";
import { TaskCheckbox, useTaskCompletion } from "../tasks/TaskRow";
import { useTaskActions, type TaskActions } from "../tasks/useTaskActions";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { railTodayTasks } from "./assistantRailTasks.logic";

function TodayTask(props: { task: Task; setCompleted: TaskActions["setCompleted"] }) {
  const { task, setCompleted } = props;
  const { completed, completing, toggleCompleted } = useTaskCompletion(task, setCompleted);
  return (
    <li data-task-id={task.id} className="flex min-w-0 items-center gap-3 px-2.5 py-[9px]">
      <TaskCheckbox
        checked={completed}
        completing={completing}
        label={`Complete ${task.title}`}
        onToggle={toggleCompleted}
      />
      <Tooltip>
        <TooltipTrigger
          render={
            <Link
              to="/tasks/$view"
              params={{ view: "today" }}
              search={{ expand: task.id }}
              className={cn(
                "min-w-0 truncate rounded-sm text-[0.9375rem] leading-[1.375rem] outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring",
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

export function AssistantTodayTasks(props: { readonly onOpenTasks: () => void }) {
  const today = useTaskToday();
  const { environmentId, tasks } = useTasks();
  const { setCompleted } = useTaskActions(environmentId);
  const { shown, more, total } = useMemo(() => railTodayTasks(tasks, today), [tasks, today]);

  return (
    <section aria-labelledby="assistant-rail-today" className="mt-3 flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <h3 id="assistant-rail-today" className="font-medium text-foreground">
          Today
        </h3>
        <span className="tabular-nums">
          {total} {total === 1 ? "task" : "tasks"}
        </span>
        <span className="flex-1" />
        <button
          type="button"
          className="cursor-pointer font-medium hover:text-foreground"
          onClick={props.onOpenTasks}
        >
          Open Tasks
        </button>
      </div>
      {shown.length > 0 ? (
        <div className="rounded-xl border border-border bg-card px-1.5 py-1">
          <ul
            aria-label="Today's tasks"
            className="flex flex-col"
            data-testid="assistant-rail-tasks"
          >
            {shown.map((task) => (
              <TodayTask key={task.id} task={task} setCompleted={setCompleted} />
            ))}
          </ul>
          {more > 0 ? (
            <button
              type="button"
              className="w-full cursor-pointer px-2 py-1.5 text-start text-xs text-muted-foreground hover:text-foreground"
              onClick={props.onOpenTasks}
            >
              +{more} more
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
