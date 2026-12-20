import { useFocusEffect } from "@react-navigation/native";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  MessageId,
  quietRetryCommand,
  quietUrgencyAt,
  type QuietDecision,
  type ScopedThreadRef as QuietRef,
  ORCHESTRATION_WS_METHODS,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { useCallback, useRef, useEffect, useState } from "react";
import { Alert, AppState, AccessibilityInfo, Platform } from "react-native";
import { connectionAtomRuntime } from "../../connection/runtime";
import { uuidv4 } from "../../lib/uuid";
import { useAtomCommand } from "../../state/use-atom-command";

const readCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
  label: "mobile:quiet:read",
});

// Prefetches, background screens, activity disclosures and a reader above
// the end of the feed must not acknowledge a revision.
export function useQuietRead(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  revision: number | undefined,
) {
  const send = useAtomCommand(readCommand, { reportFailure: false });
  const lastAnnounced = useRef<string | null>(null);
  useFocusEffect(
    useCallback(() => {
      if (!revision) return;
      const acknowledge = () => {
        if (AppState.currentState !== "active") return;
        const identity = JSON.stringify([environmentId, threadId, revision]);
        if (Platform.OS === "ios" && lastAnnounced.current !== identity) {
          lastAnnounced.current = identity;
          AccessibilityInfo.announceForAccessibility("New work summary available.");
        }
        void send({
          environmentId,
          input: {
            type: "thread.quiet.read",
            threadId,
            revision,
            commandId: CommandId.make(uuidv4()),
            createdAt: new Date().toISOString(),
          },
        });
      };
      acknowledge();
      const listener = AppState.addEventListener("change", acknowledge);
      return () => listener.remove();
    }, [environmentId, threadId, revision, send]),
  );
}

export function useQuietRetry(ref: QuietRef | null) {
  const dispatch = useAtomCommand(readCommand);
  return useCallback(
    (messageId: string) => {
      if (ref)
        void dispatch({
          environmentId: ref.environmentId,
          input: quietRetryCommand(
            ref.threadId,
            MessageId.make(messageId),
            new Date().toISOString(),
          ),
        }).then((result) => {
          if (result._tag === "Failure")
            Alert.alert(
              "Could not retry this answer",
              "Check the current question and delivery status before trying again.",
            );
        });
    },
    [dispatch, ref],
  );
}

export function useQuietClock(decisions: readonly QuietDecision[] | undefined, minute: number) {
  const [tick, setTick] = useState(0);
  const now = Math.max(tick, minute);
  const at = quietUrgencyAt(decisions, now);
  useEffect(() => {
    if (!Number.isFinite(at) || at > now + 120000) return;
    const timer = setTimeout(() => setTick(Math.max(at, Date.now())), Math.max(0, at - Date.now()));
    return () => clearTimeout(timer);
  }, [at, now]);
  return now;
}
