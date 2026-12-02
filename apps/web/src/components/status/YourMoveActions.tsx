import {
  statusKindSince,
  type EnvironmentId,
  type ProjectId,
  type ProjectStatus,
  type ThreadId,
} from "@t3tools/contracts";
import { useRef, useState } from "react";

import { useEnvironment } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useTasks, useTaskToday, useTaskEnvironmentStatus } from "~/state/tasks";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAssistantHomeEnvironment } from "../assistant/useAssistant";
import { useTaskActions } from "../tasks/useTaskActions";
import { toastManager } from "../ui/toast";
import { Button } from "../ui/button";

export function YourMoveActions(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  coordinatorThreadId: ThreadId;
  status: ProjectStatus;
  stale?: boolean;
  onChanged?: () => void;
}) {
  const { environmentId, projectId, coordinatorThreadId, status } = props;
  const direct = useEnvironment(environmentId);
  const home = useAssistantHomeEnvironment();
  const target =
    direct?.connection.phase === "connected"
      ? environmentId
      : home?.connection.phase === "connected"
        ? home.environmentId
        : null;
  const { tasks, environmentId: tasksEnvironmentId } = useTasks();
  const today = useTaskToday();
  const taskConnection = useTaskEnvironmentStatus();
  const taskActions = useTaskActions(tasksEnvironmentId);
  const execute = useAtomCommand(serverEnvironment.assistantStatusAction, "Status action failed");
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const disabled = busy || props.stale || target === null;
  const run = async (addTask: boolean) => {
    if (disabled || lock.current || target === null) return;
    lock.current = true;
    setBusy(true);
    const send = (action: "done" | "undo-done" | "prepare-task" | "task-added") =>
      execute({
        environmentId: target,
        input: {
          environmentId,
          projectId,
          coordinatorThreadId,
          statusId: status.id,
          version: statusKindSince(status),
          action,
        },
      });
    try {
      if (addTask) {
        const reservation = await send("prepare-task");
        if (reservation._tag !== "Success") return;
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
          const created = await taskActions.create({
            taskId,
            title: status.action ?? status.summary,
            ...(notes ? { notes } : {}),
            home: { kind: "date", date: today },
            ...(tasksEnvironmentId === environmentId
              ? { links: { projectId, threadId: coordinatorThreadId, statusId: status.id } }
              : {}),
          });
          if (!created) return;
        }
        const confirm = async () => {
          const result = await send("task-added");
          if (result._tag === "Success") {
            props.onChanged?.();
          } else {
            const id = toastManager.add({
              type: "error",
              title: "Task added to Today. Board update still pending.",
              actionProps: {
                children: "Retry",
                onClick: () => {
                  toastManager.close(id);
                  void confirm();
                },
              },
            });
          }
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
      <Button size="xs" variant="outline" disabled={disabled} onClick={() => void run(false)}>
        Done
      </Button>
      {status.url && /^https?:\/\//i.test(status.url) ? (
        <a
          className="rounded-sm px-1.5 text-xs text-foreground underline underline-offset-2"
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
        disabled={disabled || !taskActions.available || !taskConnection.connected}
        onClick={() => void run(true)}
      >
        Add to Tasks
      </Button>
    </div>
  );
}
