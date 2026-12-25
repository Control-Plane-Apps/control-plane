import { selectCoordinatorThreads } from "@cp/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@cp/contracts";
import { useEffect, useMemo, useRef } from "react";

import { useProjects, useThreadShells } from "../state/entities";
import { useEnvironments } from "../state/environments";
import { saveMissingThreadCopies } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";

// Fork-owned. Shortly after a machine connects, saves the latest turns of the
// Assistant and coordinators that have never been opened here, so the first
// switch to one paints at once. Each thread is checked once per app run.

/** Per machine, so a long Project list cannot turn into a burst of downloads. */
export const WARM_COORDINATOR_LIMIT = 8;
/** Leaves startup to the thread being looked at. */
export const WARM_DELAY_MS = 3_000;

export function CoordinatorThreadWarmup() {
  const projects = useProjects();
  const threads = useThreadShells();
  const { environments } = useEnvironments();
  const save = useAtomCommand(saveMissingThreadCopies, {
    reportFailure: false,
    reportDefect: false,
  });
  const checked = useRef(new Set<string>());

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

  useEffect(() => {
    const timer = setTimeout(() => {
      const targets = JSON.parse(targetsKey) as ReadonlyArray<
        readonly [EnvironmentId, ReadonlyArray<ThreadId>]
      >;
      for (const [environmentId, ids] of targets) {
        const key = (threadId: ThreadId) => `${environmentId}:${threadId}`;
        const threadIds = ids.filter((threadId) => !checked.current.has(key(threadId)));
        if (threadIds.length === 0) continue;
        for (const threadId of threadIds) checked.current.add(key(threadId));
        void save({ environmentId, input: { threadIds } }).then((result) => {
          // Usually a dropped connection. Reconnecting changes the key.
          if (result._tag === "Failure") {
            for (const threadId of threadIds) checked.current.delete(key(threadId));
          }
        });
      }
    }, WARM_DELAY_MS);
    return () => clearTimeout(timer);
  }, [save, targetsKey]);

  return null;
}
