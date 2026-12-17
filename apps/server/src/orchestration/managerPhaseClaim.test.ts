import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Client from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import migrate from "../persistence/Migrations/067_ManagerPhases.ts";
import { MANAGER_PHASE_PREFIX } from "./agentProtocol.ts";
import { issuePhaseClaim } from "./managerPhaseClaim.ts";
import { createManagerPhaseClaims } from "./managerPhaseClaimSchema.ts";

const route = {
  requestId: MANAGER_PHASE_PREFIX + '["p","a","phase"]',
  projectId: "p",
  decisionId: "decision",
  destinationId: "office",
  targetId: "worker",
};
const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* migrate;
  yield* createManagerPhaseClaims;
  yield* sql`CREATE TABLE project_move_fences(project_id)`;
  yield* sql`CREATE TABLE orchestration_events(sequence,aggregate_kind,stream_id,event_type,command_id)`;
  yield* sql`CREATE TABLE orchestration_command_receipts(command_id)`;
  yield* sql`CREATE TABLE projection_thread_messages(message_id)`;
  yield* sql`CREATE TABLE projection_turns(pending_message_id)`;
  yield* sql`INSERT INTO manager_phases(request_id,project_id,manager_id,coordinator_id,assignment_id,phase_id,
    decision_id,destination_id,action,results_json,approved_sequence,next_worker_id,source_json)
    VALUES (${route.requestId},'p','manager','coord','a','phase','decision','office','work','[]',1,'worker','{}')`;
  return sql;
});

it.effect(
  "rolls back the ordinal with admission and excludes competing writers across restart",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), "claims.sqlite");
      const open = () => Client.layer({ filename });
      const competing = Effect.flatMap(SqlClient.SqlClient, (db) => issuePhaseClaim(db, route));
      yield* Effect.gen(function* () {
        const sql = yield* setup;
        yield* Effect.flip(
          sql.withTransaction(
            Effect.gen(function* () {
              expect((yield* issuePhaseClaim(sql, route))?.fresh).toBe(true);
              expect((yield* Effect.result(competing.pipe(Effect.provide(open()))))._tag).toBe(
                "Failure",
              );
              return yield* Effect.fail("admission withdrawn");
            }),
          ),
        );
        const issued = yield* issuePhaseClaim(sql, route);
        expect(issued).toEqual({
          fresh: true,
          claim: {
            requestId: route.requestId,
            projectId: "p",
            assignmentId: "a",
            phaseId: "phase",
            owner: "manager",
            decisionId: "decision",
            destinationId: "office",
            attempt: 1,
          },
        });
      }).pipe(Effect.provide(open()));
      const replay = yield* competing.pipe(Effect.provide(open()));
      expect(replay?.fresh).toBe(false);
      expect(replay?.claim.attempt).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("requires durable non-delivery for the exact scope before allocating a successor", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    const issue = () => issuePhaseClaim(sql, route);
    yield* issue();
    expect((yield* issue())?.fresh).toBe(false);
    yield* sql`UPDATE manager_phases SET accepted=0`;
    expect(yield* issue()).toBeNull();
    yield* sql`UPDATE manager_phase_claims SET not_delivered='confirmed absent' WHERE attempt=1`;
    yield* sql`UPDATE manager_phases SET manager_id='different'`;
    expect(yield* issue()).toBeNull();
    yield* sql`UPDATE manager_phases SET manager_id='manager'`;
    yield* sql`INSERT INTO projection_turns VALUES (${route.requestId})`;
    expect(yield* issue()).toBeNull();
    yield* sql`DELETE FROM projection_turns`;
    yield* sql`INSERT INTO orchestration_events VALUES (3,'thread','worker','thread.turn-start-requested',${route.requestId})`;
    expect(yield* issue()).toBeNull();
    yield* sql`DELETE FROM orchestration_events`;
    expect((yield* issue())?.claim.attempt).toBe(2);
    expect((yield* issue())?.fresh).toBe(false);
    expect(yield* sql`SELECT attempt,attempt_sequence FROM manager_phases`).toEqual([
      { attempt: null, attempt_sequence: null },
    ]);
  }).pipe(Effect.provide(Client.layerMemory())),
);

it.effect("rejects route drift, move fences, holds and Stop before consuming any ordinal", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    for (const key of Object.keys(route)) {
      expect(yield* issuePhaseClaim(sql, { ...route, [key]: "other" })).toBeNull();
    }
    yield* sql`INSERT INTO project_move_fences VALUES ('p')`;
    expect(yield* issuePhaseClaim(sql, route)).toBeNull();
    yield* sql`DELETE FROM project_move_fences`;
    yield* sql`UPDATE manager_phases SET hold='capacity'`;
    expect(yield* issuePhaseClaim(sql, route)).toBeNull();
    yield* sql`UPDATE manager_phases SET hold=NULL,stopped='Stop'`;
    expect(yield* issuePhaseClaim(sql, route)).toBeNull();
    yield* sql`UPDATE manager_phases SET stopped=NULL`;
    yield* sql`INSERT INTO orchestration_events VALUES (2,'thread','worker','thread.session-stop-requested','stop')`;
    expect(yield* issuePhaseClaim(sql, route)).toBeNull();
    expect(yield* sql`SELECT * FROM manager_phase_claims`).toEqual([]);
  }).pipe(Effect.provide(Client.layerMemory())),
);
