import phaseTable from "../persistence/Migrations/074_AgentPhaseDemand.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, OrchestrationEvent } from "@t3tools/contracts";
import { HostProcessEnvironment, HostProcessHostname } from "@t3tools/shared/hostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { layerTest } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import createAdmission from "../persistence/Migrations/066_AgentAdmission.ts";
import { BackgroundCapacity, makeAdmission } from "./admission.ts";
import {
  CapacityPublications,
  RefillTicket,
  CPU_SHORTAGE,
  MEMORY_SHORTAGE,
  capacityWake,
  makeCapacityPublications,
} from "./admissionRefill.ts";
import { sampleCapacity } from "./backgroundCapacity.ts";
import { DestinationController, initialDemand } from "./onDemandCapacity.ts";

const decodeEvent = Schema.decodeEffect(OrchestrationEvent);
const units = (count: number) => ({
  bytes: initialDemand.bytes * count,
  millicores: initialDemand.millicores * count,
});
const fixture = Effect.gen(function* () {
  yield* TestClock.setTime(10000);
  const sql = yield* SqlClient.SqlClient;
  yield* createAdmission;
  yield* phaseTable;
  yield* sql`CREATE TABLE manager_phases(request_id,next_worker_id,source_json)`;
  yield* sql`CREATE TABLE projection_threads(thread_id,project_id)`;
  yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind,stream_id,event_type,metadata_json,payload_json)`;
  for (const id of ["alpha", "beta"])
    yield* sql`INSERT INTO orchestration_events(aggregate_kind,stream_id,event_type,metadata_json) VALUES('thread',${id},'thread.created','{"agentExecutionRole":"manager"}')`;
  const host = { generation: 1, state: "admit", stale: false, available: units(5) };
  const probes = { background: 0, synchronous: 0 };
  const publications = yield* makeCapacityPublications;
  const read = Effect.map(Clock.currentTimeMillis, (now) => {
    const sampledAt = host.stale ? now - 7000 : now;
    return JSON.stringify({
      environmentId: "office",
      machine: "synthetic",
      execution: { worker: true, manager: true, standing: false },
      boot: "boot",
      generation: String(host.generation),
      state: host.state,
      available: host.available,
      sampledAt,
      expiresAt: sampledAt + 5000,
    });
  });
  const cached = yield* sampleCapacity(
    Effect.suspend(() => {
      probes.background++;
      return read;
    }),
    Effect.sync(() => String(host.generation)),
  ).pipe(Effect.provideService(CapacityPublications, publications));
  yield* TestClock.adjust(1);
  const admission = yield* makeAdmission.pipe(
    Effect.provideService(BackgroundCapacity, cached),
    Effect.provideService(CapacityPublications, publications),
    Effect.provideService(DestinationController, () =>
      Effect.suspend(() => {
        probes.synchronous++;
        return read;
      }),
    ),
  );
  const start = (id: string, project = id, count = 1, request = id, homeId?: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const check = yield* admission.reserve(
          project,
          id,
          request,
          count === 1 ? undefined : { ...units(count), workload: "suite" },
          undefined,
          homeId,
        );
        if (typeof check === "string") return yield* Effect.fail(check);
        const refusal = yield* check(() => {});
        if (refusal) return yield* Effect.fail(refusal);
      }),
    );
  const claims = sql<{
    thread_id: string;
    peak_bytes: number;
  }>`SELECT thread_id,peak_bytes FROM agent_admission ORDER BY thread_id`;
  const session = (threadId: string, status: "running" | "idle") =>
    Effect.gen(function* () {
      const occurredAt = "2026-12-18T00:00:00.000Z";
      const event = yield* decodeEvent({
        sequence: 1,
        eventId: status,
        aggregateKind: "thread",
        aggregateId: threadId,
        type: "thread.session-set",
        occurredAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId,
          session: {
            threadId,
            status,
            providerName: null,
            lastError: null,
            activeTurnId: status === "running" ? "turn" : null,
            updatedAt: occurredAt,
          },
        },
      });
      if (yield* admission.reconcile(event)) yield* admission.refill.notify;
    });
  const park = Effect.fnUntraced(function* (id: string, count: number, reason: string) {
    const failures: string[] = [];
    const fiber = yield* admission.refill
      .retry(start(id, id, count), (error) => {
        if (typeof error !== "string") return false;
        failures.push(error);
        return capacityWake(error) ?? false;
      })
      .pipe(Effect.forkChild);
    yield* TestClock.adjust(1);
    expect(failures[0]).toBe(reason);
    return { fiber, failures };
  });
  return { start, claims, session, host, probes, park, admission };
});

const check = (
  name: string,
  run: (f: Effect.Success<typeof fixture>) => Effect.Effect<void, unknown>,
) =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      yield* Effect.flatMap(fixture, run).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeSqliteClient.layer({ filename: root + "/synthetic.sqlite" }),
            layerTest(".", root),
            Layer.mock(ServerEnvironment)({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("office")),
            }),
            Layer.succeed(HostProcessEnvironment, {}),
            Layer.succeed(HostProcessHostname, "fixture.invalid"),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

check(
  "shares a warm sample across managers and reconciles a lost admission reply before startup",
  ({ start, claims, session, probes }) =>
    Effect.gen(function* () {
      const begin = performance.now();
      yield* Effect.all([start("alpha"), start("beta")], { concurrency: "unbounded" });
      const admitted = performance.now();
      expect((yield* claims).map((c) => c.thread_id)).toEqual(["alpha", "beta"]);
      yield* start("alpha");
      expect(yield* start("beta", "beta", 1, "different").pipe(Effect.flip)).toContain("drained");
      expect(yield* claims).toHaveLength(2);
      expect(probes).toEqual({ background: 1, synchronous: 0 });
      const launch = performance.now();
      yield* session("alpha", "running");
      yield* session("beta", "running");
      yield* Effect.logInfo(
        JSON.stringify({
          batchAdmissionMs: admitted - begin,
          syntheticRunningReceiptsMs: performance.now() - launch,
          probes,
        }),
      );
    }),
);

for (const burst of ["Windows", "CPU", "disk"] as const)
  check(
    "automatically reconsiders a " + burst + " refusal on fresh telemetry",
    ({ host, park, claims, probes }) =>
      Effect.gen(function* () {
        host.generation++;
        host.stale = burst === "Windows";
        if (burst === "CPU") host.available.millicores = 0;
        if (burst === "disk") host.state = "unsafe";
        const { fiber } = yield* park(
          "alpha",
          1,
          burst === "Windows"
            ? "stale capacity decision"
            : burst === "CPU"
              ? CPU_SHORTAGE
              : "capacity controller: unsafe",
        );
        expect(yield* claims).toHaveLength(0);
        host.generation++;
        host.stale = false;
        host.state = "admit";
        host.available = units(5);
        yield* TestClock.adjust(999);
        yield* Fiber.join(fiber);
        expect(yield* claims).toHaveLength(1);
        expect(probes.background).toBe(2);
      }),
  );

check(
  "refills a large phase on drain while smaller independent work fits",
  ({ start, host, session, claims, park }) =>
    Effect.gen(function* () {
      host.available = units(4);
      host.generation++;
      yield* start("alpha");
      yield* session("alpha", "running");
      yield* start("beta");
      const { fiber } = yield* park("suite", 3, MEMORY_SHORTAGE);
      yield* start("small");
      expect(yield* claims).toHaveLength(3);
      yield* session("alpha", "idle");
      yield* session("beta", "running");
      yield* session("beta", "idle");
      yield* Fiber.join(fiber);
      expect(yield* claims).toEqual([
        { thread_id: "small", peak_bytes: initialDemand.bytes },
        { thread_id: "suite", peak_bytes: units(3).bytes },
      ]);
      yield* session("suite", "running");
      yield* session("suite", "idle");
      yield* start("review", "suite");
      expect((yield* claims).map((c) => c.peak_bytes)).toEqual([
        initialDemand.bytes,
        initialDemand.bytes,
      ]);
    }),
);

check("Stop removes a parked launch before telemetry recovers", ({ host, park, claims, start }) =>
  Effect.gen(function* () {
    host.generation++;
    host.state = "unsafe";
    const { fiber, failures } = yield* park("alpha", 1, "capacity controller: unsafe");
    yield* Fiber.interrupt(fiber);
    host.state = "admit";
    host.generation++;
    yield* TestClock.adjust(2000);
    yield* start("beta");
    expect(failures).toHaveLength(1);
    expect((yield* claims).map((c) => c.thread_id)).toEqual(["beta"]);
  }),
);

check(
  "a simultaneous heavy phase and two managers cannot overbook a shared host",
  ({ host, start, claims }) =>
    Effect.gen(function* () {
      host.generation++;
      host.available = units(3);
      const batch = yield* Effect.all(
        [start("alpha"), start("suite", "other", 2), start("beta")].map((work) =>
          Effect.result(work),
        ),
        { concurrency: "unbounded" },
      );
      expect(batch.filter((r) => r._tag === "Success")).toHaveLength(2);
      expect(batch.find((r) => r._tag === "Failure")?.failure).toBe(MEMORY_SHORTAGE);
      const rows = yield* claims;
      expect(rows).toHaveLength(2);
      expect(rows.reduce((sum, r) => sum + r.peak_bytes, 0)).toBeLessThanOrEqual(
        host.available.bytes,
      );
    }),
);
check(
  "rechecks a bound phase by request ID and releases its priority when stopped",
  ({ host, start, admission, session, claims }) =>
    Effect.gen(function* () {
      host.available = units(3);
      host.generation++;
      yield* start("busy");
      const queue = admission.refill.drain;
      if (!queue) return yield* Effect.die("Missing admission queue");
      const inspect = (request: string) =>
        admission
          .inspect("approved", { ...units(3), workload: "suite" })
          .pipe(Effect.provideService(RefillTicket, queue.phase(request)));
      expect(yield* inspect("cancelled")).toEqual({ reason: MEMORY_SHORTAGE });
      expect(yield* start("other").pipe(Effect.flip)).toBe(MEMORY_SHORTAGE);
      queue.retain(new Set());
      yield* start("other");
      expect(yield* inspect("approved-request")).toEqual({ reason: MEMORY_SHORTAGE });
      for (const id of ["busy", "other"]) {
        yield* session(id, "running");
        yield* session(id, "idle");
      }
      expect(yield* start("other-manager").pipe(Effect.flip)).toBe(MEMORY_SHORTAGE);
      expect(yield* inspect("approved-request")).toHaveProperty("offer");
      yield* start("suite", "approved", 3, "approved-request");
      expect(yield* claims).toEqual([{ thread_id: "suite", peak_bytes: units(3).bytes }]);
    }),
);

check(
  "drains for the oldest suite despite six rolling one-unit arrivals",
  ({ host, start, session, park, claims }) =>
    Effect.gen(function* () {
      host.available = units(3);
      host.generation++;
      yield* start("one");
      yield* start("two");
      const { fiber } = yield* park("big", 3, MEMORY_SHORTAGE);
      const active = ["one", "two"];
      for (let i = 0; i < 6; i++) {
        const id = active.shift();
        if (id) {
          yield* session(id, "running");
          yield* session(id, "idle");
        }
        const next = "small" + i;
        const result = yield* Effect.result(start(next));
        if (result._tag === "Success") active.push(next);
        else expect(result.failure).toBe(MEMORY_SHORTAGE);
        yield* TestClock.adjust(1000);
      }
      expect(active).toEqual([]);
      yield* Fiber.join(fiber);
      expect(yield* claims).toEqual([{ thread_id: "big", peak_bytes: units(3).bytes }]);
    }),
);

check(
  "keeps an approved suite across refresh windows and frees its room on cancellation",
  ({ host, start, session, park, claims }) =>
    Effect.gen(function* () {
      host.available = units(3);
      host.generation++;
      yield* start("busy");
      const cancelled = yield* park("cancelled", 3, MEMORY_SHORTAGE);
      yield* TestClock.adjust("7 seconds");
      expect(yield* start("other").pipe(Effect.flip)).toBe(MEMORY_SHORTAGE);
      yield* Fiber.interrupt(cancelled.fiber);
      yield* start("other");
      const waiting = yield* park("suite", 3, MEMORY_SHORTAGE);
      yield* TestClock.adjust("8 seconds");
      for (const id of ["busy", "other"]) {
        yield* session(id, "running");
        yield* session(id, "idle");
      }
      yield* Fiber.join(waiting.fiber);
      expect(yield* claims).toEqual([{ thread_id: "suite", peak_bytes: units(3).bytes }]);
    }),
);

check(
  "a parked suite neither duplicates an existing receipt nor locks out work when it cannot fit",
  ({ host, start, park, claims }) =>
    Effect.gen(function* () {
      host.available = units(3);
      host.generation++;
      yield* start("busy");
      const waiting = yield* park("large", 3, MEMORY_SHORTAGE);
      yield* start("busy");
      expect(yield* claims).toHaveLength(1);
      host.available = units(2);
      host.generation++;
      yield* TestClock.adjust("1 second");
      yield* start("spare");
      host.state = "hold";
      host.generation++;
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(waiting.fiber).pipe(Effect.flip)).toBe("capacity controller: hold");
      expect((yield* claims).map(({ thread_id }) => thread_id)).toEqual(["busy", "spare"]);
    }),
);

for (const state of ["hold", "drain"] as const)
  check(
    "a " + state + " decision ends a pending retry without a launch",
    ({ host, park, claims }) =>
      Effect.gen(function* () {
        host.generation++;
        host.stale = true;
        const { fiber } = yield* park("alpha", 1, "stale capacity decision");
        host.generation++;
        host.stale = false;
        host.state = state;
        yield* TestClock.adjust(1000);
        expect(yield* Fiber.join(fiber).pipe(Effect.flip)).toBe("capacity controller: " + state);
        host.generation++;
        host.state = "admit";
        yield* TestClock.adjust(1000);
        expect(yield* claims).toHaveLength(0);
      }),
  );

check(
  "uses detailed checks for costly phases even when estimated below the launch floor",
  ({ admission, probes }) =>
    Effect.gen(function* () {
      for (const workload of ["setup", "build", "test:server", "release:upload"]) {
        expect(
          yield* admission.inspect("project", { workload, bytes: 1, millicores: 1 }),
        ).toHaveProperty("offer");
      }
      expect(probes.synchronous).toBe(4);
    }),
);

check(
  "linked demand drains across managers, renews on discovery and retires at commit",
  ({ host, start, session, admission, claims }) =>
    Effect.gen(function* () {
      host.available = units(3);
      host.generation++;
      yield* start("one");
      yield* start("two");
      const requestId = "cp-agent-message:manager:cp-manager-phase:large";
      const inspect = admission.inspect(
        "linked",
        { ...units(3), workload: "suite" },
        { homeId: "home", requestId },
      );
      for (let n = 0; n < 6; n++) {
        expect(yield* inspect).toEqual({ reason: MEMORY_SHORTAGE });
        if (n === 0) {
          yield* session("one", "running");
          yield* session("one", "idle");
        }
        expect(yield* start("newcomer" + n).pipe(Effect.flip)).toBe(MEMORY_SHORTAGE);
        yield* TestClock.adjust("10 seconds");
      }
      yield* session("two", "running");
      yield* session("two", "idle");
      expect(yield* inspect).toHaveProperty("offer");
      expect(yield* start("racing").pipe(Effect.flip)).toBe(MEMORY_SHORTAGE);
      expect(yield* start("legacy", "linked", 3, requestId).pipe(Effect.flip)).toBe(
        MEMORY_SHORTAGE,
      );
      expect(yield* start("wrong", "linked", 3, requestId, "another").pipe(Effect.flip)).toBe(
        MEMORY_SHORTAGE,
      );
      yield* start("worker", "linked", 3, requestId, "home");
      admission.refill.drain?.committed({ homeId: "home", projectId: "linked", requestId });
      yield* start("worker", "linked", 3, requestId, "home");
      expect(yield* claims).toHaveLength(1);
      yield* session("worker", "running");
      yield* session("worker", "idle");
      yield* start("after");
    }),
);

check(
  "a linked hold or missing renewal frees demand without starting abandoned work",
  ({ host, start, admission, claims }) =>
    Effect.gen(function* () {
      host.available = units(3);
      host.generation++;
      yield* start("busy");
      const requestId = "cp-agent-message:m:cp-manager-phase:lost";
      const inspect = admission.inspect(
        "remote",
        { ...units(3), workload: "suite" },
        { homeId: "away", requestId },
      );
      expect(yield* inspect).toEqual({ reason: MEMORY_SHORTAGE });
      host.state = "hold";
      expect(yield* inspect).toEqual({ reason: "capacity controller: hold" });
      host.state = "admit";
      yield* start("other");
      expect(yield* inspect).toEqual({ reason: MEMORY_SHORTAGE });
      yield* TestClock.adjust("37 seconds");
      yield* start("released");
      expect((yield* claims).map((row) => row.thread_id)).toEqual(["busy", "other", "released"]);
    }),
);
