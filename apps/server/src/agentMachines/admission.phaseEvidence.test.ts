import phaseTable from "../persistence/Migrations/074_AgentPhaseDemand.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, OrchestrationEvent } from "@t3tools/contracts";
import { HostProcessEnvironment, HostProcessHostname } from "@t3tools/shared/hostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeSqlite from "node:sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { layerTest, ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { readPhaseObservation } from "../orchestration/managerPhaseCapacity.ts";
import { createManagerPhaseClaims } from "../orchestration/managerPhaseClaimSchema.ts";
import createAdmission from "../persistence/Migrations/066_AgentAdmission.ts";
import { admissionLayer, AgentAdmission, BackgroundCapacity } from "./admission.ts";
import { MEMORY_SHORTAGE } from "./admissionRefill.ts";
import {
  configuredController,
  DestinationController,
  initialDemand,
  trackProviderRoot,
} from "./onDemandCapacity.ts";

const decodeEvent = Schema.decodeEffect(OrchestrationEvent);
const pending = {
  projectId: "project",
  peerProjectId: "peer",
  owner: "manager",
  assignmentId: "build",
  phaseId: "verify",
  decisionId: "approved",
  requestId: "verify",
  workerId: "next",
  destinationId: "office",
};
const scope = { ...pending, attempt: 2 };
const now = 1000;
const demand = { bytes: 1024, millicores: 500 };
const publication = JSON.stringify({
  environmentId: "office",
  machine: "Office-1",
  execution: { worker: true, manager: true, standing: true },
  boot: "boot",
  generation: "generation",
  sampledAt: now,
  expiresAt: now + 5000,
  state: "admit",
  available: demand,
  projects: { project: demand },
  accounted: {},
});

const predecessor = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO agent_admission VALUES ('first','compile',1024,500,1)`;
});

const fixture = Effect.gen(function* () {
  yield* TestClock.setTime(now);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "phase-evidence-" });
  const config = layerTest(".", baseDir);
  const { stateDir } = yield* Effect.service(ServerConfig).pipe(Effect.provide(config));
  const file = path.join(stateDir, "agent-capacity.json");
  yield* fs.writeFileString(file, publication);
  const authority = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(file + ".sqlite")),
    (db) => Effect.sync(() => db.close()),
  );
  authority.exec(
    "PRAGMA journal_mode=DELETE; CREATE TABLE authority(id INTEGER PRIMARY KEY,decision TEXT)",
  );
  authority.prepare("INSERT INTO authority VALUES (1,?)").run(publication);

  // Each provision opens a fresh connection and builds a new admission service.
  const open = () =>
    Effect.provide(
      admissionLayer.pipe(
        Layer.provideMerge(
          NodeSqliteClient.layer({ filename: path.join(stateDir, "state.sqlite") }),
        ),
        Layer.provide(
          Layer.mock(ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("office")),
          }),
        ),
        Layer.provide(config),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcessHostname, "fixture.invalid"),
            Layer.succeed(HostProcessEnvironment, {}),
          ),
        ),
      ),
    );
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* createAdmission;
    yield* phaseTable;
    yield* sql`CREATE TABLE projection_threads(thread_id,project_id)`;
    yield* predecessor;
    yield* sql`CREATE TABLE manager_phases(request_id TEXT PRIMARY KEY,next_worker_id TEXT,source_json TEXT)`;
    yield* sql`INSERT INTO manager_phases(request_id) VALUES ('verify')`;
    yield* createManagerPhaseClaims;
    yield* sql`INSERT INTO manager_phase_claims VALUES ('verify',1,'project','build','verify','manager','approved','office','next','not sent')`;
  }).pipe(open());
  return { open, authority };
});

const observe = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const admission = yield* AgentAdmission;
  const source = yield* admission.phaseCapacitySource(pending);
  return yield* readPhaseObservation(sql, pending, source, yield* Clock.currentTimeMillis);
});

const refuse = Effect.gen(function* () {
  const admission = yield* AgentAdmission;
  expect(yield* admission.inspectPhase(scope)).toEqual({ reason: MEMORY_SHORTAGE });
  const proof = yield* observe;
  expect(proof).toMatchObject({
    reason: MEMORY_SHORTAGE,
    observedAt: now,
    receipt: {
      projectId: "project",
      peerProjectId: "peer",
      owner: "manager",
      assignmentId: "build",
      phaseId: "verify",
      decisionId: "approved",
      destinationId: "office",
      attempt: 2,
      observedAt: "1970-01-01T00:00:01.000Z",
      validUntil: "1970-01-01T00:00:06.000Z",
      observationId: expect.any(String),
      sequence: expect.any(Number),
    },
  });
  if (!proof) return yield* Effect.die("Expected a scoped wait");
  expect(proof.receipt).not.toHaveProperty("release");
  return proof;
});

it.effect("reopens only the scoped wait and rejects an incomplete failed-attempt history", () =>
  Effect.gen(function* () {
    const { open } = yield* fixture;
    const proof = yield* refuse.pipe(open());
    yield* Effect.gen(function* () {
      const admission = yield* AgentAdmission;
      const sql = yield* SqlClient.SqlClient;
      expect(yield* observe).toEqual(proof);
      for (const mismatch of [
        { attempt: 1 },
        { attempt: 3 },
        { workerId: "other" },
        { peerProjectId: "other" },
        { decisionId: "other" },
      ]) {
        const wrong = { ...scope, ...mismatch };
        expect(yield* admission.phaseCapacitySource(wrong)).toEqual({});
        yield* admission.inspectPhase(wrong);
        expect(yield* observe).toEqual(proof);
      }
      yield* admission.refill.notify;
      expect(yield* observe).toEqual(proof);
      yield* sql`DELETE FROM manager_phase_claims`;
      expect(yield* observe).toBeUndefined();
    }).pipe(open());
    expect(yield* observe.pipe(open())).toBeUndefined();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps a single latest proof across duplicate checks and rolls back a replacement", () =>
  Effect.gen(function* () {
    const { open } = yield* fixture;
    const first = yield* refuse.pipe(open());
    const latest = yield* refuse.pipe(open());
    expect(latest.receipt.sequence).toBeGreaterThan(first.receipt.sequence);
    expect(latest.receipt.observationId).not.toBe(first.receipt.observationId);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      expect(
        yield* sql`SELECT count(*) AS n FROM agent_phase_admission WHERE request_id='verify'`,
      ).toEqual([{ n: 1 }]);
      const result = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM agent_admission`;
            const admission = yield* AgentAdmission;
            expect(yield* admission.inspectPhase(scope)).toHaveProperty("offer");
            expect(yield* observe).toBeUndefined();
            return yield* Effect.fail("rollback");
          }),
        )
        .pipe(Effect.flip);
      expect(result).toBe("rollback");
    }).pipe(open());
    expect(yield* observe.pipe(open())).toEqual(latest);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("cannot revive a wait after an unavailable inspection or renew it at expiry", () =>
  Effect.gen(function* () {
    const { open, authority } = yield* fixture;
    yield* refuse.pipe(open());
    authority.exec("DELETE FROM authority");
    yield* Effect.gen(function* () {
      const admission = yield* AgentAdmission;
      expect(yield* observe).toBeUndefined();
      expect(yield* admission.inspectPhase(scope)).toHaveProperty("reason");
    }).pipe(open());
    authority.prepare("INSERT INTO authority VALUES (1,?)").run(publication);
    expect(yield* observe.pipe(open())).toBeUndefined();
    yield* refuse.pipe(open());
    yield* TestClock.setTime(now + 5000);
    expect(yield* observe.pipe(open())).toBeUndefined();
  }).pipe(Effect.provide(NodeServices.layer)),
);

const sessionEvent = (threadId: string, status: "running" | "idle") => {
  const occurredAt = "1970-01-01T00:00:01.000Z";
  return decodeEvent({
    sequence: 7,
    eventId: "idle",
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
};

it.effect("predecessor recovery supplies no release and a successful check retires the wait", () =>
  Effect.gen(function* () {
    const { open } = yield* fixture;
    yield* refuse.pipe(open());
    yield* Effect.gen(function* () {
      const admission = yield* AgentAdmission;
      const idle = yield* sessionEvent("first", "idle");
      expect(yield* admission.reconcile(idle)).toBe(true);
      yield* admission.refill.notify;
      expect(yield* observe).toBeUndefined();
      expect(yield* admission.inspectPhase(scope)).toHaveProperty("offer");
      yield* predecessor;
    }).pipe(open());
    expect(yield* observe.pipe(open())).toBeUndefined();
  }).pipe(Effect.provide(NodeServices.layer)),
);

const refusalFor = (
  admission: typeof AgentAdmission.Service,
  ...args: Parameters<typeof admission.reserve>
) =>
  Effect.gen(function* () {
    const verify = yield* admission.reserve(...args);
    if (typeof verify === "string") return yield* Effect.fail(verify);
    const refusal = yield* verify(() => {});
    if (refusal) return yield* Effect.fail(refusal);
  });

it.effect(
  "admits a cold destination, rechecks launch, and charges a reopened claim across Projects",
  () =>
    Effect.gen(function* () {
      const { open } = yield* fixture;
      let state = "admit";
      let at = now;
      let observations = {};
      const direct = Effect.provideService(DestinationController, () =>
        Effect.succeed(
          JSON.stringify({
            ...JSON.parse(publication),
            sampledAt: at,
            state,
            projects: observations,
            available: initialDemand,
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM agent_admission`;
        yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind,stream_id,event_type,metadata_json,payload_json)`;
        const admission = yield* AgentAdmission;
        expect(yield* admission.inspect("new")).toMatchObject({ peak: initialDemand });
        at--;
        expect(yield* admission.inspect("new")).toHaveProperty("reason", "stale capacity decision");
        at = now;
        state = "unsafe";
        expect(yield* admission.inspect("new")).toHaveProperty("reason");
        state = "admit";
        const rollback = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const check = yield* admission.reserve("new", "agent", "first");
              if (typeof check === "string") return yield* Effect.die(check);
              state = "hold";
              const refusal = yield* check(() => {
                throw new Error("unexpected publisher");
              });
              if (refusal) return yield* Effect.fail(refusal);
            }),
          )
          .pipe(Effect.flip);
        expect(rollback).toContain("hold");
        state = "admit";
        expect(yield* sql`SELECT * FROM agent_admission`).toEqual([]);
        expect(
          yield* sql
            .withTransaction(
              refusalFor(admission, "new", "agent", "large", {
                workload: "review",
                ...initialDemand,
                bytes: initialDemand.bytes + 1,
              }),
            )
            .pipe(Effect.flip),
        ).toContain("memory");
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const check = yield* admission.reserve("new", "agent", "first");
            if (typeof check === "string") return yield* Effect.die(check);
            expect(yield* check(() => {})).toBeNull();
          }),
        );
      }).pipe(open(), direct);
      yield* Effect.gen(function* () {
        const admission = yield* AgentAdmission;
        const sql = yield* SqlClient.SqlClient;
        expect(
          yield* sql
            .withTransaction(refusalFor(admission, "second", "other", "second"))
            .pipe(Effect.flip),
        ).toContain("memory");
        expect(yield* admission.reserve("new", "agent", "other")).toContain("drained");
        expect(typeof (yield* admission.reserve("new", "agent", "first"))).toBe("function");
        const occurredAt = "1970-01-01T00:00:01.000Z";
        const failure = (requestId: string) =>
          decodeEvent({
            sequence: 8,
            eventId: "failed",
            aggregateKind: "thread",
            aggregateId: "agent",
            type: "thread.activity-appended",
            occurredAt,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: {
              threadId: "agent",
              activity: {
                id: "failed",
                turnId: null,
                createdAt: occurredAt,
                tone: "error",
                kind: "provider.turn.start.failed",
                summary: "Failed",
                payload: { requestId },
              },
            },
          });
        expect(yield* admission.reconcile(yield* failure("other"))).toBe(false);
        expect(yield* admission.reconcile(yield* failure("first"))).toBe(true);
        expect(yield* sql`SELECT * FROM agent_admission`).toEqual([]);
        expect(yield* admission.inspect("second")).toHaveProperty("offer");
        observations = { second: { ...initialDemand, millicores: initialDemand.millicores + 1 } };
        expect(yield* admission.inspect("second")).toHaveProperty("reason");
      }).pipe(open(), direct);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("charges the measured Project peak in one under-lock controller call", () =>
  Effect.gen(function* () {
    const { open } = yield* fixture;
    const measured = { bytes: 900 * 1024 ** 2, millicores: 800 };
    const larger = { bytes: measured.bytes + 100, millicores: 1100 };
    const requests: Array<{
      launch: boolean;
      demand: typeof initialDemand;
      providerPids?: readonly number[];
    }> = [];
    let live = true;
    const direct = Effect.provideService(DestinationController, (request) =>
      Effect.sync(() => {
        requests.push(request);
        return JSON.stringify({
          ...JSON.parse(publication),
          available: { bytes: 8 * 1024 ** 3, millicores: 5000 },
          projects: request.providerPids ? { project: request.launch ? larger : measured } : {},
        });
      }),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO projection_threads VALUES ('first','project')`;
      yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind,stream_id,event_type,metadata_json,payload_json)`;
      const admission = yield* AgentAdmission;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* trackProviderRoot("first", { pid: 44, isRunning: Effect.sync(() => live) });
          yield* sql.withTransaction(refusalFor(admission, "project", "second", "request"));
          expect(requests).toHaveLength(1);
          expect(requests[0]).toMatchObject({
            providerPids: [44],
            demand: initialDemand,
            launch: true,
          });
          expect(
            yield* sql`SELECT peak_bytes,peak_millicores FROM agent_admission WHERE thread_id='second'`,
          ).toEqual([{ peak_bytes: larger.bytes, peak_millicores: larger.millicores }]);
          live = false;
          expect(yield* admission.inspect("project")).toHaveProperty("reason");
          expect(yield* admission.inspect("other")).toMatchObject({ peak: initialDemand });
        }),
      );
      expect(yield* admission.inspect("project")).toMatchObject({ peak: larger });
      expect(requests.at(-1)?.providerPids).toBeUndefined();
    }).pipe(open(), direct);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps measured compile peaks through launch without inflating a separate review", () =>
  Effect.gen(function* () {
    const { open } = yield* fixture;
    const measured = { bytes: 4 * 1024 ** 3, millicores: 4000 };
    const review = { workload: "review", ...initialDemand };
    const compile = { ...review, workload: "compile" };
    let available = initialDemand;
    let observation = measured;
    const requests: Array<typeof initialDemand> = [];
    const direct = Effect.provideService(DestinationController, (request) =>
      Effect.sync(() => {
        requests.push(request.demand);
        return JSON.stringify({
          ...JSON.parse(publication),
          available,
          projects: request.providerPids ? { project: observation } : {},
          accounted: { first: { requestId: "compile", ...measured } },
        });
      }),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind,stream_id,event_type,metadata_json,payload_json)`;
      yield* sql`INSERT INTO projection_threads VALUES ('first','project')`;
      const metadata = JSON.stringify({ agentEstimate: { ...compile, ...measured } });
      yield* sql`INSERT INTO orchestration_events VALUES(1,'thread','first','thread.created',${metadata},'{}')`;
      yield* sql`UPDATE agent_admission SET peak_bytes=${measured.bytes}, peak_millicores=${measured.millicores}`;
      const admission = yield* AgentAdmission;
      expect(
        yield* sql
          .withTransaction(refusalFor(admission, "project", "second", "request", compile))
          .pipe(Effect.flip),
      ).toBe(MEMORY_SHORTAGE);
      expect(yield* admission.inspect("project")).toMatchObject({ peak: initialDemand });
      yield* trackProviderRoot("first", { pid: 44, isRunning: Effect.succeed(true) });
      expect(yield* admission.inspect("project")).toMatchObject({ peak: initialDemand });
      expect(yield* admission.inspect("project", review)).toMatchObject({ peak: initialDemand });
      expect(
        yield* admission.inspect("project", { ...review, bytes: measured.bytes }),
      ).toHaveProperty("reason");
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const check = yield* admission.reserve("project", "second", "request", review);
          if (typeof check === "string") return yield* Effect.die(check);
          expect(yield* check(() => {})).toBeNull();
        }),
      );
      expect(requests.at(-1)).toEqual(initialDemand);
      expect(yield* admission.inspect("project", review)).toHaveProperty("reason");
      available = {
        bytes: measured.bytes + initialDemand.bytes,
        millicores: measured.millicores + initialDemand.millicores,
      };
      const refusal = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const check = yield* admission.reserve("project", "third", "next", compile);
            if (typeof check === "string") return yield* Effect.die(check);
            observation = { ...measured, bytes: measured.bytes + 1 };
            const reason = yield* check(() => {});
            if (reason) return yield* Effect.fail(reason);
          }),
        )
        .pipe(Effect.flip);
      expect(refusal).toBe(MEMORY_SHORTAGE);
      expect(yield* sql`SELECT thread_id FROM agent_admission WHERE thread_id='third'`).toEqual([]);
      observation = measured;
      available = { ...available, bytes: available.bytes + 1 };
      expect(yield* admission.inspect("project", compile)).toMatchObject({
        peak: { bytes: measured.bytes + 1, millicores: measured.millicores },
      });
    }).pipe(Effect.scoped, open(), direct);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("drains a 3.26 GiB build before a 256 MiB manager and a 1 GiB upload", () =>
  Effect.gen(function* () {
    const { open } = yield* fixture;
    const build = {
      workload: "release:build",
      bytes: Math.ceil(3.26 * 1024 ** 3),
      millicores: 2000,
    };
    const manager = { bytes: 256 * 1024 ** 2, millicores: 200 };
    const upload = { workload: "release:upload", bytes: 1024 ** 3, millicores: 500 };
    const direct = Effect.provideService(DestinationController, (request) =>
      Effect.succeed(
        JSON.stringify({
          ...JSON.parse(publication),
          machine: "Mac16,1",
          available: { bytes: upload.bytes, millicores: upload.millicores },
          projects: request.providerPids ? { project: build } : { project: manager },
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind,stream_id,event_type,metadata_json,payload_json)`;
      yield* sql`INSERT INTO projection_threads VALUES ('first','project')`;
      const metadata = JSON.stringify({ agentEstimate: build });
      yield* sql`INSERT INTO orchestration_events VALUES(1,'thread','first','thread.created',${metadata},'{}'),(2,'thread','manager','thread.created','{"agentExecutionRole":"manager"}','{}')`;
      yield* sql`UPDATE agent_admission SET peak_bytes=${build.bytes},peak_millicores=${build.millicores}`;
      yield* trackProviderRoot("first", { pid: 44, isRunning: Effect.succeed(true) });
      const admission = yield* AgentAdmission;
      expect(yield* admission.inspect("project", build)).toHaveProperty("reason", MEMORY_SHORTAGE);
      expect(yield* admission.inspect("project", upload)).toHaveProperty("reason", MEMORY_SHORTAGE);
      expect(yield* admission.reconcile(yield* sessionEvent("first", "idle"))).toBe(true);
      // The approved next turn of the build worker can publish. A retry
      // of its original create still cannot substitute another estimate.
      expect(yield* admission.reserve("project", "first", "retry", upload)).toContain(
        "original workload",
      );
      yield* sql.withTransaction(
        refusalFor(admission, "project", "first", "approved-upload", undefined, upload),
      );
      expect(yield* sql`SELECT peak_bytes FROM agent_admission`).toEqual([
        { peak_bytes: upload.bytes },
      ]);
      yield* admission.reconcile(yield* sessionEvent("first", "running"));
      yield* admission.reconcile(yield* sessionEvent("first", "idle"));
      expect(yield* admission.inspect("project")).toMatchObject({ peak: initialDemand });
      expect(yield* admission.inspect("project", upload)).toMatchObject({
        peak: { bytes: upload.bytes },
      });
      yield* sql.withTransaction(refusalFor(admission, "project", "manager", "next"));
      expect(yield* admission.inspect("project", upload)).toHaveProperty("reason", MEMORY_SHORTAGE);
      expect(yield* sql`SELECT peak_bytes FROM agent_admission`).toEqual([
        { peak_bytes: initialDemand.bytes },
      ]);
      yield* admission.reconcile(yield* sessionEvent("manager", "running"));
      expect(yield* admission.reconcile(yield* sessionEvent("manager", "idle"))).toBe(true);
      yield* sql.withTransaction(refusalFor(admission, "project", "publisher", "publish", upload));
      expect(yield* sql`SELECT thread_id,peak_bytes FROM agent_admission`).toEqual([
        { thread_id: "publisher", peak_bytes: upload.bytes },
      ]);
    }).pipe(Effect.scoped, open(), direct);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("simultaneous managers spend a host sample only once across Projects", () =>
  Effect.gen(function* () {
    const { open } = yield* fixture;
    const available = { bytes: 2 * initialDemand.bytes, millicores: 2 * initialDemand.millicores };
    const sample = Effect.succeed(JSON.stringify({ ...JSON.parse(publication), available }));
    const detailed: string[] = [];
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM agent_admission`;
      yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind,stream_id,event_type,metadata_json,payload_json)`;
      const agents = ["one", "two", "three"];
      for (const id of agents)
        yield* sql`INSERT INTO orchestration_events(aggregate_kind,stream_id,event_type,metadata_json) VALUES('thread',${id},'thread.created','{"agentExecutionRole":"manager"}')`;
      const admission = yield* AgentAdmission;
      const start = (id: string) =>
        sql.withTransaction(refusalFor(admission, id, id, "start-" + id));
      const offers = yield* Effect.all(
        agents.map((id) => admission.inspect(id)),
        { concurrency: "unbounded" },
      );
      expect(offers.every((result) => "offer" in result)).toBe(true);
      expect(detailed).toEqual([]);
      const results = yield* Effect.all(
        agents.map((id) => Effect.result(start(id))),
        { concurrency: "unbounded" },
      );
      expect(results.filter((r) => r._tag === "Success")).toHaveLength(2);
      expect(results.find((r) => r._tag === "Failure")?.failure).toBe(MEMORY_SHORTAGE);
      expect(detailed).toEqual(["manager", "manager"]);
      const claims = yield* sql<{ thread_id: string }>`SELECT thread_id FROM agent_admission`;
      expect(claims).toHaveLength(2);
      const winner = claims[0]?.thread_id;
      if (!winner) return yield* Effect.die("No committed manager");
      yield* start(winner);
      expect(yield* sql`SELECT thread_id FROM agent_admission`).toEqual(claims);
      expect(yield* admission.reserve(winner, winner, "different")).toContain("drained");
    }).pipe(
      open(),
      Effect.provideService(BackgroundCapacity, sample),
      Effect.provideService(DestinationController, (request) => {
        detailed.push(request.role);
        return sample;
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rechecks holds at commit and uses detailed checks for costly and stale starts", () =>
  Effect.gen(function* () {
    const { open } = yield* fixture;
    let state = "admit";
    let stale = false;
    let checks = 0;
    const raw = () =>
      JSON.stringify({
        ...JSON.parse(publication),
        state,
        available: { bytes: 10 * initialDemand.bytes, millicores: 5000 },
        projects: {},
      });
    const sample = Effect.sync(() =>
      stale ? JSON.stringify({ ...JSON.parse(raw()), expiresAt: now }) : raw(),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM agent_admission`;
      yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind,stream_id,event_type,metadata_json,payload_json)`;
      const admission = yield* AgentAdmission;
      expect(yield* admission.inspect("project")).toHaveProperty("offer");
      state = "hold";
      expect(
        yield* sql.withTransaction(refusalFor(admission, "project", "id", "req")).pipe(Effect.flip),
      ).toContain("hold");
      expect(yield* sql`SELECT * FROM agent_admission`).toEqual([]);
      expect(checks).toBe(0);
      state = "admit";
      stale = true;
      expect(yield* admission.inspect("project")).toHaveProperty("offer");
      stale = false;
      for (const estimate of [
        { ...initialDemand, workload: "release:upload" },
        { ...initialDemand, workload: "suite", millicores: 2000 },
        { ...initialDemand, workload: "compile", bytes: 3 * initialDemand.bytes },
      ])
        expect(yield* admission.inspect("project", estimate)).toHaveProperty("offer");
      expect(checks).toBe(4);
    }).pipe(
      open(),
      Effect.provideService(BackgroundCapacity, sample),
      Effect.provideService(DestinationController, () =>
        Effect.sync(() => {
          checks++;
          return raw();
        }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("requires the installed controller on each Office host", () =>
  Effect.gen(function* () {
    for (const host of ["Office-1", "Office-2", "nickpc"]) {
      for (const file of [undefined, "/tmp/check.py"]) {
        const controller = configuredController("linux", host, file);
        if (!controller) throw new Error("Office admission fell back to a publication");
        const failure = yield* controller({
          environmentId: "fixture",
          projectId: "project",
          role: "worker",
          demand: initialDemand,
          launch: true,
          ledger: "/synthetic/state.sqlite",
        }).pipe(Effect.flip);
        expect(failure).toEqual(new Error("Missing Office allocation authority"));
      }
    }
    expect(configuredController("linux", "test.invalid", undefined)).toBeUndefined();
  }),
);

it.effect(
  "charges only incremental nested phase growth and fences retries, releases and turn changes",
  () =>
    Effect.gen(function* () {
      const { open } = yield* fixture;
      let calls = 0;
      const direct = Effect.provideService(DestinationController, (request) =>
        Effect.sync(() => {
          calls++;
          expect(request.launch).toBe(true);
          return JSON.stringify({
            ...JSON.parse(publication),
            available: { bytes: 500, millicores: 500 },
            accounted: { first: { requestId: "compile", bytes: 1024, millicores: 500 } },
            projects: {},
          });
        }),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind,stream_id,event_type,metadata_json,payload_json)`;
        yield* sql`INSERT INTO projection_threads VALUES ('first','project')`;
        const admission = yield* AgentAdmission;
        yield* sql`INSERT INTO orchestration_events VALUES(1,'thread','first','thread.turn-start-requested','{}','{"messageId":"compile"}')`;
        const estimate = { workload: "build", bytes: 200, millicores: 200 };
        const input = {
          action: "reserve",
          phaseId: "build-1",
          requestId: "compile",
          estimate,
          nested: [estimate],
        } as const;
        const phase = (request: Parameters<typeof admission.phase>[1]) =>
          admission.phase("first", request);
        expect(yield* phase({ action: "status" })).toMatchObject({
          requestId: "compile",
          bytes: 1024,
        });
        expect(yield* phase({ ...input, nested: [estimate, estimate] })).toHaveProperty(
          "reason",
          MEMORY_SHORTAGE,
        );
        expect(yield* phase(input)).toMatchObject({ reserved: true, bytes: 400, millicores: 400 });
        expect(yield* phase(input)).toHaveProperty("reserved", true);
        expect(yield* phase({ ...input, nested: [] })).toHaveProperty("reason");
        expect(calls).toBe(2);
        expect(yield* phase({ action: "status" })).toMatchObject({ bytes: 1424, millicores: 900 });
        const release = { ...input, action: "release" } as const;
        expect(yield* phase({ ...release, requestId: "wrong" })).toHaveProperty("reason");
        expect(yield* phase(release)).toHaveProperty("released", true);
        expect(yield* phase(input)).toHaveProperty("reason");
        expect(yield* phase({ ...input, phaseId: "test-2" })).toHaveProperty("reserved", true);
        yield* phase(release);
        expect(yield* phase({ action: "status" })).toMatchObject({ bytes: 1424 });
        yield* sql`INSERT INTO orchestration_events VALUES(2,'thread','first','thread.turn-interrupt-requested','{}','{}')`;
        expect(yield* phase({ ...input, phaseId: "after-stop" })).toHaveProperty(
          "reason",
          "Turn stopped or superseded",
        );
        expect(yield* admission.reconcile(yield* sessionEvent("first", "idle"))).toBe(true);
        expect(yield* phase(input)).toHaveProperty("reason");
        expect(yield* sql`SELECT * FROM agent_phase_demand`).toEqual([]);
      }).pipe(open(), direct);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "switches to detailed checks under burst pressure and waits for a wider recovery margin",
  () =>
    Effect.gen(function* () {
      const { open } = yield* fixture;
      let cpu = 4000;
      let probes = 0;
      const raw = () =>
        JSON.stringify({
          ...JSON.parse(publication),
          available: { bytes: 5 * initialDemand.bytes, millicores: cpu },
          burst: { bytes: 0, millicores: 500 },
          projects: {},
        });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM agent_admission`;
        const admission = yield* AgentAdmission;
        for (const [room, count] of [
          [4000, 0],
          [1200, 1],
          [1600, 2],
          [2100, 2],
          [1600, 2],
        ] as const) {
          cpu = room;
          expect(yield* admission.inspect("project")).toHaveProperty("offer");
          expect(probes).toBe(count);
        }
      }).pipe(
        open(),
        Effect.provideService(BackgroundCapacity, Effect.sync(raw)),
        Effect.provideService(DestinationController, () =>
          Effect.sync(() => {
            probes++;
            return raw();
          }),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
