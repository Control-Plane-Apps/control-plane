import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { statusActionFailureMessage } from "@t3tools/client-runtime/state/statusActionSupport";
import type { NeedsYouItem } from "./useMobileNeedsYou";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { StackActions } from "@react-navigation/native";
import { CommandId, MessageId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import {
  enqueueDecision,
  sentNeedsYouKeysAtom,
  deliverDecision,
  pendingNeedsYouKeysAtom,
} from "../../state/decision-delivery";
import { useCallback, useMemo } from "react";
import { Alert } from "react-native";

import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useThreadShells } from "../../state/entities";
import { threadOutboxManager } from "../../state/thread-outbox";
import { setStatusReplyTag } from "../status/statusReplyStore";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { useAppNavigation } from "../threads/sidebar-navigation-shell";
import { needsYouAnswerRoute } from "./needsYouAnswerRoute";
import { statusReplyTagFor } from "../status/projectStatus.logic";

// Fork-owned. What a Needs-you card does: answer with the recommendation (a
// message to that Project's coordinator, as the web's Status panel sends),
// Reply (the coordinator's composer, started with the question's header), or
// open the coordinator.

export type { NeedsYouItem } from "./useMobileNeedsYou";

export function usePendingNeedsYouKeys(): ReadonlySet<string> {
  return useAtomValue(pendingNeedsYouKeysAtom);
}

export function useSentNeedsYouKeys(): ReadonlySet<string> {
  return useAtomValue(sentNeedsYouKeysAtom);
}

/** Opens a thread: replaces the detail pane beside the iPad sidebar, pushes on phone. */
export function useOpenThread(): (environmentId: EnvironmentId, threadId: ThreadId) => void {
  const navigation = useAppNavigation();
  const { usesSplitView } = useAdaptiveWorkspaceLayout().layout;
  return useCallback(
    (environmentId, threadId) => {
      const params = { environmentId: String(environmentId), threadId: String(threadId) };
      if (usesSplitView) navigation.navigate("Thread", params);
      else navigation.dispatch(StackActions.push("Thread", params));
    },
    [navigation, usesSplitView],
  );
}

export interface NeedsYouActions {
  readonly answer: (item: NeedsYouItem, label: string) => Promise<boolean>;
  readonly reply: (item: NeedsYouItem) => void;
  readonly open: (item: NeedsYouItem) => void;
}

export function useNeedsYouActions(): NeedsYouActions {
  const threads = useThreadShells();
  const openThread = useOpenThread();

  const sendRemote = useAtomCommand(serverEnvironment.assistantNeedsYouReply, {
    reportFailure: false,
  });

  const answer = useCallback(
    async (item: NeedsYouItem, label: string) => {
      const coordinatorThreadId = item.coordinatorThreadId;
      const route = needsYouAnswerRoute(item, label);
      if (route === null) return false;
      const coordinator =
        threads.find(
          (thread) =>
            thread.environmentId === item.environmentId && thread.id === coordinatorThreadId,
        ) ?? null;
      const metadata = makeQueuedMessageMetadata();
      try {
        return await deliverDecision(item, threadOutboxManager, () =>
          route.kind === "direct"
            ? enqueueDecision(
                {
                  environmentId: item.environmentId,
                  decisionProjectId: item.projectId,
                  threadId: coordinatorThreadId,
                  messageId: MessageId.make(metadata.messageId),
                  commandId: CommandId.make(metadata.commandId),
                  text: route.text,
                  attachments: [],
                  ...(coordinator !== null
                    ? {
                        modelSelection: coordinator.modelSelection,
                        runtimeMode: coordinator.runtimeMode,
                        interactionMode: coordinator.interactionMode,
                      }
                    : {}),
                  createdAt: metadata.createdAt,
                },
                threadOutboxManager,
              )
            : sendRemote(route.request).then((result) => {
                if (result._tag !== "Success") {
                  if (isAtomCommandInterrupted(result))
                    throw new Error("The answer was interrupted.");
                  throw squashAtomCommandFailure(result);
                }
              }),
        );
      } catch (error) {
        Alert.alert(
          "Could not send the answer",
          statusActionFailureMessage(error, item.machineLabel),
        );
        return false;
      }
    },
    [sendRemote, threads],
  );

  const reply = useCallback(
    (item: NeedsYouItem) => {
      const coordinatorThreadId = item.coordinatorThreadId;
      if (!item.direct) return;
      const draftKey = scopedThreadKey(item.project.environmentId, coordinatorThreadId);
      setStatusReplyTag(draftKey, statusReplyTagFor(item.status, "answer"));
      openThread(item.project.environmentId, coordinatorThreadId);
    },
    [openThread],
  );

  const open = useCallback(
    (item: NeedsYouItem) => {
      const coordinatorThreadId = item.coordinatorThreadId;
      if (item.direct) openThread(item.project.environmentId, coordinatorThreadId);
    },
    [openThread],
  );

  return useMemo(() => ({ answer, reply, open }), [answer, open, reply]);
}
