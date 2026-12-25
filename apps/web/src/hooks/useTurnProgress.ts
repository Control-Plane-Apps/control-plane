import {
  turnProgress,
  type PendingSend,
  type TurnProgress,
  type TurnProgressThread,
} from "@cp/client-runtime/state/turn-progress";
import type { EnvironmentConnectionPhase } from "@cp/client-runtime/connection";
import { useEffect, useMemo, useState } from "react";

/** The live line for a thread, re-read when a slow send or start is due to change it. */
export function useTurnProgress(
  connection: EnvironmentConnectionPhase,
  send: PendingSend | null,
  thread: TurnProgressThread | null | undefined,
): TurnProgress | null {
  // The answer depends on the clock, which the compiler would cache.
  "use no memo";
  const [tick, setTick] = useState(0);
  const messages = thread?.messages;
  const activities = thread?.activities;
  const session = thread?.session;
  const latestTurn = thread?.latestTurn;
  const progress = useMemo(
    () =>
      turnProgress({
        connection,
        send,
        thread: messages && activities ? { messages, activities, session, latestTurn } : null,
        now: Date.now(),
      }),
    // `tick` re-reads the clock.
    [connection, send, messages, activities, session, latestTurn, tick],
  );
  const recheckAt = progress?.recheckAt ?? null;
  useEffect(() => {
    if (recheckAt === null) return;
    // Timers can fire a moment early, which would leave the label stuck.
    const id = setTimeout(
      () => setTick((current) => current + 1),
      Math.max(0, recheckAt - Date.now()) + 20,
    );
    return () => clearTimeout(id);
  }, [recheckAt, tick]);
  return progress;
}
