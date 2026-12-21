import { toastManager } from "../ui/toast";
import { useCallback, useRef, useEffect, useState } from "react";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  MessageId,
  quietRetryCommand,
  quietUrgencyAt,
  type QuietDecision,
  type ScopedThreadRef as QuietRef,
  ORCHESTRATION_WS_METHODS,
  type QuietThreadState,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { connectionAtomRuntime } from "../../connection/runtime";
import { randomUUID } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";

const read = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "thread:quiet:read",
  tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
});

export function useQuietRead(
  ref: ScopedThreadRef | null,
  state: QuietThreadState | undefined,
  connected: boolean,
) {
  const dispatch = useAtomCommand(read, { reportFailure: false });
  const pending = useRef<string | null>(null);
  const current = state?.revision;
  return useCallback(
    (revision: number) => {
      if (!ref || !connected || current !== revision) return;
      const key = JSON.stringify([ref.environmentId, ref.threadId, revision]);
      if (pending.current === key) return;
      pending.current = key;
      void dispatch({
        environmentId: ref.environmentId,
        input: {
          type: "thread.quiet.read",
          threadId: ref.threadId,
          revision,
          createdAt: new Date().toISOString(),
          commandId: CommandId.make(randomUUID()),
        },
      }).finally(() => {
        if (pending.current === key) pending.current = null;
      });
    },
    [ref, connected, current, dispatch],
  );
}

export function useQuietRetry(ref: QuietRef | null) {
  const dispatch = useAtomCommand(read);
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
            toastManager.add({
              type: "error",
              title: "Could not retry this answer. Check the current question and delivery status.",
            });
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
