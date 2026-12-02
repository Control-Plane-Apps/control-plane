import {
  statusKindSince,
  type EnvironmentId,
  type ProjectId,
  type ProjectStatus,
  type ThreadId,
} from "@t3tools/contracts";
import { useRef, useState } from "react";
import { Alert, Linking, View } from "react-native";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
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
  readonly onDone: (label: string, undo: () => void) => void;
}) {
  const command = useAtomCommand(serverEnvironment.assistantStatusAction, { reportFailure: false });
  const store = useMobileTaskStore();
  const today = useTaskToday();
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const status = props.status;
  const disabled = busy || props.stale || !props.coordinatorThreadId;
  async function run(addTask: boolean) {
    if (disabled || inFlight.current || !props.coordinatorThreadId) return;
    const coordinatorThreadId = props.coordinatorThreadId;
    inFlight.current = true;
    setBusy(true);
    const send = async (action: "done" | "prepare-task" | "task-added" | "undo-done") => {
      const result = await command({
        environmentId: props.via ?? props.environmentId,
        input: {
          environmentId: props.environmentId,
          projectId: props.projectId,
          coordinatorThreadId,
          statusId: status.id,
          version: statusKindSince(status),
          action,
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
              error instanceof Error ? error.message : "Try again in a moment.",
            ),
          );
        });
        return;
      }
      const { taskId } = await send("prepare-task");
      if (!taskId) throw new Error("The coordinator did not reserve a task.");
      if (!store.tasks.some((task) => task.id === taskId)) {
        const created = await store.actions.create({
          taskId,
          title: status.action ?? status.title,
          home: { kind: "date", date: today },
          ...(status.url ? { notes: status.url } : {}),
          ...(store.environmentId === props.environmentId &&
          store.projects.some((project) => project.id === props.projectId)
            ? { links: { projectId: props.projectId, statusId: status.id } }
            : {}),
        });
        if (!created) return;
      }
      async function confirmAdded() {
        try {
          await send("task-added");
        } catch (error) {
          Alert.alert(
            "Task added to Today",
            error instanceof Error
              ? `The board update failed. ${error.message}`
              : "The board update failed. Retry to finish the transfer.",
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
        error instanceof Error ? error.message : "Try again in a moment.",
      );
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return (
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
  );
}
