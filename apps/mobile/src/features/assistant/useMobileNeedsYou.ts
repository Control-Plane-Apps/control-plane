import { mergeAssistantNeedsYou } from "@t3tools/client-runtime/state/assistant-home";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { AssistantNeedsYouEntry, EnvironmentId } from "@t3tools/contracts";
import { useMemo } from "react";
import { useEnvironmentServerConfig, useProjects } from "../../state/entities";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/unstable/reactivity";
import * as Option from "effect/Option";
import { environmentCatalog } from "../../connection/catalog";
import { environmentPresentations } from "../../state/presentation";
import { environmentShell } from "../../state/shell";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { scopedProjectKey } from "../../lib/scopedEntities";

export type NeedsYouItem = AssistantNeedsYouEntry & {
  readonly project: Pick<
    EnvironmentProject,
    "environmentId" | "id" | "title" | "assistant" | "mark" | "projectIcon" | "faviconPath"
  > & { readonly workspaceRoot: string | null };
  readonly homeId: EnvironmentId;
  readonly direct: boolean;
};

const sourcesAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const presentations = get(environmentPresentations.presentationsAtom);
  const liveEnvironmentIds = new Set<EnvironmentId>();
  const machineLabels = new Map<EnvironmentId, string>();
  const clientSnapshotSequences = new Map<EnvironmentId, number>();
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    const entry = catalog.entries.get(environmentId);
    if (entry) machineLabels.set(environmentId, entry.target.label);
    const shell = get(environmentShell.stateValueAtom(environmentId));
    if (Option.isSome(shell.snapshot))
      clientSnapshotSequences.set(environmentId, shell.snapshot.value.snapshotSequence);
    if (
      presentations.get(environmentId)?.connection.phase === "connected" &&
      shell.status === "live"
    ) {
      liveEnvironmentIds.add(environmentId);
    }
  }
  return { liveEnvironmentIds, machineLabels, clientSnapshotSequences };
});

export function useMobileNeedsYou(homeId: EnvironmentId | null): readonly NeedsYouItem[] {
  const projects = useProjects();
  const { liveEnvironmentIds, clientSnapshotSequences, machineLabels } = useAtomValue(sourcesAtom);
  const reach = useEnvironmentServerConfig(homeId)?.settings.assistant?.projects ?? null;
  const query = useEnvironmentQuery(
    homeId === null
      ? null
      : serverEnvironment.assistantNeedsYou({ environmentId: homeId, input: {} }),
  );
  return useMemo(() => {
    if (homeId === null) return [];
    const projectByKey = new Map(projects.map((p) => [scopedProjectKey(p.environmentId, p.id), p]));
    const homeUnavailable = !liveEnvironmentIds.has(homeId) || query.error !== null;
    return mergeAssistantNeedsYou({
      projects,
      reach,
      liveEnvironmentIds,
      aggregateItems: query.data
        ? homeUnavailable
          ? query.data.items.map((item) => ({ ...item, stale: true }))
          : query.data.items
        : null,
      aggregateMachines:
        query.data?.machines.map((machine) =>
          homeUnavailable ? { ...machine, state: "offline" as const } : machine,
        ) ?? [],
      clientSnapshotSequences,
      machineLabels,
    }).map((entry) => ({
      ...entry,
      homeId,
      direct: liveEnvironmentIds.has(entry.environmentId),
      project: projectByKey.get(scopedProjectKey(entry.environmentId, entry.projectId)) ?? {
        id: entry.projectId,
        environmentId: entry.environmentId,
        title: entry.projectTitle,
        projectIcon: null,
        faviconPath: null,
        workspaceRoot: null,
      },
    }));
  }, [
    liveEnvironmentIds,
    clientSnapshotSequences,
    machineLabels,
    homeId,
    projects,
    query.data,
    query.error,
    reach,
  ]);
}

export function sentNeedsYouKey(item: NeedsYouItem): string {
  return JSON.stringify([
    item.environmentId,
    item.projectId,
    item.status.id,
    item.status.decision.openedAt,
  ]);
}
