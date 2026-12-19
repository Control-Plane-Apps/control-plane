import { sendAskAssistant } from "@t3tools/client-runtime/state/assistant-ask";
import { findGlobalAssistantProject, isProposedTask } from "@t3tools/contracts";
import { useCallback } from "react";
import { Alert } from "react-native";

import { uuidv4 } from "../../lib/uuid";
import { useProjects } from "../../state/entities";
import type { AskTask } from "./askAssistant";
import { sendAskMessage } from "./askAssistantStore";
import { useMobileTaskStore } from "./useMobileTasks";

// Fork-owned. Sends an ask from Tasks to your one Assistant chat with the
// shared `sendAskAssistant`, so the phone and the desktop write the same
// message. No Assistant yet (none created on this Mac) means no ask button.

export function useAskAssistant() {
  const projects = useProjects();
  // The screen's own actions: with Task Sync, a hand-off first gets the Mac
  // level with the phone's edits, and says so when the Mac is unreachable.
  const { tasks, actions } = useMobileTaskStore();
  const assistant = findGlobalAssistantProject(projects);
  const threadId = assistant?.assistant?.coordinatorThreadId ?? null;
  const environmentId = assistant?.environmentId ?? null;

  const send = useCallback(
    async (text: string, asked: AskTask | null): Promise<boolean> => {
      if (threadId === null || environmentId === null) return false;
      const task =
        asked === null ? null : (tasks.find((candidate) => candidate.id === asked.taskId) ?? null);
      // A proposal still waiting on you cannot be handed over; words about it still go.
      if (text.trim().length === 0 && (task === null || isProposedTask(task))) return false;
      try {
        return await sendAskAssistant({
          text,
          task: task ?? (asked === null ? null : { id: asked.taskId, title: asked.title }),
          threadId,
          at: new Date().toISOString(),
          uuid: uuidv4(),
          sendText: async (message) => {
            await sendAskMessage({ environmentId, threadId, message, text, task: asked });
            return true;
          },
          handOff: actions.handOff,
        });
      } catch {
        Alert.alert("Could not send", "Try again in a moment.");
        return false;
      }
    },
    [actions, environmentId, tasks, threadId],
  );

  return { available: threadId !== null, environmentId, threadId, send };
}
