import type { EnvironmentConnectionPhase } from "@cp/client-runtime/connection";
import type { EnvironmentThreadStatus } from "@cp/client-runtime/state/threads";
import { useEffect, useState } from "react";

import {
  CHAT_SYNC_LINES_DELAY_MS,
  chatLoadingPresentation,
  type ChatLoadingPresentation,
} from "./chatLoadingPresentation";
import { useConnectionStatusVisible } from "./useConnectionStatusVisible";

/** True once `active` has held for `delayMs`; resets when it drops or `scope` changes. */
export function useHeldFor(active: boolean, delayMs: number, scope: string | null): boolean {
  const [held, setHeld] = useState<{ readonly scope: string | null } | null>(null);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setHeld({ scope }), delayMs);
    return () => {
      clearTimeout(timer);
      setHeld(null);
    };
  }, [active, delayMs, scope]);
  return active && held !== null && held.scope === scope;
}

/**
 * The chat's loading lines and connection line for one thread. Mount it once
 * in the thread screen; `scope` should identify the thread so switching chats
 * restarts both timers.
 */
export function useChatLoadingPresentation(input: {
  readonly scope: string;
  readonly contentKind: "ready" | "loading" | "unavailable";
  readonly syncStatus: EnvironmentThreadStatus | undefined;
  readonly connectionPhase: EnvironmentConnectionPhase;
  readonly environmentLabel: string | null;
  readonly signInEnded?: boolean;
}): ChatLoadingPresentation {
  const syncOverdue = useHeldFor(
    input.syncStatus === "synchronizing",
    CHAT_SYNC_LINES_DELAY_MS,
    input.scope,
  );
  const connectionVisible = useConnectionStatusVisible(
    input.connectionPhase !== "connected",
    input.connectionPhase === "offline",
    input.scope,
  );
  return chatLoadingPresentation({
    contentKind: input.contentKind,
    syncStatus: input.syncStatus,
    syncOverdue,
    connectionPhase: input.connectionPhase,
    connectionVisible,
    environmentLabel: input.environmentLabel,
    signInEnded: input.signInEnded ?? false,
  });
}
