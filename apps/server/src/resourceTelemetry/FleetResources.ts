import {
  DEFAULT_SERVER_SETTINGS,
  type AgentMachineStatusKind,
  type FleetMachineResources,
  type FleetResourcesInput,
  type FleetResourcesSnapshot,
  type HostResourcesSnapshot,
  LOCAL_AGENT_MACHINE,
  type OrchestrationShellSnapshot,
} from "@cp/contracts";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { nativeRunningThreads } from "../agentMachines/nativeActivity.ts";
import { freshPeerResources, PeerError } from "../agentMachines/AgentMachineClient.ts";
import { AgentMachines, type AgentMachinesShape } from "../agentMachines/AgentMachines.ts";
import { RemoteAgentStore, type RemoteAgentRecord } from "../agentMachines/RemoteAgentStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as HostResources from "./HostResources.ts";
import { readLinkedCapacityWaitCountsByMachine, readLocalCapacityWaits } from "./capacityWaits.ts";

export const FLEET_RESOURCES_CACHE_TTL = "500 millis" as const;

/**
 * How long a whole answer to the agent poll vouches for a machine whose reads here time out.
 * That poll takes up to 15 seconds on a slow link and starts again a few seconds later.
 */
const SEEN_RECENTLY_MS = 25_000;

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
  return Array.from(nativeRunningThreads(snapshot)).length;
}

// A shared service cgroup cannot identify an individual agent. Never
// apportion host usage or attach an old counter to a different thread.
export function withAgentUsage(
  resources: HostResourcesSnapshot,
  shell: OrchestrationShellSnapshot,
) {
  if (resources.platform !== "linux" || resources.memoryHeadroomBytes === undefined)
    return resources;
  const measured = new Map(resources.agentUsage?.map((row) => [row.threadId, row]));
  const agentUsage = Array.from(nativeRunningThreads(shell), (thread) => ({
    ...(measured.get(thread.id) ?? {
      threadId: thread.id,
      cpuMillicores: null,
      peakCpuMillicores: null,
      memoryBytes: null,
      peakMemoryBytes: null,
    }),
    ...(thread.title.trim() ? { title: thread.title.trim() } : {}),
  }));
  return { ...resources, agentUsage };
}

function readPeer<A>(request: Effect.Effect<A, PeerError>) {
  return Effect.exit(
    request.pipe(
      Effect.timeoutOrElse({
        duration: "3 seconds",
        orElse: () =>
          Effect.fail(new PeerError({ kind: "timeout", detail: "Machine telemetry timed out." })),
      }),
    ),
  );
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
        resources: localShell ? withAgentUsage(resources, localShell) : resources,
        resourcesStale: false,
        lastSeenAt,
        runningAgents: localShell ? countNativeRunningAgents(localShell) : null,
        waitingAgents: localWaits.length,
      };
    });

  const collectPeerMachine = (
    agentMachines: AgentMachinesShape,
    machineId: string,
    config: { readonly label: string; readonly enabled: boolean },
    linkedWaitCount: number,
    /** An agent runs there, so the agent poll notices when the machine goes away. */
    hasAgents: boolean,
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
        [
          readPeer(fetchResources),
          readPeer(agentMachines.shell(machineId, { fresh, telemetry: true })),
        ],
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
        const receivedAt = DateTime.toEpochMillis(yield* DateTime.now);
        resourcesStale = freshPeerResources(resources, receivedAt) === undefined;
        if (!resourcesStale) {
          lastPeerResources.set(machineId, resources);
          nativePeerWaits = resources.capacityWaits?.length ?? 0;
        }
      } else {
        const cached = lastPeerResources.get(machineId);
        if (cached !== undefined) {
          resources = cached;
          resourcesStale = true;
        }
      }

      const reachable = resourcesOk || shellOk;
      // The reads here have a short limit and do not update the health. A machine that is
      // only slow keeps answering the agent poll. Old health says nothing about now.
      // An answer from the future means this clock was set back, so its age is not known.
      const seenAgoMs =
        health.lastSeenAt === null
          ? null
          : DateTime.toEpochMillis(yield* DateTime.now) - Date.parse(health.lastSeenAt);
      const slow =
        resourcesErr?.kind === "timeout" &&
        shellErr?.kind === "timeout" &&
        hasAgents &&
        health.status === "connected" &&
        seenAgoMs !== null &&
        seenAgoMs >= 0 &&
        seenAgoMs <= SEEN_RECENTLY_MS;
      let status: AgentMachineStatusKind;
      let statusDetail: string | null;

      if (reachable || slow) {
        status = "connected";
        statusDetail = resourcesOk ? null : (resourcesErr?.detail ?? null);
      } else {
        status =
          health.status !== "unknown" && health.status !== "connected"
            ? health.status
            : statusFromPeerError(resourcesErr ?? shellErr);
        statusDetail = health.detail ?? resourcesErr?.detail ?? shellErr?.detail ?? null;
      }

      const runningAgents = shellOk ? countNativeRunningAgents(shellExit.value) : null;
      const lastSeenAt = reachable
        ? DateTime.formatIso(DateTime.makeUnsafe(nowMs))
        : health.lastSeenAt;

      return {
        id: machineId,
        environmentId: machineId,
        label: config.label,
        isLocal: false,
        enabled: config.enabled,
        status,
        statusDetail,
        resources:
          resources && shellOk && !resourcesStale
            ? withAgentUsage(resources, shellExit.value)
            : resources,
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
    const machinesWithAgents = new Set(
      remoteAgents
        .filter((agent) => agent.state === "open" || agent.state === "pending")
        .map((agent) => agent.machineId),
    );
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
                  machinesWithAgents.has(machineId),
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
