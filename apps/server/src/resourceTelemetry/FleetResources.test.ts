import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type HostResourcesSnapshot,
  LOCAL_AGENT_MACHINE,
  type OrchestrationShellSnapshot,
  type ServerSettings,
} from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { PeerError } from "../agentMachines/AgentMachineClient.ts";
import {
  AgentMachines,
  type AgentMachinesShape,
  type MachineHealth,
} from "../agentMachines/AgentMachines.ts";
import { RemoteAgentStore, type RemoteAgentRecord } from "../agentMachines/RemoteAgentStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as FleetResources from "./FleetResources.ts";
import * as HostResources from "./HostResources.ts";
import { readLocalCapacityWaits } from "./capacityWaits.ts";

const LOCAL_RESOURCES: HostResourcesSnapshot = {
  sampledAt: 1_700_000_000_000,
  cpuUtilization: 0.35,
  cpuCount: 10,
  availableMemoryBytes: 12 * 1024 ** 3,
  totalMemoryBytes: 32 * 1024 ** 3,
  platform: "darwin",
  arch: "arm64",
  diskTotalBytes: 500_000_000_000,
  diskAvailableBytes: 200_000_000_000,
  diskUsedPercent: 60,
  diskMount: "/",
};

function makeShell(
  options: {
    readonly projects?: OrchestrationShellSnapshot["projects"];
    readonly threads?: OrchestrationShellSnapshot["threads"];
  } = {},
): OrchestrationShellSnapshot {
  return {
    snapshotSequence: 1,
    projects: options.projects ?? [],
    threads: options.threads ?? [],
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as unknown as OrchestrationShellSnapshot;
}

function makeRunningThread(id: string, projectId: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    projectId,
    title: `Thread ${id}`,
    archivedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    latestTurn: { turnId: "turn-1", state: "running", completedAt: null },
    session: { status: "running", activeTurnId: "turn-1" },
    ...overrides,
  };
}

describe("FleetResources", () => {
  it("counts only active native running agents and excludes coordinators, mirrors, and idle threads", () => {
    const shell = makeShell({
      projects: [
        {
          id: "proj-1",
          title: "Control Plane",
          assistant: { coordinatorThreadId: "coord-1", retiredAt: null },
          remoteAgents: [{ threadId: "mirror-1" }],
        } as unknown as OrchestrationShellSnapshot["projects"][number],
        {
          id: "proj-retired",
          title: "Retired",
          assistant: { coordinatorThreadId: "coord-2", retiredAt: "2026-01-01T00:00:00.000Z" },
        } as unknown as OrchestrationShellSnapshot["projects"][number],
      ],
      threads: [
        makeRunningThread("native-1", "proj-1"),
        makeRunningThread("missing", "unknown"),
        makeRunningThread("coord-1", "proj-1"),
        makeRunningThread("mirror-1", "proj-1"),
        makeRunningThread("retired-1", "proj-retired"),
        makeRunningThread("approval-1", "proj-1", { hasPendingApprovals: true }),
        makeRunningThread("completed-1", "proj-1", {
          latestTurn: {
            turnId: "turn-1",
            state: "completed",
            completedAt: "2026-01-01T00:00:01.000Z",
          },
        }),
      ] as unknown as OrchestrationShellSnapshot["threads"],
    });

    expect(FleetResources.countNativeRunningAgents(shell)).toBe(1);
    const linux = { ...LOCAL_RESOURCES, platform: "linux", memoryHeadroomBytes: 1024 };
    const [agent] = FleetResources.withAgentUsage(linux, shell).agentUsage ?? [];
    expect(agent).toEqual({
      threadId: "native-1",
      title: "Thread native-1",
      cpuMillicores: null,
      peakCpuMillicores: null,
      memoryBytes: null,
      peakMemoryBytes: null,
    });
    expect(
      FleetResources.withAgentUsage(
        {
          ...linux,
          agentUsage: [
            { ...agent!, memoryBytes: 100 },
            { ...agent!, threadId: "mirror-1" },
          ],
        },
        shell,
      ).agentUsage,
    ).toEqual([{ ...agent!, memoryBytes: 100 }]);
    expect(FleetResources.withAgentUsage(LOCAL_RESOURCES, shell)).toBe(LOCAL_RESOURCES);
  });

  it.effect("reads local-only fleet with honest runningAgents and local capacityWaits", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO manager_phases (
          request_id, project_id, manager_id, coordinator_id, assignment_id, phase_id,
          decision_id, destination_id, action, results_json, approved_sequence,
          blocker, source_json, accepted
        ) VALUES
          ('phase-1', 'proj-1', 'm1', 'c1', 'asg-1', 'p1', 'd1', 'local', 'spawn', '[]', 1, 'Not enough memory on Office-1', '{}', 0),
          ('phase-2', 'proj-2', 'm1', 'c1', 'asg-2', 'p2', 'd2', 'local', 'spawn', '[]', 2, 'Memory pressure on Office-1', '{}', 0),
          ('phase-3', 'proj-2', 'm1', 'c1', 'asg-3', 'p3', 'd3', 'local', 'spawn', '[]', 3, 'Waiting for review', '{}', 0)
      `;

      // Verify waitProjects filtering too.
      const filteredWaits = yield* readLocalCapacityWaits(sql, ["proj-1"]);
      expect(filteredWaits).toHaveLength(1);
      expect(filteredWaits[0]?.projectId).toBe("proj-1");
      expect(yield* readLocalCapacityWaits(sql, [])).toEqual([]);

      const fleet = yield* FleetResources.make().pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostResources.HostResources, { read: Effect.succeed(LOCAL_RESOURCES) }),
            Layer.mock(ServerEnvironment)({
              getDescriptor: Effect.succeed({
                environmentId: EnvironmentId.make("env-local"),
                label: "Mac Mini",
                platform: { os: "darwin", arch: "arm64" },
                serverVersion: "1.0.0",
                capabilities: { terminalPanel: true },
              } as unknown as ExecutionEnvironmentDescriptor),
            }),
            Layer.mock(ServerSettingsService)({
              getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
            }),
            Layer.mock(ProjectionSnapshotQuery)({
              getShellSnapshot: () =>
                Effect.succeed(
                  makeShell({
                    projects: [
                      {
                        id: "proj-1",
                        title: "Control Plane",
                      } as unknown as OrchestrationShellSnapshot["projects"][number],
                    ],
                    threads: [
                      makeRunningThread("worker-1", "proj-1"),
                      makeRunningThread("worker-2", "proj-1"),
                    ] as unknown as OrchestrationShellSnapshot["threads"],
                  }),
                ),
            }),
          ),
        ),
      );

      const snapshot = yield* fleet.read();
      expect(snapshot.machines).toHaveLength(1);
      const local = snapshot.machines[0]!;
      expect(local.id).toBe(LOCAL_AGENT_MACHINE);
      expect(local.environmentId).toBe("env-local");
      expect(local.label).toBe("Mac Mini");
      expect(local.isLocal).toBe(true);
      expect(local.status).toBe("connected");
      expect(local.resourcesStale).toBe(false);
      expect(local.runningAgents).toBe(2);
      expect(local.waitingAgents).toBe(2);
      expect(local.resources?.capacityWaits).toHaveLength(2);
      expect(local.resources?.diskUsedPercent).toBe(60);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
  );

  it.effect(
    "aggregates multi-machine fleet, caches 3s, bypasses on fresh, retains stale fallback on disconnect, and prunes unlinked peers",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO manager_phases (
            request_id, project_id, manager_id, coordinator_id, assignment_id, phase_id,
            decision_id, destination_id, action, results_json, approved_sequence,
            next_worker_id, linked_grant, linked_route, linked_sent, blocker, source_json, accepted
          ) VALUES
            (
              'linked-1', 'proj-1', 'm1', 'c1', 'asg-1', 'p1',
              'd1', 'env-office-1', 'spawn', '[]', 1,
              'local-thread-1',
              '{"destinationId":"env-office-1","alternateDestinationIds":[]}',
              '{"machineId":"env-office-1"}', 2, 'Not enough memory on Office-1', '{}', 0
            ),
            (
              'linked-2', 'proj-1', 'm1', 'c1', 'asg-2', 'p2',
              'd2', 'env-office-1', 'spawn', '[]', 2,
              'local-thread-2',
              '{"destinationId":"env-office-1","alternateDestinationIds":[]}',
              NULL, 0, 'Waiting for fresh eligible linked capacity', '{}', 0
            )
        `;

        let officeOnline = true;
        let legacyStalled = false;
        let officeHealth: MachineHealth = {
          status: "connected",
          detail: null,
          lastSeenAt: "2026-01-01T00:00:05.000Z",
        };
        let settings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          agentPlacement: {
            ...DEFAULT_SERVER_SETTINGS.agentPlacement,
            machines: {
              "env-office-1": {
                label: "Office-1",
                baseUrl: "http://office-1.test",
                enabled: true,
                preference: 50,
              },
              "env-legacy": {
                label: "Legacy-Box",
                baseUrl: "http://legacy.test",
                enabled: true,
                preference: 50,
              },
            },
          },
        };

        const peerCalls = yield* Ref.make<Array<{ id: string; fresh: boolean | undefined }>>([]);

        const officeResources: HostResourcesSnapshot = {
          sampledAt: 0,
          cpuUtilization: 0.72,
          cpuCount: 16,
          availableMemoryBytes: 8 * 1024 ** 3,
          totalMemoryBytes: 32 * 1024 ** 3,
          platform: "linux",
          arch: "x64",
          diskTotalBytes: 1_000_000_000_000,
          diskAvailableBytes: 250_000_000_000,
          diskUsedPercent: 75,
          diskMount: "/home",
          capacityWaits: [
            {
              projectId: "peer-proj-1",
              assignmentId: "peer-asg-1",
              phaseId: "peer-p1",
              measurement: "Not enough memory on Office-1",
            },
          ],
        };

        // Older peer that does not emit disk or platform fields yet.
        const legacyResources: HostResourcesSnapshot = {
          sampledAt: 0,
          cpuUtilization: 0.15,
          cpuCount: 4,
          availableMemoryBytes: 6 * 1024 ** 3,
          totalMemoryBytes: 8 * 1024 ** 3,
        };

        const remoteRecords: ReadonlyArray<RemoteAgentRecord> = [
          {
            threadId: "local-thread-1",
            machineId: "env-office-1",
            state: "open",
            queuedSends: [{ capacityDeferred: true }],
          } as unknown as RemoteAgentRecord,
        ];

        const agentMachinesMock: Partial<AgentMachinesShape> = {
          peerHostResources: (machineId, options) =>
            Ref.update(peerCalls, (calls) => [
              ...calls,
              { id: machineId, fresh: options?.fresh },
            ]).pipe(
              Effect.flatMap(() => {
                if (machineId === "env-office-1") {
                  return officeOnline
                    ? Effect.succeed(officeResources)
                    : Effect.fail(
                        new PeerError({
                          kind: "unreachable",
                          detail: "Could not reach Office-1.",
                        }),
                      );
                }
                return legacyStalled ? Effect.never : Effect.succeed(legacyResources);
              }),
            ),
          shell: (machineId) => {
            if (machineId === "env-office-1") {
              return officeOnline
                ? Effect.succeed(
                    makeShell({
                      projects: [
                        {
                          id: "peer-proj-1",
                          title: "Control Plane",
                        } as unknown as OrchestrationShellSnapshot["projects"][number],
                      ],
                      threads: [
                        makeRunningThread("peer-w1", "peer-proj-1"),
                        makeRunningThread("peer-w2", "peer-proj-1"),
                        makeRunningThread("peer-w3", "peer-proj-1"),
                      ] as unknown as OrchestrationShellSnapshot["threads"],
                    }),
                  )
                : Effect.fail(
                    new PeerError({
                      kind: "unreachable",
                      detail: "Could not reach Office-1.",
                    }),
                  );
            }
            return legacyStalled ? Effect.never : Effect.succeed(makeShell());
          },
          healthOf: (machineId) =>
            Effect.succeed(
              machineId === "env-office-1"
                ? officeHealth
                : {
                    status: "connected",
                    detail: null,
                    lastSeenAt: "2026-01-01T00:00:05.000Z",
                  },
            ),
        };

        const fleet = yield* FleetResources.make().pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(HostResources.HostResources, { read: Effect.succeed(LOCAL_RESOURCES) }),
              Layer.mock(ServerEnvironment)({
                getDescriptor: Effect.succeed({
                  environmentId: EnvironmentId.make("env-local"),
                  label: "Mac Mini",
                  platform: { os: "darwin", arch: "arm64" },
                  serverVersion: "1.0.0",
                  capabilities: { terminalPanel: true },
                } as unknown as ExecutionEnvironmentDescriptor),
              }),
              Layer.mock(ServerSettingsService)({
                getSettings: Effect.sync(() => settings),
              }),
              Layer.mock(ProjectionSnapshotQuery)({
                getShellSnapshot: () => Effect.succeed(makeShell()),
              }),
              Layer.mock(AgentMachines)(agentMachinesMock),
              Layer.mock(RemoteAgentStore)({
                list: Effect.succeed(remoteRecords),
              }),
            ),
          ),
        );

        const first = yield* fleet.read();
        expect(first.machines.map((m) => m.id)).toEqual([
          LOCAL_AGENT_MACHINE,
          "env-office-1",
          "env-legacy",
        ]);

        const office = first.machines.find((m) => m.id === "env-office-1")!;
        expect(office.status).toBe("connected");
        expect(office.resourcesStale).toBe(false);
        expect(office.runningAgents).toBe(3);
        // 1 native peer wait + 1 RemoteAgentStore queuedSend (deduped with linked-1). The unassigned phase is ambiguous.
        expect(office.waitingAgents).toBe(2);
        expect(office.resources?.diskMount).toBe("/home");

        const legacy = first.machines.find((m) => m.id === "env-legacy")!;
        expect(legacy.status).toBe("connected");
        expect(legacy.resources?.diskTotalBytes).toBeUndefined();
        expect(legacy.resources?.cpuCount).toBe(4);

        // Cached within 3s TTL: second read must not re-poll peers.
        const second = yield* fleet.read();
        expect(second).toEqual(first);
        expect(yield* Ref.get(peerCalls)).toHaveLength(2);

        // Office-1 goes offline; fresh read bypasses cache and falls back to last-known resources with resourcesStale=true.
        officeOnline = false;
        officeHealth = {
          status: "offline",
          detail: "Could not reach Office-1.",
          lastSeenAt: "2026-01-01T00:00:05.000Z",
        };
        const afterDisconnect = yield* fleet.read({ fresh: true });
        const offlineOffice = afterDisconnect.machines.find((m) => m.id === "env-office-1")!;
        expect(offlineOffice.status).toBe("offline");
        expect(offlineOffice.resourcesStale).toBe(true);
        expect(offlineOffice.resources?.cpuCount).toBe(16);
        expect(offlineOffice.lastSeenAt).toBe("2026-01-01T00:00:05.000Z");
        expect(offlineOffice.runningAgents).toBeNull();
        // Home-side linked waits still count even while the peer is offline.
        expect(offlineOffice.waitingAgents).toBe(1);

        const callsAfterFresh = yield* Ref.get(peerCalls);
        expect(callsAfterFresh).toHaveLength(4);
        expect(callsAfterFresh[2]?.fresh).toBe(true);

        yield* TestClock.adjust("61 seconds");
        const stale = yield* fleet.read();
        expect(stale.machines.find((m) => m.id === "env-legacy")?.resourcesStale).toBe(true);

        legacyStalled = true;
        const pending = yield* Effect.forkChild(fleet.read({ fresh: true }));
        yield* TestClock.adjust("3 seconds");
        const timedOut = yield* Fiber.join(pending);
        expect(timedOut.machines[0]?.isLocal).toBe(true);
        expect(timedOut.machines.find((m) => m.id === "env-legacy")).toMatchObject({
          status: "offline",
          resourcesStale: true,
          runningAgents: null,
        });

        // Unlinking Legacy-Box prunes it cleanly after cache expires.
        settings = {
          ...settings,
          agentPlacement: {
            ...settings.agentPlacement,
            machines: {
              "env-office-1": settings.agentPlacement.machines["env-office-1"]!,
            },
          },
        };
        yield* TestClock.adjust("4 seconds");
        const afterUnlink = yield* fleet.read();
        expect(afterUnlink.machines.map((m) => m.id)).toEqual([
          LOCAL_AGENT_MACHINE,
          "env-office-1",
        ]);
      }).pipe(Effect.provide(SqlitePersistenceMemory)),
  );

  /** One linked machine whose two reads end as given. Returns its row, read again after a first good one. */
  const rowAfter = (options: {
    readonly resources: PeerError["kind"] | "silent";
    readonly shell: PeerError["kind"] | "silent";
    readonly health?: Partial<MachineHealth>;
    /** What the health still said when the two reads began. */
    readonly healthBefore?: Partial<MachineHealth>;
    readonly seenAgoMs?: number;
    readonly agent?: Partial<RemoteAgentRecord> | null;
    readonly neverRead?: boolean;
  }) =>
    Effect.gen(function* () {
      let failing = options.neverRead === true;
      const read = <A>(kind: PeerError["kind"] | "silent", value: A) =>
        Effect.suspend(() =>
          !failing
            ? Effect.succeed(value)
            : kind === "silent"
              ? Effect.never
              : Effect.fail(new PeerError({ kind, detail: `Made-up ${kind}.` })),
        );
      const health: MachineHealth = {
        status: "connected",
        detail: null,
        // The reads take 3 seconds, and the first one was at 60 seconds.
        lastSeenAt: DateTime.formatIso(DateTime.makeUnsafe(63_000 - (options.seenAgoMs ?? 0))),
        ...options.health,
      };
      const agents =
        options.agent === null ? [] : [{ machineId: "slow", state: "open", ...options.agent }];
      const fleet = yield* FleetResources.make().pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostResources.HostResources, { read: Effect.succeed(LOCAL_RESOURCES) }),
            Layer.mock(ServerEnvironment)({
              getDescriptor: Effect.succeed({
                environmentId: EnvironmentId.make("env-local"),
                label: "Home",
              } as unknown as ExecutionEnvironmentDescriptor),
            }),
            Layer.mock(ServerSettingsService)({
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                agentPlacement: {
                  ...DEFAULT_SERVER_SETTINGS.agentPlacement,
                  machines: {
                    slow: {
                      label: "Slow",
                      baseUrl: "http://slow.test",
                      enabled: true,
                      preference: 50,
                    },
                  },
                },
              }),
            }),
            Layer.mock(ProjectionSnapshotQuery)({
              getShellSnapshot: () => Effect.succeed(makeShell()),
            }),
            Layer.mock(AgentMachines)({
              peerHostResources: () =>
                read(options.resources, { ...LOCAL_RESOURCES, sampledAt: 60_000 }),
              shell: () => read(options.shell, makeShell()),
              // It changes one second into the reads.
              healthOf: () =>
                Effect.map(DateTime.now, (now) =>
                  DateTime.toEpochMillis(now) < 61_000
                    ? { ...health, ...options.healthBefore }
                    : health,
                ),
            }),
            Layer.mock(RemoteAgentStore)({
              list: Effect.succeed(
                agents.map((agent) => ({ threadId: "agent", queuedSends: [], ...agent }) as never),
              ),
            }),
          ),
        ),
      );
      yield* TestClock.setTime(60_000);
      if (!failing) expect((yield* fleet.read()).machines[1]?.resourcesStale).toBe(false);
      failing = true;
      const pending = yield* Effect.forkChild(fleet.read({ fresh: true }));
      // Never longer than the limit of one read.
      yield* TestClock.adjust("3 seconds");
      return { row: (yield* Fiber.join(pending)).machines[1]!, health };
    }).pipe(Effect.provide(SqlitePersistenceMemory));

  const silent = { resources: "silent", shell: "silent" } as const;

  it.effect("shows a slow machine as connected with its last figures marked stale", () =>
    Effect.gen(function* () {
      for (const state of ["open", "pending"] as const) {
        const { row, health } = yield* rowAfter({ ...silent, seenAgoMs: 25_000, agent: { state } });
        expect(row).toMatchObject({
          status: "connected",
          resourcesStale: true,
          runningAgents: null,
          lastSeenAt: health.lastSeenAt,
        });
        expect(row.resources?.cpuCount).toBe(LOCAL_RESOURCES.cpuCount);
      }
      // The client's own time limit ends a read the same way.
      const own = yield* rowAfter({
        resources: "timeout",
        shell: "timeout",
        seenAgoMs: 3_000,
      });
      expect(own.row.status).toBe("connected");
      const unread = yield* rowAfter({ ...silent, neverRead: true });
      expect(unread.row).toMatchObject({
        status: "connected",
        resources: null,
        resourcesStale: false,
        runningAgents: null,
      });
    }),
  );

  it.effect("shows a silent machine as offline when nothing recent says it is up", () =>
    Effect.gen(function* () {
      const cases: Array<[string, Omit<Parameters<typeof rowAfter>[0], "resources" | "shell">]> = [
        ["no agent there", { agent: null }],
        ["agent settled", { agent: { state: "settled" } }],
        ["agent on another machine", { agent: { machineId: "other" } }],
        ["last answer too old", { seenAgoMs: 25_001 }],
        ["home clock set back", { seenAgoMs: -1 }],
        ["never answered", { health: { lastSeenAt: null } }],
        ["health not known", { health: { status: "unknown" } }],
        ["agent poll missed it", { health: { status: "offline" } }],
      ];
      for (const [name, options] of cases)
        expect((yield* rowAfter({ ...silent, ...options })).row.status, name).toBe("offline");
    }),
  );

  it.effect("judges a silent machine by its health after the reads, not before them", () =>
    Effect.gen(function* () {
      const missed = yield* rowAfter({
        ...silent,
        seenAgoMs: 3_000,
        healthBefore: { status: "connected" },
        health: { status: "offline" },
      });
      expect(missed.row.status, "missed during the reads").toBe("offline");
      const answered = yield* rowAfter({
        ...silent,
        seenAgoMs: 2_000,
        healthBefore: { lastSeenAt: DateTime.formatIso(DateTime.makeUnsafe(30_000)) },
      });
      expect(answered.row.status, "answered during the reads").toBe("connected");
    }),
  );

  it.effect("forgives nothing but a timeout of both reads", () =>
    Effect.gen(function* () {
      for (const [kind, status] of [
        ["unreachable", "offline"],
        ["rejected", "offline"],
        ["unauthorized", "needs-relink"],
        ["incompatible", "incompatible"],
        ["wrong-environment", "wrong-environment"],
      ] as const) {
        expect((yield* rowAfter({ resources: kind, shell: kind })).row.status, kind).toBe(status);
        expect((yield* rowAfter({ resources: kind, shell: "silent" })).row.status, kind).toBe(
          status,
        );
        expect((yield* rowAfter({ resources: "silent", shell: kind })).row.status, kind).toBe(
          "offline",
        );
      }
      const relink = yield* rowAfter({ ...silent, health: { status: "needs-relink" } });
      expect(relink.row.status).toBe("needs-relink");
    }),
  );
});
