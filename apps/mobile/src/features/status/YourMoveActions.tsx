import {
  statusKindSince,
  supportsAssistantStatusActions,
  type EnvironmentId,
  type ProjectId,
  type ProjectStatus,
  type TaskId,
  type ThreadId,
} from "@t3tools/contracts";
import { useRef, useState } from "react";
import { Alert, Linking, View } from "react-native";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { statusActionFailureMessage } from "@t3tools/client-runtime/state/statusActionSupport";
import { useEnvironmentPresentation } from "../../state/presentation";
import { AppText } from "../../components/AppText";
import { ControlPill } from "../../components/ControlPill";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMobileTaskStore, useTaskToday } from "../tasks/useMobileTasks";

export function YourMoveActions(props: {
  readonly environmentId: EnvironmentId;
  readonly via?: EnvironmentId;
  readonly projectId: ProjectId;
  readonly coordinatorThreadId?: ThreadId | undefined;
  readonly status: ProjectStatus;
  readonly stale?: boolean;
  readonly statusActions?: boolean | undefined;
  readonly machineLabel?: string;
  readonly onDone: (label: string, undo: () => void) => void;
}) {
  const command = useAtomCommand(serverEnvironment.assistantStatusAction, {
    reportFailure: false,
    reportDefect: false,
  });
  const store = useMobileTaskStore();
  const taskMachine = useEnvironmentPresentation(store.environmentId).presentation;
  const today = useTaskToday();
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const status = props.status;
  const { presentation } = useEnvironmentPresentation(props.via ?? props.environmentId);
  const host = presentation?.serverConfig?.environment;
  const hostLabel = host?.label ?? presentation?.entry.target.label ?? "the paired machine";
  const machine = props.machineLabel ?? hostLabel;
  const reason =
    presentation?.connection.phase !== "connected"
      ? `${hostLabel} isn't reachable.`
      : props.stale
        ? `${machine} isn't reachable.`
        : host && !supportsAssistantStatusActions(host)
          ? `Update Control Plane on ${host.label} to use this.`
          : props.statusActions === false
            ? `Update Control Plane on ${machine} to use this.`
            : null;
  const disabled = busy || reason !== null || !props.coordinatorThreadId;
  async function run(addTask: boolean) {
    if (disabled || inFlight.current || !props.coordinatorThreadId) return;
    const coordinatorThreadId = props.coordinatorThreadId;
    inFlight.current = true;
    setBusy(true);
    const send = async (
      action: "done" | "prepare-task" | "task-added" | "undo-done",
      taskId?: TaskId,
    ) => {
      const result = await command({
        environmentId: props.via ?? props.environmentId,
        input: {
          environmentId: props.environmentId,
          projectId: props.projectId,
          coordinatorThreadId,
          statusId: status.id,
          version: statusKindSince(status),
          action,
          ...(taskId ? { taskId } : {}),
        },
      });
      if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      return result.value;
    };
    try {
      if (!addTask) {
        await send("done");
        props.onDone(`Completed ${status.title}`, () => {
          void send("undo-done").catch((error) =>
            Alert.alert(
              "Could not restore this item",
              statusActionFailureMessage(error, machine, hostLabel),
            ),
          );
        });
        return;
      }
      const { taskId, alreadyAdded } = await send("prepare-task");
      if (alreadyAdded) return;
      if (!taskId) throw new Error("The coordinator did not reserve a task.");
      if (!store.tasks.some((task) => task.id === taskId)) {
        const location =
          store.source === "cloud"
            ? "this iPhone"
            : (taskMachine?.serverConfig?.environment.label ??
              taskMachine?.entry.target.label ??
              hostLabel);
        const created = await store.actions
          .create({
            taskId,
            title: status.action ?? status.title,
            home: { kind: "date", date: today },
            ...(status.url ? { notes: status.url } : {}),
            ...(store.environmentId === props.environmentId &&
            store.projects.some((project) => project.id === props.projectId)
              ? { links: { projectId: props.projectId, statusId: status.id } }
              : {}),
          })
          .catch((cause: unknown) => {
            throw new Error(statusActionFailureMessage(cause, location));
          });
        if (!created) {
          Alert.alert(
            "Could not confirm the task",
            `Check Tasks on ${location}, then retry Add to Tasks to finish this transfer.`,
          );
          return;
        }
      }
      async function confirmAdded() {
        try {
          await send("task-added", taskId);
        } catch (error) {
          Alert.alert(
            "Task added to Today",
            statusActionFailureMessage(error, machine, hostLabel),
            [
              { text: "Close", style: "cancel" },
              { text: "Retry", onPress: () => void confirmAdded() },
            ],
          );
        }
      }
      await confirmAdded();
    } catch (error) {
      Alert.alert(
        "Could not update this item",
        statusActionFailureMessage(error, machine, hostLabel),
      );
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return (
    <View className="gap-1">
      {reason ? <AppText className="text-sm text-foreground-muted">{reason}</AppText> : null}
      <View className="flex-row flex-wrap items-center gap-1.5">
        <ControlPill
          variant="primary"
          label="Done"
          disabled={disabled}
          onPress={() => void run(false)}
        />
        {status.url && /^https?:\/\//i.test(status.url) ? (
          <ControlPill
            variant="pill"
            label="Open link"
            onPress={() =>
              void Linking.openURL(status.url!).catch(() => Alert.alert("Could not open the link"))
            }
          />
        ) : null}
        <ControlPill
          variant="pill"
          label="Add to Tasks"
          disabled={disabled || !store.available}
          onPress={() => void run(true)}
        />
      </View>
    </View>
  );
}
