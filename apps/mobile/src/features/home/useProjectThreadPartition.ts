import { partitionAssistants } from "@t3tools/client-runtime/state/assistants";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { statusRemoteAgentOfflineAt } from "@t3tools/contracts";
import { useEffect, useMemo, useState } from "react";

/** An outage crosses the grace period even when no new shell arrives. */
export function useProjectThreadPartition(
  projects: readonly EnvironmentProject[],
  threads: readonly EnvironmentThreadShell[],
) {
  const [lastWake, setLastWake] = useState(0);
  const { partition, nextWake } = useMemo(() => {
    const now = Math.max(Date.now(), lastWake);
    let nextWake = Infinity;
    for (const project of projects) {
      for (const agent of project.remoteAgents ?? []) {
        const at = statusRemoteAgentOfflineAt(agent);
        if (at !== null && at > now) nextWake = Math.min(nextWake, at);
      }
    }
    return { partition: partitionAssistants(projects, threads, null, now), nextWake };
  }, [projects, threads, lastWake]);

  useEffect(() => {
    if (!Number.isFinite(nextWake)) return;
    const timer = setTimeout(() => setLastWake(Date.now()), Math.max(0, nextWake - Date.now()));
    return () => clearTimeout(timer);
  }, [nextWake]);
  return partition;
}
