import { useCallback, useRef } from "react";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  MessageId,
  quietRetryCommand,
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
        });
    },
    [dispatch, ref],
  );
}
