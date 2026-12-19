import {
  DEFAULT_SERVER_SETTINGS,
  type AgentMachineStatusKind,
  type FleetMachineResources,
  type FleetResourcesInput,
  type FleetResourcesSnapshot,
  type HostResourcesSnapshot,
  LOCAL_AGENT_MACHINE,
  type OrchestrationShellSnapshot,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import type { PeerError } from "../agentMachines/AgentMachineClient.ts";
import { AgentMachines, type AgentMachinesShape } from "../agentMachines/AgentMachines.ts";
import { RemoteAgentStore, type RemoteAgentRecord } from "../agentMachines/RemoteAgentStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as HostResources from "./HostResources.ts";
import { readLinkedCapacityWaitCountsByMachine, readLocalCapacityWaits } from "./capacityWaits.ts";

export const FLEET_RESOURCES_CACHE_TTL = "3 seconds" as const;

export interface FleetResourcesShape {
  readonly read: (input?: FleetResourcesInput) => Effect.Effect<FleetResourcesSnapshot>;
}

export class FleetResources extends Context.Service<FleetResources, FleetResourcesShape>()(
  "t3/resourceTelemetry/FleetResources",
) {}

/**
 * Count native agents actively running on the host that produced `snapshot`.
 * Excludes coordinator threads and remote-agent mirrors (which execute on other machines).
 */
export function countNativeRunningAgents(snapshot: OrchestrationShellSnapshot): number {
  const excludedProjects = new Set<string>();
  const excludedThreads = new Set<string>();
  for (const project of snapshot.projects) {
    if (project.assistant?.retiredAt != null) {
      excludedProjects.add(project.id);
      continue;
    }
    if (project.assistant) {
      excludedThreads.add(project.assistant.coordinatorThreadId);
    }
    for (const mirror of project.remoteAgents ?? []) {
      excludedThreads.add(mirror.threadId);
    }
  }

  let running = 0;
  for (const thread of snapshot.threads) {
    if (
      excludedProjects.has(thread.projectId) ||
      excludedThreads.has(thread.id) ||
      thread.archivedAt != null ||
      thread.hasPendingApprovals ||
      thread.hasPendingUserInput ||
      thread.latestTurn?.state !== "running" ||
      thread.latestTurn.completedAt != null ||
      (thread.session != null &&
        thread.session.status !== "running" &&
        thread.session.status !== "starting") ||
      (thread.session?.activeTurnId != null &&
        thread.session.activeTurnId !== thread.latestTurn.turnId)
    ) {
      continue;
    }
    excludedThreads.add(thread.id);
    running += 1;
  }
  return running;
}

function statusFromPeerError(error: PeerError | null): AgentMachineStatusKind {
  switch (error?.kind) {
    case "unauthorized":
      return "needs-relink";
    case "incompatible":
      return "incompatible";
    case "wrong-environment":
      return "wrong-environment";
    default:
      return "offline";
  }
}

function peerErrorFromExit(exit: Exit.Exit<unknown, PeerError>): PeerError | null {
  if (Exit.isSuccess(exit)) return null;
  for (const reason of exit.cause.reasons) {
    if (reason._tag === "Fail") return reason.error;
  }
  return null;
}

export const make = Effect.fn("makeFleetResources")(function* () {
  const hostResources = yield* HostResources.HostResources;
  const environment = yield* ServerEnvironment;
  const settingsService = yield* ServerSettingsService;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const sql = yield* SqlClient.SqlClient;
  const agentMachinesOpt = yield* Effect.serviceOption(AgentMachines);
  const remoteAgentStoreOpt = yield* Effect.serviceOption(RemoteAgentStore);

  // Retain the last observed resources per linked machine so brief disconnects
  // can surface stale fallback telemetry instead of blanking out immediately.
  const lastPeerResources = new Map<string, HostResourcesSnapshot>();
  let forceFreshNext = false;

  const collectLocalMachine = (nowMs: number): Effect.Effect<FleetMachineResources> =>
    Effect.gen(function* () {
      const [descriptor, localSnapshot, localWaits, localShell] = yield* Effect.all(
        [
          environment.getDescriptor,
          hostResources.read,
          readLocalCapacityWaits(sql),
          projectionSnapshotQuery.getShellSnapshot().pipe(Effect.orElseSucceed(() => null)),
        ],
        { concurrency: "unbounded" },
      );

      const resources: HostResourcesSnapshot =
        localWaits.length > 0 ? { ...localSnapshot, capacityWaits: localWaits } : localSnapshot;
      const lastSeenAt = DateTime.formatIso(DateTime.makeUnsafe(localSnapshot.sampledAt || nowMs));

      return {
        id: LOCAL_AGENT_MACHINE,
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        isLocal: true,
        enabled: true,
        status: "connected" as const,
        statusDetail: null,
        resources,
        resourcesStale: false,
        lastSeenAt,
        runningAgents: localShell ? countNativeRunningAgents(localShell) : 0,
        waitingAgents: localWaits.length,
      };
    });

  const collectPeerMachine = (
    agentMachines: AgentMachinesShape,
    machineId: string,
    config: { readonly label: string; readonly enabled: boolean },
    linkedWaitCount: number,
    fresh: boolean,
    nowMs: number,
  ): Effect.Effect<FleetMachineResources> =>
    Effect.gen(function* () {
      const fetchResources: Effect.Effect<HostResourcesSnapshot, PeerError> =
        agentMachines.peerHostResources
          ? agentMachines.peerHostResources(machineId, { fresh })
          : Effect.fail({
              _tag: "PeerError",
              kind: "rejected",
              detail: "Peer host resource polling is unavailable.",
              message: "Peer host resource polling is unavailable.",
            } as PeerError);

      const [resourcesExit, shellExit] = yield* Effect.all(
        [Effect.exit(fetchResources), Effect.exit(agentMachines.shell(machineId, { fresh }))],
        { concurrency: "unbounded" },
      );

      const health = yield* agentMachines.healthOf(machineId).pipe(
        Effect.orElseSucceed(() => ({
          status: "unknown" as const,
          detail: null,
          lastSeenAt: null,
        })),
      );

      const resourcesOk = Exit.isSuccess(resourcesExit);
      const shellOk = Exit.isSuccess(shellExit);
      const resourcesErr = peerErrorFromExit(resourcesExit);
      const shellErr = peerErrorFromExit(shellExit);

      let resources: HostResourcesSnapshot | null = null;
      let resourcesStale = false;
      let nativePeerWaits = 0;

      if (resourcesOk) {
        resources = resourcesExit.value;
        lastPeerResources.set(machineId, resources);
        nativePeerWaits = resources.capacityWaits?.length ?? 0;
      } else {
        const cached = lastPeerResources.get(machineId);
        if (cached !== undefined) {
          resources = cached;
          resourcesStale = true;
        }
      }

      const reachable = resourcesOk || shellOk;
      let status: AgentMachineStatusKind;
      let statusDetail: string | null;

      if (reachable) {
        status = "connected";
        statusDetail = resourcesOk ? null : (resourcesErr?.detail ?? null);
      } else {
        status =
          health.status !== "unknown" && health.status !== "connected"
            ? health.status
            : statusFromPeerError(resourcesErr ?? shellErr);
        statusDetail = health.detail ?? resourcesErr?.detail ?? shellErr?.detail ?? null;
      }

      let runningAgents = 0;
      if (shellOk) {
        runningAgents = countNativeRunningAgents(shellExit.value);
      } else if (reachable) {
        const cachedShell = agentMachines.cachedShell?.(machineId);
        if (cachedShell) {
          runningAgents = countNativeRunningAgents(cachedShell);
        }
      }

      const lastSeenAt = reachable
        ? (health.lastSeenAt ?? DateTime.formatIso(DateTime.makeUnsafe(nowMs)))
        : health.lastSeenAt;

      return {
        id: machineId,
        environmentId: machineId,
        label: config.label,
        isLocal: false,
        enabled: config.enabled,
        status,
        statusDetail,
        resources,
        resourcesStale,
        lastSeenAt,
        runningAgents,
        waitingAgents: nativePeerWaits + linkedWaitCount,
      };
    });

  const collectFleet = Effect.fn("FleetResources.collect")(function* (fresh: boolean) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const settings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS),
    );
    const configuredMachines = Object.entries(settings.agentPlacement.machines);
    const configuredIds = new Set(configuredMachines.map(([id]) => id));
    for (const cachedId of lastPeerResources.keys()) {
      if (!configuredIds.has(cachedId)) {
        lastPeerResources.delete(cachedId);
      }
    }

    const remoteAgents: ReadonlyArray<RemoteAgentRecord> = Option.isSome(remoteAgentStoreOpt)
      ? yield* remoteAgentStoreOpt.value.list.pipe(
          Effect.orElseSucceed((): ReadonlyArray<RemoteAgentRecord> => []),
        )
      : [];
    const linkedWaitCounts = yield* readLinkedCapacityWaitCountsByMachine(sql, remoteAgents);

    const agentMachines = Option.getOrUndefined(agentMachinesOpt);
    const [localMachine, peerMachines] = yield* Effect.all(
      [
        collectLocalMachine(nowMs),
        agentMachines && configuredMachines.length > 0
          ? Effect.forEach(
              configuredMachines,
              ([machineId, config]) =>
                collectPeerMachine(
                  agentMachines,
                  machineId,
                  config,
                  linkedWaitCounts.get(machineId) ?? 0,
                  fresh,
                  nowMs,
                ),
              { concurrency: "unbounded" },
            )
          : Effect.succeed([] as FleetMachineResources[]),
      ],
      { concurrency: "unbounded" },
    );

    return {
      sampledAt: DateTime.toEpochMillis(yield* DateTime.now),
      machines: [localMachine, ...peerMachines],
    } satisfies FleetResourcesSnapshot;
  });

  // Server-wide cache coalesces concurrent polls from web, desktop, and mobile clients.
  const cache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "fleet") => {
      const fresh = forceFreshNext;
      forceFreshNext = false;
      return collectFleet(fresh);
    },
    timeToLive: FLEET_RESOURCES_CACHE_TTL,
  });

  return FleetResources.of({
    read: (input) =>
      Effect.gen(function* () {
        if (input?.fresh === true) {
          forceFreshNext = true;
          yield* Cache.invalidate(cache, "fleet");
        }
        return yield* Cache.get(cache, "fleet");
      }),
  });
});

export const layer = Layer.effect(FleetResources, make());
