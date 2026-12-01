import { useDndMonitor } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import {
  addAllProposalsLabel,
  formatTaskHome,
  taskAgentState,
  type TaskLifecycleProject,
  type TaskLifecycleThread,
} from "@t3tools/client-runtime/state/projects";
import { projectSourceLabel, type Task } from "@t3tools/contracts";
import { PlusIcon } from "lucide-react";
import { useId, useMemo, useState, type ReactNode, type MouseEvent } from "react";

import { cn } from "../../lib/utils";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  applyTaskOrder,
  overrideAfterWrites,
  planTaskDrop,
  settleTaskOrderOverride,
  type TaskOrderOverride,
} from "./taskDrag.logic";
import { TaskGripIcon, TaskCheckbox, TaskRow, type TaskRowContext } from "./TaskRow";

/** Lists hold one expanded row at a time across the page. */
export function useExpandedTask() {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  return {
    expandedId,
    open: setExpandedId,
    toggle: (id: string) => setExpandedId((current) => (current === id ? null : id)),
  };
}

/** A list whose order is not the user's keeps its rows still while one drags past. */
const noShuffle = () => null;

/**
 * One list of rows inside the Tasks page's drag context (TaskDragProvider).
 * Rows sort live while dragging; a drop shows the new order at once, writes
 * the order keys in the background and rolls back to the server's order if
 * any write fails.
 */
export function TaskList(props: {
  readonly tasks: ReadonlyArray<Task>;
  readonly context: TaskRowContext;
  readonly threads: ReadonlyArray<TaskLifecycleThread>;
  readonly expandedId: string | null;
  readonly onToggle: (id: string) => void;
  /** Reordering writes order keys; off for lists not in the user's own order. */
  readonly reorderable?: boolean;
  readonly label?: string;
  readonly hidePeriod?: boolean;
  readonly selectedIds?: ReadonlySet<string>;
  readonly onSelectClick?: (id: string, event: MouseEvent) => void;
  readonly onHover?: (id: string | null) => void;
  readonly moveRequest?: { id: string; sequence: number } | null;
}) {
  const containerId = useId();
  const reorderable = props.reorderable === true;
  const [override, setOverride] = useState<TaskOrderOverride | null>(null);
  const serverIds = useMemo(() => props.tasks.map((task) => task.id as string), [props.tasks]);
  // A saved drag gives way to the server's order once it catches up.
  const settled = settleTaskOrderOverride(override, serverIds);
  if (settled !== override) setOverride(settled);
  const tasks = applyTaskOrder(props.tasks, settled);
  const ids = useMemo(() => tasks.map((task) => task.id as string), [tasks]);
  const lifecycleProjects = props.context.projects as ReadonlyArray<TaskLifecycleProject>;

  useDndMonitor({
    onDragEnd: ({ active, over }) => {
      if (!reorderable || over === null) return;
      const sameList = (data: unknown) =>
        (data as { sortable?: { containerId?: unknown } } | undefined)?.sortable?.containerId ===
        containerId;
      if (!sameList(active.data.current) || !sameList(over.data.current)) return;
      const plan = planTaskDrop(tasks, String(active.id), String(over.id));
      if (plan === null) return;
      const written: TaskOrderOverride = { ids: plan.orderedIds, status: "saving" };
      setOverride(written);
      void Promise.all(
        plan.assignments.map((assignment) => {
          const task = tasks.find((candidate) => candidate.id === assignment.id);
          return task === undefined
            ? Promise.resolve(true)
            : props.context.actions.patch(task, { orderKey: assignment.orderKey as never });
        }),
      ).then((results) => setOverride((current) => overrideAfterWrites(current, written, results)));
    },
  });

  return (
    <SortableContext
      id={containerId}
      items={ids}
      strategy={reorderable ? verticalListSortingStrategy : noShuffle}
    >
      <ul aria-label={props.label} className="-ms-2.5 flex flex-col gap-0.5">
        {tasks.map((task) => (
          <TaskRow
            key={task.id}
            task={task}
            state={taskAgentState(task, props.threads, lifecycleProjects)}
            expanded={props.expandedId === task.id}
            onToggleExpanded={() => props.onToggle(task.id)}
            selected={props.selectedIds?.has(task.id) ?? false}
            onSelectClick={(event) => props.onSelectClick?.(task.id, event)}
            onHover={(hovered) => props.onHover?.(hovered ? task.id : null)}
            moveRequest={props.moveRequest?.id === task.id ? props.moveRequest.sequence : 0}
            context={props.context}
            draggable={task.status === "todo"}
            reorderable={reorderable}
            hidePeriod={props.hidePeriod === true}
          />
        ))}
      </ul>
    </SortableContext>
  );
}

/** What travels under the pointer while a row drags (TaskDragProvider's overlay). */
export function TaskDragPreview(props: { readonly task: Task }) {
  return (
    <div className="flex min-w-0 cursor-grabbing items-center gap-3 rounded-[10px] bg-(--surface-2) px-2.5 py-[9px] shadow-(--shadow-pop)">
      <div className="flex shrink-0 items-center gap-1">
        <span className="inline-flex size-4.5 items-center justify-center text-(--text-3)">
          <TaskGripIcon />
        </span>
        <TaskCheckbox checked={false} label={props.task.title} onToggle={() => {}} disabled />
      </div>
      <span className="min-w-0 truncate text-[0.9375rem] leading-[1.375rem]">
        {props.task.title}
      </span>
    </div>
  );
}

export function AddTaskRow(props: {
  readonly label?: string;
  readonly onAdd: (title: string) => Promise<unknown>;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="-ms-2.5 mt-0.5 flex items-center gap-3 rounded-[10px] px-2.5 py-[9px] text-(--text-3) focus-within:bg-(--hover)"
      onSubmit={async (event) => {
        event.preventDefault();
        const title = value.trim();
        if (title.length === 0 || busy) return;
        setBusy(true);
        await props.onAdd(title);
        setBusy(false);
        setValue("");
      }}
    >
      <span aria-hidden className="inline-flex w-[17px] shrink-0 justify-center">
        <PlusIcon className="size-[15px]" />
      </span>
      <input
        aria-label={props.label ?? "Add a task"}
        placeholder={props.label ?? "Add a task"}
        className="min-w-0 flex-1 bg-transparent text-[0.9375rem] leading-[1.375rem] text-foreground outline-none placeholder:text-(--text-3)"
        value={value}
        maxLength={120}
        disabled={busy}
        onChange={(event) => setValue(event.target.value)}
      />
    </form>
  );
}

/** Each coordinator proposal retains its source, even when projects share a list. */
export function ProposedTasks(props: {
  readonly tasks: ReadonlyArray<Task>;
  readonly context: TaskRowContext;
  readonly variant?: "list" | "card";
  readonly showWorkstream?: boolean;
}) {
  const { tasks, context } = props;
  if (tasks.length === 0) return null;
  const addAll = () => {
    for (const task of tasks) void context.actions.respond(task, true);
  };
  return (
    <section aria-label="Proposed" className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2 text-[0.78125rem] font-medium text-(--text-3)">
        <h3>Proposed</h3>
        {tasks.length > 1 ? (
          <button
            type="button"
            className="cursor-pointer text-(--text-2) hover:underline"
            onClick={addAll}
          >
            {addAllProposalsLabel(tasks.length)}
          </button>
        ) : null}
      </div>
      <ul className="flex flex-col gap-2.5">
        {tasks.map((task) => (
          <ProposedTaskRow
            key={task.id}
            task={task}
            context={context}
            compact={props.variant === "card"}
            showHome={
              props.variant !== "card" ||
              task.home.kind !== "date" ||
              task.home.date !== context.today ||
              task.home.reminderTime !== undefined
            }
            showWorkstream={props.showWorkstream === true}
          />
        ))}
      </ul>
    </section>
  );
}

function ProposedTaskRow(props: {
  readonly task: Task;
  readonly context: TaskRowContext;
  readonly compact: boolean;
  readonly showHome: boolean;
  readonly showWorkstream: boolean;
}) {
  const { task, context } = props;
  const project = context.projects.find((p) => p.id === task.links?.projectId);
  const source = context.projects.find((candidate) => candidate.id === task.proposal?.projectId);
  const status =
    task.links?.statusId === undefined
      ? undefined
      : project?.assistant?.statuses?.find((s) => s.id === task.links!.statusId);
  const sourceLabel = source ? projectSourceLabel(source, "coordinator") : "Coordinator";
  const homeLabel = props.showHome ? formatTaskHome(task.home, context.today) : null;
  return (
    <li
      data-task-id={task.id}
      className={cn(
        "min-w-0 rounded-(--r-panel) ring-1 ring-border ring-inset transition-colors duration-700 data-[highlighted=true]:bg-(--selected)",
        props.compact
          ? "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5 px-3 py-2.5"
          : "flex flex-col gap-2.5 p-3",
      )}
    >
      {props.compact ? (
        <Tooltip>
          <TooltipTrigger
            render={<span className="col-span-2 line-clamp-2 break-words text-sm leading-5" />}
          >
            {task.title}
          </TooltipTrigger>
          <TooltipPopup>{task.title}</TooltipPopup>
        </Tooltip>
      ) : (
        <span className="break-words text-sm leading-5">{task.title}</span>
      )}
      <div
        className={cn(
          "flex min-w-0 items-center gap-x-1.5 gap-y-1 text-[0.78125rem] leading-[1.0625rem] text-(--text-3)",
          props.compact ? "overflow-hidden whitespace-nowrap" : "flex-wrap",
        )}
      >
        {source ? <ProjectFavicon project={source} className="size-4 shrink-0" /> : null}
        <span className={props.compact ? "truncate" : undefined}>{sourceLabel}</span>
        {homeLabel !== null ? (
          <span className={props.compact ? "truncate" : undefined}>· {homeLabel}</span>
        ) : null}
        {props.showWorkstream && status ? (
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />
            {status.title}
          </span>
        ) : null}
      </div>
      <div className={cn("flex items-center gap-1.5", !props.compact && "flex-wrap")}>
        <Button
          size="compact"
          className="px-3 text-[0.78125rem] sm:text-[0.78125rem]"
          aria-label={`Add ${task.title}`}
          onClick={() => void context.actions.respond(task, true)}
        >
          Add
        </Button>
        <Button
          size="compact"
          variant="ghost"
          className="px-3 text-[0.78125rem] text-(--text-2) sm:text-[0.78125rem]"
          aria-label={`Dismiss ${task.title}`}
          onClick={() => void context.actions.respond(task, false)}
        >
          Dismiss
        </Button>
      </div>
    </li>
  );
}

export function TasksSectionLabel(props: { readonly children: ReactNode }) {
  return (
    <h2 className="pt-5 pb-1 text-[0.78125rem] font-medium text-(--text-3)">{props.children}</h2>
  );
}
