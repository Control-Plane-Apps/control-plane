import { findGlobalAssistantProject } from "@t3tools/contracts";
import { useCallback } from "react";
import { Alert } from "react-native";

import { useProjects } from "../../state/entities";
import type { AskContext } from "./askAssistant";
import { sendAsk } from "./askAssistantStore";
import { useHandToAssistant } from "./taskHandoff";
import { useMobileTaskStore } from "./useMobileTasks";

// Fork-owned. Sends an ask from Tasks to your one Assistant chat. No
// Assistant yet (none created on this Mac) means no ask button.

export function useAskAssistant() {
  const projects = useProjects();
  const { tasks } = useMobileTaskStore();
  const handToAssistant = useHandToAssistant();
  const assistant = findGlobalAssistantProject(projects);
  const threadId = assistant?.assistant?.coordinatorThreadId ?? null;
  const environmentId = assistant?.environmentId ?? null;

  const send = useCallback(
    async (text: string, context: AskContext | null): Promise<boolean> => {
      if (threadId === null || environmentId === null) return false;
      if (text.length === 0) {
        // A task with no message: hand it over, as Hand to Assistant does now.
        if (context?.kind !== "task") return false;
        const task = tasks.find((candidate) => candidate.id === context.taskId);
        return task === undefined ? false : handToAssistant([task]);
      }
      try {
        await sendAsk({ environmentId, threadId, text, context, baseline: tasks });
        return true;
      } catch {
        Alert.alert("Could not send", "Try again in a moment.");
        return false;
      }
    },
    [environmentId, handToAssistant, tasks, threadId],
  );

  return { available: threadId !== null, environmentId, threadId, send };
}
