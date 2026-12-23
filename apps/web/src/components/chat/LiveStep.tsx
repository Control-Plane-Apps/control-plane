import {
  coordinatorActivityElapsed,
  holdCoordinatorActivity,
  type CoordinatorActivity,
} from "@cp/client-runtime/state/coordinator-activity";
import { formatDuration } from "@cp/shared/orchestrationTiming";
import { useEffect, useState } from "react";

/** The step to show now: steady across quick calls, gone when `next` clears. */
export function useHeldCoordinatorActivity(next: CoordinatorActivity | null) {
  const [held, setHeld] = useState(() => holdCoordinatorActivity(null, next, Date.now()));
  useEffect(() => {
    setHeld((current) => holdCoordinatorActivity(current, next, Date.now()));
  }, [next]);
  useEffect(() => {
    if (held.wakeAt === null) return;
    const id = setTimeout(
      () => setHeld((current) => holdCoordinatorActivity(current, next, Date.now())),
      // Timers can fire a moment early, which would leave the label stuck.
      Math.max(0, held.wakeAt - Date.now()) + 20,
    );
    return () => clearTimeout(id);
  }, [held, next]);
  return next === null ? null : held.shown;
}

/** Quiet running time beside a step that has taken a while. */
export function LiveStepElapsed({ activity }: { activity: CoordinatorActivity }) {
  const [now, setNow] = useState(() => Date.now());
  const ticking = activity.running && activity.startedAt !== null;
  useEffect(() => {
    if (!ticking) return;
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [ticking]);
  const elapsed = coordinatorActivityElapsed(activity, now);
  return elapsed === null ? null : (
    <span className="shrink-0 tabular-nums">{formatDuration(elapsed)}</span>
  );
}
