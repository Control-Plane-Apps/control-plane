import {
  selectAssistantDecisions,
  mergeAssistantStatusBoards,
} from "@t3tools/client-runtime/state/assistant-home";
import { peerSupportsStatusActions } from "@t3tools/client-runtime/state/statusActionSupport";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  visibleProjectStatuses,
  statusKindOf,
  type AssistantNeedsYouEntry,
  type EnvironmentId,
} from "@t3tools/contracts";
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
import { summaryUnreachableLabels } from "./assistantScreen.logic";
import { canRelayStatusQuestion } from "./needsYouAnswerRoute";
import { scopedProjectKey } from "../../lib/scopedEntities";

export type NeedsYouItem = AssistantNeedsYouEntry & {
  readonly project: Pick<
    EnvironmentProject,
    "environmentId" | "id" | "title" | "assistant" | "mark" | "projectIcon" | "faviconPath"
  > & { readonly workspaceRoot: string | null };
  readonly homeId: EnvironmentId;
  readonly direct: boolean;
  readonly canAsk: boolean;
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

export function useMobileStatusOverview(homeId: EnvironmentId | null) {
  const projects = useProjects();
  const { liveEnvironmentIds, clientSnapshotSequences, machineLabels } = useAtomValue(sourcesAtom);
  const config = useEnvironmentServerConfig(homeId);
  const reach = config?.settings.assistant?.projects ?? null;
  const query = useEnvironmentQuery(
    homeId === null
      ? null
      : serverEnvironment.assistantNeedsYou({ environmentId: homeId, input: {} }),
  );
  return useMemo(() => {
    if (homeId === null)
      return {
        incomplete: false,
        decisions: [],
        moves: [],
        boards: [],
        directIds: liveEnvironmentIds,
        remoteBoardsNotice: null,
        unreachableLabels: [],
      };
    const projectByKey = new Map(projects.map((p) => [scopedProjectKey(p.environmentId, p.id), p]));
    const homeUnavailable = !liveEnvironmentIds.has(homeId) || query.error !== null;
    const boards = mergeAssistantStatusBoards({
      aggregateBoards:
        query.data?.boards?.map((board) => (homeUnavailable ? { ...board, stale: true } : board)) ??
        null,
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
    }).map((board) => ({ ...board, statuses: visibleProjectStatuses(board.statuses) }));
    const machines = new Map(
      query.data?.machines.map((machine) => [machine.environmentId, machine]),
    );
    const canAsk = (item: { environmentId: EnvironmentId; stale: boolean }) =>
      !item.stale &&
      (liveEnvironmentIds.has(item.environmentId) ||
        canRelayStatusQuestion(config?.environment.capabilities, machines.get(item.environmentId)));
    const moves = boards.flatMap((board) =>
      board.statuses
        .filter((status) => statusKindOf(status) === "your-move")
        .map((status) => ({ board, status })),
    );
    const decisions: NeedsYouItem[] = selectAssistantDecisions(boards).map((item) => ({
      ...item,
      homeId,
      canAsk: canAsk(item),
      direct: liveEnvironmentIds.has(item.environmentId),
      project: projectByKey.get(scopedProjectKey(item.environmentId, item.projectId)) ?? {
        id: item.projectId,
        environmentId: item.environmentId,
        title: item.projectTitle,
        mark: item.mark,
        projectIcon: null,
        faviconPath: null,
        workspaceRoot: null,
      },
    }));
    const remoteBoardsNotice =
      query.data &&
      query.data.boards === undefined &&
      query.data.machines.some(
        (machine) =>
          machine.environmentId !== homeId && !liveEnvironmentIds.has(machine.environmentId),
      )
        ? `Update Control Plane on ${config?.environment.label ?? machineLabels.get(homeId) ?? "the Assistant machine"} to see full boards from other machines.`
        : null;
    const unreachableLabels = summaryUnreachableLabels({
      homeLabel: config?.environment.label ?? machineLabels.get(homeId) ?? null,
      homeUnavailable,
      live: liveEnvironmentIds,
      machines: query.data?.machines ?? [],
      boards,
    });
    return {
      remoteBoardsNotice,
      unreachableLabels,
      boards,
      decisions,
      incomplete:
        homeUnavailable ||
        boards.some((board) => board.stale) ||
        !!query.data?.machines.some(
          (machine) => machine.state !== "online" && !liveEnvironmentIds.has(machine.environmentId),
        ),
      directIds: liveEnvironmentIds,
      moves: moves.map((move) => ({
        ...move,
        homeId,
        canAsk: canAsk(move.board),
        statusActions: liveEnvironmentIds.has(move.board.environmentId)
          ? undefined
          : peerSupportsStatusActions(machines.get(move.board.environmentId), config?.environment),
        via: liveEnvironmentIds.has(move.board.environmentId) ? move.board.environmentId : homeId,
      })),
    };
  }, [
    liveEnvironmentIds,
    clientSnapshotSequences,
    machineLabels,
    homeId,
    projects,
    query.data,
    query.error,
    reach,
    config?.environment,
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
