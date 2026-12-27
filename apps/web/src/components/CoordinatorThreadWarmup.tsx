import { selectCoordinatorThreads } from "@cp/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@cp/contracts";
import { useEffect, useMemo, useRef } from "react";

import { useProjects, useThreadShells } from "../state/entities";
import { useEnvironments } from "../state/environments";
import { saveMissingThreadCopies } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";

// Fork-owned. Shortly after a machine connects, saves the latest turns of the
// Assistant and coordinators that have never been opened here, so the first
// switch to one paints at once. One download runs at a time. Machines take
// turns, and a retry waits until every machine's first tries are done.

/** Per machine for the whole app run, however the recent coordinators change. */
export const WARM_COORDINATOR_LIMIT = 8;
/** Leaves startup, and a fresh connection, to the thread being looked at. */
export const WARM_DELAY_MS = 3_000;
/** Waits before each further try at a thread that did not arrive. Then it stops. */
export const WARM_RETRY_DELAYS_MS = [WARM_DELAY_MS, 60_000];

/**
 * Moves on when one thread takes this long. Downloads give up sooner by
 * themselves, so this only ends a stuck read or write of the saved copies.
 */
export const WARM_TIME_LIMIT_MS = 20_000;

interface WarmAttempt {
  tries: number;
  /** When to ask next, or null once saved or given up on. */
  dueAt: number | null;
}

interface WarmMachine {
  readonly attempts: Map<ThreadId, WarmAttempt>;
  /** Left alone until then after a dropped connection. */
  restUntil: number;
}

export function CoordinatorThreadWarmup() {
  const projects = useProjects();
  const threads = useThreadShells();
  const { environments } = useEnvironments();
  const save = useAtomCommand(saveMissingThreadCopies, {
    reportFailure: false,
    reportDefect: false,
  });
  const machines = useRef(new Map<EnvironmentId, WarmMachine>());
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
    const startAt = Date.now() + WARM_DELAY_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (at: number) => {
      clearTimeout(timer);
      timer = setTimeout(run, at - Date.now());
    };
    const run = () => {
      // The download in flight wakes the latest targets when it ends.
      const now = Date.now();
      if (saving.current || now < startAt) return;
      let nextDueAt = Infinity;
      let next: {
        environmentId: EnvironmentId;
        threadId: ThreadId;
        machine: WarmMachine;
        attempt: WarmAttempt;
        order: readonly [tries: number, turn: number];
      } | null = null;
      for (const [environmentId, ids] of targets) {
        const machine = machines.current.get(environmentId) ?? {
          attempts: new Map<ThreadId, WarmAttempt>(),
          restUntil: 0,
        };
        machines.current.set(environmentId, machine);
        for (const threadId of ids) {
          if (machine.attempts.size >= WARM_COORDINATOR_LIMIT) break;
          if (!machine.attempts.has(threadId)) {
            machine.attempts.set(threadId, { tries: 0, dueAt: now });
          }
        }
        const asked = [...machine.attempts.values()].reduce((sum, { tries }) => sum + tries, 0);
        for (const [threadId, attempt] of machine.attempts) {
          if (attempt.dueAt === null) continue;
          const dueAt = Math.max(attempt.dueAt, machine.restUntil);
          if (dueAt > now) {
            nextDueAt = Math.min(nextDueAt, dueAt);
            continue;
          }
          const order = [attempt.tries, asked] as const;
          if (
            next === null ||
            order[0] < next.order[0] ||
            (order[0] === next.order[0] && order[1] < next.order[1])
          ) {
            next = { environmentId, threadId, machine, attempt, order };
          }
        }
      }
      if (next === null) {
        if (nextDueAt !== Infinity) arm(nextDueAt);
        return;
      }
      const { environmentId, threadId, machine, attempt } = next;
      saving.current = true;
      let limit: ReturnType<typeof setTimeout> | undefined;
      void Promise.race([
        save({ environmentId, input: { threadIds: [threadId] } }),
        new Promise<null>((resolve) => {
          limit = setTimeout(() => resolve(null), WARM_TIME_LIMIT_MS);
        }),
      ]).then((result) => {
        clearTimeout(limit);
        const saved = result?._tag === "Success" && result.value.length === 0;
        const delay = saved ? undefined : WARM_RETRY_DELAYS_MS[attempt.tries];
        attempt.tries += 1;
        attempt.dueAt = delay === undefined ? null : Date.now() + delay;
        // Usually a dropped connection, which the other threads would hit too.
        if (result?._tag === "Failure") machine.restUntil = Date.now() + WARM_DELAY_MS;
        saving.current = false;
        wake.current();
      });
    };
    wake.current = run;
    arm(startAt);
    return () => {
      clearTimeout(timer);
      wake.current = () => {};
    };
  }, [save, targetsKey]);

  return null;
}
