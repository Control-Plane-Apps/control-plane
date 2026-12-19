import {
  statusKindSince,
  supportsAssistantStatusActions,
  type TaskId,
  type EnvironmentId,
  type ProjectId,
  type ProjectStatus,
  type ThreadId,
} from "@t3tools/contracts";
import {
  squashAtomCommandFailure,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { statusActionFailureMessage } from "@t3tools/client-runtime/state/statusActionSupport";
import { useRef, useState } from "react";

import { useEnvironment } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useTasks, useTaskToday, useTaskEnvironmentStatus } from "~/state/tasks";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAssistantHomeEnvironment } from "../assistant/useAssistant";
import { useTaskActions } from "../tasks/useTaskActions";
import { toastManager } from "../ui/toast";
import { Button } from "../ui/button";
import { cn } from "~/lib/utils";

const disabledActionStyle =
  "disabled:border-dashed disabled:border-border disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100";

export function YourMoveActions(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  coordinatorThreadId: ThreadId;
  status: ProjectStatus;
  stale?: boolean;
  machineLabel?: string;
  peerSupportsActions?: boolean | undefined;
  onChanged?: () => void;
  /** "page": a Summary item page, Done first and filled, the link as a pill. */
  variant?: "page";
}) {
  const { environmentId, projectId, coordinatorThreadId, status } = props;
  const page = props.variant === "page";
  const direct = useEnvironment(environmentId);
  const home = useAssistantHomeEnvironment();
  const directlyConnected = direct?.connection.phase === "connected";
  const route = directlyConnected ? direct : home;
  const target = directlyConnected ? environmentId : home?.environmentId;
  const ownerLabel =
    props.machineLabel ?? direct?.serverConfig?.environment.label ?? direct?.label ?? environmentId;
  const routeLabel = directlyConnected
    ? ownerLabel
    : (home?.serverConfig?.environment.label ?? home?.label ?? ownerLabel);
  const descriptor = route?.serverConfig?.environment;
  const unavailable =
    route?.connection.phase !== "connected"
      ? `${routeLabel} isn't reachable`
      : props.stale
        ? `${ownerLabel} isn't reachable`
        : descriptor && !supportsAssistantStatusActions(descriptor)
          ? `Update Control Plane on ${routeLabel} to use this`
          : !directlyConnected && props.peerSupportsActions === false
            ? `Update Control Plane on ${ownerLabel} to use this`
            : null;
  const { tasks, environmentId: tasksEnvironmentId } = useTasks();
  const today = useTaskToday();
  const taskConnection = useTaskEnvironmentStatus();
  const taskStore = useEnvironment(tasksEnvironmentId);
  const taskStoreLabel =
    taskStore?.serverConfig?.environment.label ??
    taskStore?.label ??
    tasksEnvironmentId ??
    "your Tasks machine";
  const taskActions = useTaskActions(tasksEnvironmentId);
  const execute = useAtomCommand(serverEnvironment.assistantStatusAction, {
    reportFailure: false,
    reportDefect: false,
  });
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const disabled = busy || unavailable !== null || target == null;
  const run = async (addTask: boolean) => {
    if (disabled || lock.current || target == null) return;
    lock.current = true;
    setBusy(true);
    const send = async (
      action: "done" | "undo-done" | "prepare-task" | "task-added",
      taskId?: TaskId,
    ) => {
      const result = await execute({
        environmentId: target,
        input: {
          environmentId,
          projectId,
          coordinatorThreadId,
          statusId: status.id,
          version: statusKindSince(status),
          action,
          ...(taskId ? { taskId } : {}),
        },
      });
      if (
        action !== "task-added" &&
        result._tag !== "Success" &&
        !isAtomCommandInterrupted(result)
      ) {
        toastManager.add({
          type: "error",
          title: statusActionFailureMessage(
            squashAtomCommandFailure(result),
            ownerLabel,
            routeLabel,
          ),
        });
      }
      return result;
    };
    try {
      if (addTask) {
        const reservation = await send("prepare-task");
        if (reservation._tag !== "Success" || reservation.value.alreadyAdded === true) return;
        if (!reservation.value.taskId) {
          toastManager.add({
            type: "error",
            title: "Could not reserve a task",
            description: "Try Add to Tasks again.",
          });
          return;
        }
        const taskId = reservation.value.taskId;
        if (!tasks.some((task) => task.id === taskId)) {
          const notes = [status.detail, status.url].filter(Boolean).join("\n\n");
          const created = await taskActions
            .create({
              taskId,
              title: status.action ?? status.summary,
              ...(notes ? { notes } : {}),
              home: { kind: "date", date: today },
              ...(tasksEnvironmentId === environmentId
                ? { links: { projectId, threadId: coordinatorThreadId, statusId: status.id } }
                : {}),
            })
            .catch(() => null);
          if (!created) {
            toastManager.add({
              type: "error",
              title: `Could not confirm the task on ${taskStoreLabel}.`,
              description: "Retry Add to Tasks to finish saving it.",
            });
            return;
          }
        }
        const confirm = async () => {
          const result = await send("task-added", taskId);
          if (result._tag === "Success") {
            props.onChanged?.();
            return;
          }
          if (isAtomCommandInterrupted(result)) return;
          const id = toastManager.add({
            type: "error",
            title: "Task added to Today. Board update still pending.",
            description: statusActionFailureMessage(
              squashAtomCommandFailure(result),
              ownerLabel,
              routeLabel,
            ),
            actionProps: {
              children: "Retry",
              onClick: () => {
                toastManager.close(id);
                void confirm();
              },
            },
          });
        };
        await confirm();
      } else {
        const result = await send("done");
        if (result._tag === "Success") {
          const id = toastManager.add({
            type: "success",
            title: `Completed ${status.title}`,
            actionProps: {
              children: "Undo",
              onClick: async () => {
                const restored = await send("undo-done");
                if (restored._tag === "Success") toastManager.close(id);
                props.onChanged?.();
              },
            },
          });
        }
      }
    } finally {
      lock.current = false;
      setBusy(false);
      props.onChanged?.();
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {unavailable || !taskConnection.connected ? (
        <p className="basis-full text-xs text-muted-foreground">
          {unavailable ?? `${taskStoreLabel} isn't reachable for Tasks.`}
        </p>
      ) : null}
      <Button
        size="xs"
        variant="ghost"
        className={cn(
          disabledActionStyle,
          "h-8 rounded-pill px-3.5 text-[13px]",
          page
            ? "bg-(--primary) text-(--on-primary) hover:bg-(--primary) hover:opacity-90"
            : "bg-(--surface-3)",
        )}
        disabled={disabled}
        onClick={() => void run(false)}
      >
        Done
      </Button>
      {status.url && /^https?:\/\//i.test(status.url) ? (
        <a
          className={
            page
              ? "flex h-8 items-center rounded-pill bg-(--surface-3) px-3.5 text-[13px] font-medium text-(--text) hover:bg-(--hover)"
              : "rounded-sm px-1.5 text-xs text-foreground underline underline-offset-2"
          }
          href={status.url}
          target="_blank"
          rel="noopener noreferrer"
        >
          Open link
        </a>
      ) : null}
      <Button
        size="xs"
        variant="ghost"
        className={cn(disabledActionStyle, "h-8 rounded-pill px-2.5 text-[13px] text-(--text-2)")}
        disabled={disabled || !taskActions.available || !taskConnection.connected}
        onClick={() => void run(true)}
      >
        Add to Tasks
      </Button>
      {busy ? (
        <span role="status" className="text-xs text-muted-foreground">
          Saving…
        </span>
      ) : null}
    </div>
  );
}
