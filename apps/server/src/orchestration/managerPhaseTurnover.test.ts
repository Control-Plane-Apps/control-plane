import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { turnoverForReport } from "../agentMachines/turnoverReport.ts";
import { agentPushId } from "./agentProtocol.ts";
import { makeManagerPhaseTurnover } from "./managerPhaseTurnover.ts";

const completed = "2026-12-16T10:00:00.000Z";
const started = "2026-12-16T10:00:02.000Z";
const projects = [{ projectId: "project", peerProjectId: "peer" }];
const report = (sql: SqlClient.SqlClient) =>
  turnoverForReport(makeManagerPhaseTurnover(sql), "office", projects, Date.parse(started) + 500);

const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE projection_projects(project_id,deleted_at,assistant_json)`;
  yield* sql`INSERT INTO projection_projects VALUES ('project',null,'{"coordinatorThreadId":"coordinator"}')`;
  yield* sql`CREATE TABLE projection_threads(thread_id,project_id,pinned_at,deleted_at,archived_at)`;
  yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY,aggregate_kind,stream_id,event_id,event_type,command_id,payload_json,metadata_json)`;
  for (const [id, creator] of [
    ["coordinator", null],
    ["manager", "coordinator"],
    ["first", "manager"],
    ["second", "manager"],
  ] as const) {
    yield* sql`INSERT INTO projection_threads VALUES (${id},'project',${id === "manager" ? 1 : null},null,null)`;
    yield* sql`INSERT INTO orchestration_events VALUES (null,'thread',${id},${id},'thread.created',null,json_object('createdByThreadId',${creator}),'{}')`;
  }
  yield* sql`CREATE TABLE projection_turns(thread_id,pending_message_id,turn_id,state,completed_at)`;
  yield* sql`INSERT INTO projection_turns VALUES ('first','compile','t1','completed',${completed}),('second','verify','t2','running',null)`;
  // Explicit attempts and delivery provenance model the fields required by Activity.
  yield* sql`CREATE TABLE manager_phases(project_id DEFAULT 'project',manager_id DEFAULT 'manager',coordinator_id DEFAULT 'coordinator',
    assignment_id DEFAULT 'build',phase_id,attempt DEFAULT 3,decision_id DEFAULT 'decision',destination_id DEFAULT 'office',
    request_id PRIMARY KEY,next_worker_id,trigger_worker_id,trigger_request_id,trigger_turn_id,trigger_completed_at,
    trigger_sequence,adopted_at,adopted_turn_id,adopted_sequence,approved_sequence DEFAULT 5,accepted DEFAULT 1,
    source_json DEFAULT '{"threadId":"manager","replyTo":"manager","replyPath":["manager"]}',hold,stopped,blocker)`;
  yield* sql`INSERT INTO manager_phases(phase_id,request_id,next_worker_id) VALUES ('compile','compile','first')`;
  yield* sql`INSERT INTO manager_phases(phase_id,request_id,next_worker_id,trigger_worker_id,trigger_request_id,trigger_turn_id,
    trigger_completed_at,trigger_sequence,adopted_at,adopted_turn_id,adopted_sequence)
    VALUES ('verify','verify','second','first','compile','t1',${completed},6,${started},'t2',7)`;
  const push = agentPushId("first", "compile");
  yield* sql`INSERT INTO orchestration_events VALUES
    (6,'thread','manager','result','thread.message-sent',${push},json_object('messageId',${push},'source',json_object('kind','agent','threadId','first')),'{"delivery":"original"}'),
    (7,'thread','second','adoption','thread.session-set',null,json_object('session',json_object('status','running','activeTurnId','t2','updatedAt',${started})),'{"delivery":"original"}')`;
  return sql;
});

const check = (name: string, body: (sql: SqlClient.SqlClient) => Effect.Effect<void, unknown>) =>
  it.effect(name, () =>
    fixture.pipe(Effect.flatMap(body), Effect.provide(NodeSqliteClient.layerMemory())),
  );

check(
  "reads one persisted worker adoption after restart without writing",
  Effect.fnUntraced(function* (sql) {
    const before = yield* sql`SELECT total_changes() AS writes`;
    const result = yield* report(sql);
    assert.deepEqual(result, [
      {
        projectId: "project",
        owner: "manager",
        assignmentId: "build",
        phaseId: "compile",
        attempt: 3,
        completedAt: completed,
        state: "started",
        startedAt: started,
        elapsedMs: 2000,
        duplicateReceipts: 0,
        delayedReceipts: 0,
      },
    ]);
    assert.deepEqual(yield* report(sql), result);
    assert.deepEqual(yield* sql`SELECT total_changes() AS writes`, before);
  }),
);

check(
  "omits missing storage and unverifiable attempts",
  Effect.fnUntraced(function* (sql) {
    yield* sql`ALTER TABLE manager_phases DROP COLUMN attempt`;
    assert.isUndefined(yield* report(sql));
    yield* sql`DROP TABLE manager_phases`;
    assert.isUndefined(yield* report(sql));
  }),
);

check(
  "never counts command acceptance, manager adoption, a different request or multiple turns",
  Effect.fnUntraced(function* (sql) {
    yield* sql`UPDATE orchestration_events SET stream_id='manager' WHERE sequence=7`;
    assert.equal((yield* report(sql))?.[0]?.state, "unknown");
    yield* sql`UPDATE orchestration_events SET stream_id='second' WHERE sequence=7`;
    yield* sql`UPDATE projection_turns SET pending_message_id='other' WHERE thread_id='second'`;
    assert.equal((yield* report(sql))?.[0]?.state, "unknown");
    yield* sql`INSERT INTO projection_turns VALUES ('second','verify','t2','running',null),('second','verify','t3','running',null)`;
    assert.equal((yield* report(sql))?.[0]?.state, "unknown");
    yield* sql`DELETE FROM projection_turns WHERE thread_id='second'`;
    assert.equal((yield* report(sql))?.[0]?.state, "unknown");
  }),
);

check(
  "reports scoped waits only before acceptance and respects Stop",
  Effect.fnUntraced(function* (sql) {
    yield* sql`DELETE FROM projection_turns WHERE thread_id='second'`;
    yield* sql`DELETE FROM orchestration_events WHERE sequence=7`;
    yield* sql`UPDATE manager_phases SET accepted=0,adopted_at=null,adopted_turn_id=null,adopted_sequence=null,blocker='Waiting for verified worker results' WHERE request_id='verify'`;
    assert.equal((yield* report(sql))?.[0]?.reason, "dependency");
    yield* sql`UPDATE manager_phases SET blocker='capacity controller: drain' WHERE request_id='verify'`;
    assert.equal((yield* report(sql))?.[0]?.reason, "capacity");
    yield* sql`UPDATE manager_phases SET blocker='unrecognized' WHERE request_id='verify'`;
    assert.equal((yield* report(sql))?.[0]?.state, "unknown");
    yield* sql`UPDATE manager_phases SET hold='approval' WHERE request_id='verify'`;
    assert.equal((yield* report(sql))?.[0]?.reason, "hold");
    yield* sql`UPDATE manager_phases SET stopped='user' WHERE request_id='verify'`;
    assert.equal((yield* report(sql))?.[0]?.reason, "stopped");
  }),
);

check(
  "rejects cross-Project, destination and current creator mismatches",
  Effect.fnUntraced(function* (sql) {
    yield* sql`UPDATE manager_phases SET destination_id='elsewhere' WHERE request_id='compile'`;
    assert.isUndefined(yield* report(sql));
    yield* sql`UPDATE manager_phases SET destination_id='office',project_id='other' WHERE request_id='compile'`;
    assert.isUndefined(yield* report(sql));
    yield* sql`UPDATE manager_phases SET project_id='project'`;
    yield* sql`UPDATE orchestration_events SET payload_json='{"createdByThreadId":"other"}' WHERE stream_id='first'`;
    assert.isUndefined(yield* report(sql));
  }),
);

check(
  "does not promote a delayed, missing or out-of-order receipt",
  Effect.fnUntraced(function* (sql) {
    yield* sql`UPDATE orchestration_events SET metadata_json='{"delivery":"delayed"}' WHERE sequence=7`;
    const delayed = (yield* report(sql))?.[0];
    assert.equal(delayed?.state, "unknown");
    assert.equal(delayed?.delayedReceipts, 1);
    yield* sql`UPDATE orchestration_events SET metadata_json='{}' WHERE sequence=7`;
    assert.equal((yield* report(sql))?.[0]?.state, "unknown");
    yield* sql`UPDATE orchestration_events SET sequence=5,metadata_json='{"delivery":"original"}' WHERE sequence=7`;
    yield* sql`UPDATE manager_phases SET adopted_sequence=5 WHERE request_id='verify'`;
    assert.equal((yield* report(sql))?.[0]?.state, "unknown");
  }),
);

check(
  "counts a duplicated completion once and rejects unrelated trigger requests",
  Effect.fnUntraced(function* (sql) {
    yield* sql`INSERT INTO manager_phases(phase_id,request_id,next_worker_id,trigger_worker_id,trigger_request_id,trigger_turn_id,
    trigger_completed_at,trigger_sequence,accepted)
    VALUES ('other','other','second','first','compile','t1',${completed},6,0)`;
    const duplicate = yield* report(sql);
    assert.equal(duplicate?.length, 1);
    assert.equal(duplicate?.[0]?.state, "unknown");
    assert.equal(duplicate?.[0]?.duplicateReceipts, 1);
    yield* sql`UPDATE manager_phases SET trigger_request_id='unrelated' WHERE trigger_sequence=6`;
    assert.isUndefined(yield* report(sql));
  }),
);

check(
  "withholds unclassified results and recreated coordinator identities",
  Effect.fnUntraced(function* (sql) {
    yield* sql`UPDATE orchestration_events SET metadata_json='{}' WHERE sequence=6`;
    assert.isUndefined(yield* report(sql));
    yield* sql`UPDATE orchestration_events SET metadata_json='{"delivery":"original"}' WHERE sequence=6`;
    yield* sql`INSERT INTO orchestration_events VALUES (8,'thread','coordinator','replacement','thread.created',null,'{}','{}')`;
    assert.isUndefined(yield* report(sql));
  }),
);
