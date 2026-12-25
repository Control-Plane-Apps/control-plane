import { selectCoordinatorThreads } from "@cp/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@cp/contracts";
import { useEffect, useMemo, useRef } from "react";

import { useProjects, useThreadShells } from "../state/entities";
import { useEnvironments } from "../state/environments";
import { saveMissingThreadCopies } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";

// Fork-owned. Shortly after a machine connects, saves the latest turns of the
// Assistant and coordinators that have never been opened here, so the first
// switch to one paints at once. One download runs at a time, across machines.

/** Per machine for the whole app run, however the recent coordinators change. */
export const WARM_COORDINATOR_LIMIT = 8;
/** Leaves startup, and a fresh connection, to the thread being looked at. */
export const WARM_DELAY_MS = 3_000;
/** Waits before each further try at a thread that did not arrive. Then it stops. */
export const WARM_RETRY_DELAYS_MS = [WARM_DELAY_MS, 60_000];

interface WarmAttempt {
  tries: number;
  /** When to ask next, or null once saved or given up on. */
  dueAt: number | null;
}

export function CoordinatorThreadWarmup() {
  const projects = useProjects();
  const threads = useThreadShells();
  const { environments } = useEnvironments();
  const save = useAtomCommand(saveMissingThreadCopies, {
    reportFailure: false,
    reportDefect: false,
  });
  const attempts = useRef(new Map<EnvironmentId, Map<ThreadId, WarmAttempt>>());
  const saving = useRef(false);

  // Thread updates arrive constantly while agents work. Sorting keeps this
  // string, and so the effect below, still until the set itself changes.
  const targetsKey = useMemo(() => {
    const byEnvironment = new Map<EnvironmentId, ThreadId[]>();
    for (const { environmentId, connection } of environments) {
      if (connection.phase === "connected") byEnvironment.set(environmentId, []);
    }
    for (const thread of selectCoordinatorThreads(projects, threads)) {
      const ids = byEnvironment.get(thread.environmentId);
      if (ids !== undefined && ids.length < WARM_COORDINATOR_LIMIT) ids.push(thread.id);
    }
    return JSON.stringify(
      [...byEnvironment]
        .filter(([, ids]) => ids.length > 0)
        .map(([environmentId, ids]) => [environmentId, ids.toSorted()] as const)
        .toSorted(([left], [right]) => left.localeCompare(right)),
    );
  }, [environments, projects, threads]);
  const wake = useRef<() => void>(() => {});

  useEffect(() => {
    const targets = JSON.parse(targetsKey) as ReadonlyArray<
      readonly [EnvironmentId, ReadonlyArray<ThreadId>]
    >;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(run, delay);
    };
    const run = () => {
      // The batch in flight wakes the latest targets when it ends.
      if (saving.current) return;
      const now = Date.now();
      let nextDueAt = Infinity;
      for (const [environmentId, ids] of targets) {
        const asked = attempts.current.get(environmentId) ?? new Map<ThreadId, WarmAttempt>();
        attempts.current.set(environmentId, asked);
        for (const threadId of ids) {
          if (asked.size >= WARM_COORDINATOR_LIMIT) break;
          if (!asked.has(threadId)) asked.set(threadId, { tries: 0, dueAt: now });
        }
        const due = [...asked].filter(([, { dueAt }]) => dueAt !== null && dueAt <= now);
        if (due.length > 0) {
          saving.current = true;
          const threadIds = due.map(([threadId]) => threadId);
          void save({ environmentId, input: { threadIds } }).then((result) => {
            const missed = new Set(result._tag === "Success" ? result.value : threadIds);
            for (const [threadId, attempt] of due) {
              const delay = missed.has(threadId) ? WARM_RETRY_DELAYS_MS[attempt.tries] : undefined;
              attempt.tries += 1;
              attempt.dueAt = delay === undefined ? null : Date.now() + delay;
            }
            saving.current = false;
            wake.current();
          });
          return;
        }
        for (const { dueAt } of asked.values()) {
          if (dueAt !== null) nextDueAt = Math.min(nextDueAt, dueAt);
        }
      }
      if (nextDueAt !== Infinity) arm(nextDueAt - now);
    };
    wake.current = () => arm(WARM_DELAY_MS);
    arm(WARM_DELAY_MS);
    return () => {
      clearTimeout(timer);
      wake.current = () => {};
    };
  }, [save, targetsKey]);

  return null;
}
