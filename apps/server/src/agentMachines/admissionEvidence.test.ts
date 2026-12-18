import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { HostProcessEnvironment, HostProcessHostname } from "@t3tools/shared/hostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeSqlite from "node:sqlite";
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
import { makeAdmission } from "./admission.ts";
import { MEMORY_SHORTAGE } from "./admissionRefill.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

it.effect(
  "recovers a committed refusal through the pending phase reader until the next check",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig;
      const file = path.join(stateDir, "agent-capacity.json");
      const demand = { bytes: 1024, millicores: 500 };
      const raw = yield* encodeJson({
        environmentId: "office",
        machine: "Office-1",
        execution: { worker: true, manager: true, standing: false },
        boot: "boot",
        generation: "g1",
        sampledAt: 100,
        expiresAt: 500,
        state: "admit",
        available: demand,
        projects: { project: demand },
        accounted: {},
      });
      yield* fs.writeFileString(file, raw);
      const gate = new NodeSqlite.DatabaseSync(file + ".sqlite");
      try {
        gate.exec("CREATE TABLE authority(id,decision)");
        gate.prepare("INSERT INTO authority VALUES(1,?)").run(raw);
      } finally {
        gate.close();
      }
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE agent_admission(thread_id,request_id,peak_bytes,peak_millicores)`;
      yield* sql`INSERT INTO agent_admission VALUES('other','busy',1,0)`;
      yield* sql`CREATE TABLE manager_phase_claims(request_id,attempt,not_delivered,project_id,assignment_id,phase_id,manager_id,decision_id,destination_id,target_id)`;
      const admission = yield* makeAdmission;
      const pending = {
        requestId: "next",
        workerId: "worker",
        owner: "manager",
        projectId: "project",
        peerProjectId: "peer",
        assignmentId: "assignment",
        phaseId: "phase",
        decisionId: "decision",
        destinationId: "office",
      };
      const scope = { ...pending, attempt: 1 };
      yield* TestClock.setTime(120);
      expect(yield* admission.inspectPhase(scope)).toEqual({ reason: MEMORY_SHORTAGE });
      yield* TestClock.setTime(150);
      const restarted = yield* makeAdmission;
      const source = yield* restarted.phaseCapacitySource(pending);
      expect(source.inspection).toMatchObject({
        scope,
        inspectedAt: 120,
        sample: { generation: "g1", boot: "boot" },
        claims: [{ request_id: "busy" }],
      });
      expect(yield* readPhaseObservation(sql, pending, source, 150)).toMatchObject({
        reason: MEMORY_SHORTAGE,
        observedAt: 120,
        receipt: { attempt: 1, validUntil: "1970-01-01T00:00:00.500Z" },
      });
      yield* TestClock.setTime(500);
      expect(yield* restarted.phaseCapacitySource(pending)).toEqual({});
      yield* TestClock.setTime(160);
      const newer = raw.replace('"g1"', '"g2"');
      yield* fs.writeFileString(file, newer);
      const replacement = new NodeSqlite.DatabaseSync(file + ".sqlite");
      try {
        replacement.prepare("UPDATE authority SET decision=? WHERE id=1").run(newer);
        expect(yield* restarted.phaseCapacitySource(pending)).toEqual({});
        replacement.prepare("UPDATE authority SET decision=? WHERE id=1").run(raw);
      } finally {
        replacement.close();
      }
      yield* fs.remove(file);
      yield* restarted.inspectPhase(scope);
      yield* fs.writeFileString(file, raw);
      expect(yield* admission.phaseCapacitySource(pending)).toEqual({});
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mergeAll(
            Layer.succeed(HostProcessHostname, "fixture.invalid"),
            Layer.succeed(HostProcessEnvironment, {}),
          ),
          NodeSqliteClient.layerMemory(),
          layerTest(".", { prefix: "admission-proof-" }),
          Layer.mock(ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("office")),
          }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);
