import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  partitionAssistants,
  remoteAgentConnectionHint,
  searchableAssistantAgents,
} from "@t3tools/client-runtime/state/assistants";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  statusRemoteAgentOfflineAt,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { readThreadShell } from "../state/entities";
import type { EnvironmentPresentation } from "../state/environments";

export function useProjectAgentLists(
  projects: readonly EnvironmentProject[],
  threads: readonly EnvironmentThreadShell[],
  primaryEnvironmentId: EnvironmentId | null,
  environments: readonly EnvironmentPresentation[],
) {
  const navigate = useNavigate();
  const [lastDeadline, setLastDeadline] = useState(0);
  const { partition, nextDeadline } = useMemo(() => {
    const now = Math.max(Date.now(), lastDeadline);
    let nextDeadline = Infinity;
    for (const project of projects) {
      for (const agent of project.remoteAgents ?? []) {
        const deadline = statusRemoteAgentOfflineAt(agent);
        if (deadline !== null && deadline > now) nextDeadline = Math.min(nextDeadline, deadline);
      }
    }
    return {
      partition: partitionAssistants(projects, threads, primaryEnvironmentId, now),
      nextDeadline,
    };
  }, [projects, threads, primaryEnvironmentId, lastDeadline]);

  useEffect(() => {
    if (!Number.isFinite(nextDeadline)) return;
    const timer = window.setTimeout(
      () => setLastDeadline(nextDeadline),
      Math.max(0, nextDeadline - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [nextDeadline]);

  const remoteByKey = useMemo(() => {
    const index = new Map<
      string,
      { thread: EnvironmentThreadShell; project: EnvironmentProject }
    >();
    for (const entry of partition.assistants) {
      const { project } = entry;
      for (const thread of searchableAssistantAgents(entry)) {
        if (thread.remoteAgent)
          index.set(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), {
            thread,
            project,
          });
      }
    }
    return index;
  }, [partition]);

  const canOpenThread = useCallback(
    (ref: ScopedThreadRef) => {
      const remote = remoteByKey.get(scopedThreadKey(ref))?.thread.remoteAgent;
      if (!remote) return true;
      const worker = environments.find((entry) => entry.environmentId === ref.environmentId);
      const hint = remoteAgentConnectionHint(
        remote,
        worker?.connection.phase,
        readThreadShell(ref) !== null,
      );
      if (hint === null) return true;
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: hint,
          actionProps: {
            children: "Connections",
            onClick: () => void navigate({ to: "/settings/connections" }),
          },
        }),
      );
      return false;
    },
    [environments, navigate, remoteByKey],
  );
  return { partition, remoteByKey, canOpenThread };
}
