import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, OrchestrationEvent } from "@t3tools/contracts";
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
import { admissionLayer, AgentAdmission } from "./admission.ts";
import { MEMORY_SHORTAGE } from "./admissionRefill.ts";
import { configuredController, DestinationController, initialDemand, trackProviderRoot } from "./onDemandCapacity.ts";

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
      ),
    );
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* createAdmission;
    yield* sql`CREATE TABLE projection_threads(thread_id,project_id)`;
    yield* predecessor;
    yield* sql`CREATE TABLE manager_phases(request_id TEXT PRIMARY KEY)`;
    yield* sql`INSERT INTO manager_phases VALUES ('verify')`;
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

it.effect("predecessor recovery supplies no release and a successful check retires the wait", () =>
  Effect.gen(function* () {
    const { open } = yield* fixture;
    yield* refuse.pipe(open());
    yield* Effect.gen(function* () {
      const admission = yield* AgentAdmission;
      const occurredAt = "1970-01-01T00:00:01.000Z";
      const idle = yield* decodeEvent({
        sequence: 7,
        eventId: "idle",
        aggregateKind: "thread",
        aggregateId: "first",
        type: "thread.session-set",
        occurredAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId: "first",
          session: {
            threadId: "first",
            status: "idle",
            providerName: null,
            lastError: null,
            activeTurnId: null,
            updatedAt: occurredAt,
          },
        },
      });
      expect(yield* admission.reconcile(idle)).toBe(true);
      yield* admission.refill.notify;
      expect(yield* observe).toBeUndefined();
      expect(yield* admission.inspectPhase(scope)).toHaveProperty("offer");
      yield* predecessor;
    }).pipe(open());
    expect(yield* observe.pipe(open())).toBeUndefined();
  }).pipe(Effect.provide(NodeServices.layer)),
);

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
          yield* admission.reserve("new", "agent", "large", {
            workload: "review",
            ...initialDemand,
            bytes: initialDemand.bytes + 1,
          }),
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
        expect(yield* admission.reserve("second", "other", "second")).toContain("memory");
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

it.effect(
  "raises the cold floor from running Project providers and rolls back a growing recheck",
  () =>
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
            const result = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const verify = yield* admission.reserve("project", "second", "request");
                  if (typeof verify === "string") return yield* Effect.die(verify);
                  expect(
                    yield* sql`SELECT peak_bytes,peak_millicores FROM agent_admission WHERE thread_id='second'`,
                  ).toEqual([{ peak_bytes: measured.bytes, peak_millicores: measured.millicores }]);
                  const refusal = yield* verify(() => {});
                  if (refusal) return yield* Effect.fail(refusal);
                }),
              )
              .pipe(Effect.flip);
            expect(result).toBe("destination demand changed during admission");
            expect(requests[0]).toMatchObject({
              providerPids: [44],
              demand: initialDemand,
              launch: false,
            });
            expect(requests[1]).toMatchObject({
              providerPids: [44],
              demand: measured,
              launch: true,
            });
            expect(yield* sql`SELECT thread_id FROM agent_admission`).toEqual([
              { thread_id: "first" },
            ]);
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
      expect(yield* admission.reserve("project", "second", "request", compile)).toBe(MEMORY_SHORTAGE);
      expect(yield* admission.inspect("project")).toHaveProperty("reason", MEMORY_SHORTAGE);
      yield* trackProviderRoot("first", { pid: 44, isRunning: Effect.succeed(true) });
      expect(yield* admission.inspect("project")).toHaveProperty("reason");
      expect(yield* admission.inspect("project", review)).toMatchObject({ peak: initialDemand });
      expect(yield* admission.inspect("project", { ...review, bytes: measured.bytes })).toHaveProperty(
        "reason",
      );
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const check = yield* admission.reserve("project", "second", "request", review);
          if (typeof check === "string") return yield* Effect.die(check);
          expect(yield* check(() => {})).toBeNull();
        }),
      );
      expect(requests.slice(-2)).toEqual([initialDemand, initialDemand]);
      expect(yield* admission.inspect("project", review)).toHaveProperty("reason");
      available = {
        bytes: measured.bytes + initialDemand.bytes + 1,
        millicores: measured.millicores + initialDemand.millicores,
      };
      const refusal = yield* sql.withTransaction(
        Effect.gen(function* () {
          const check = yield* admission.reserve("project", "third", "next", compile);
          if (typeof check === "string") return yield* Effect.die(check);
          observation = { ...measured, bytes: measured.bytes + 1 };
          const reason = yield* check(() => {});
          if (reason) return yield* Effect.fail(reason);
        }),
      ).pipe(Effect.flip);
      expect(refusal).toBe("destination demand changed during admission");
      expect(yield* sql`SELECT thread_id FROM agent_admission WHERE thread_id='third'`).toEqual([]);
      observation = measured;
      expect(yield* admission.inspect("project", compile)).toMatchObject({
        peak: { bytes: measured.bytes + 1, millicores: measured.millicores },
      });
    }).pipe(Effect.scoped, open(), direct);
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
