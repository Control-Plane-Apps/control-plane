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
  yield* sql`CREATE TABLE project_move_fences(project_id,move_id)`;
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
    assignment_id DEFAULT 'build',phase_id,results_json DEFAULT '[]',attempt DEFAULT 3,decision_id DEFAULT 'decision',destination_id DEFAULT 'office',
    request_id PRIMARY KEY,next_worker_id,trigger_worker_id,trigger_request_id,trigger_turn_id,trigger_completed_at,
    trigger_sequence,trigger_delivery,adopted_at,adopted_turn_id,adopted_sequence,adopted_delivery,attempt_sequence,approved_sequence DEFAULT 4,accepted DEFAULT 1,
    source_json DEFAULT '{"kind":"agent","threadId":"manager","replyTo":"manager","replyPath":["manager"]}',hold,stopped,blocker)`;
  yield* sql`INSERT INTO manager_phases(phase_id,request_id,next_worker_id,attempt_sequence) VALUES ('compile','compile','first',5)`;
  yield* sql`INSERT INTO manager_phases(phase_id,request_id,next_worker_id,trigger_worker_id,trigger_request_id,trigger_turn_id,
    trigger_completed_at,trigger_sequence,trigger_delivery,attempt_sequence,adopted_at,adopted_turn_id,adopted_sequence,adopted_delivery)
    VALUES ('verify','verify','second','first','compile','t1',${completed},6,'original',7,${started},'t2',8,'original')`;
  yield* sql`CREATE TABLE orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,status,result_sequence)`;
  yield* sql`INSERT INTO orchestration_command_receipts VALUES ('compile','thread','first','accepted',5),('verify','thread','second','accepted',7)`;
  const push = agentPushId("first", "compile");
  yield* sql`INSERT INTO orchestration_events VALUES
    (5,'thread','first','claim1','thread.turn-start-requested','compile','{"threadId":"first","messageId":"compile"}','{}'),
    (7,'thread','second','claim2','thread.turn-start-requested','verify','{"threadId":"second","messageId":"verify"}','{}'),
    (6,'thread','manager','result','thread.message-sent',${push},json_object('threadId','manager','messageId',${push},'source',json_object('kind','agent','threadId','first','replyPath',json_array('manager','first'))),'{"delivery":"original"}'),
    (8,'thread','second','adoption','thread.session-set',null,json_object('threadId','second','session',json_object('status','running','activeTurnId','t2','updatedAt',${started})),'{"delivery":"original"}')`;
  return sql;
});

const check = <E>(name: string, body: (sql: SqlClient.SqlClient) => Effect.Effect<void, E>) =>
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
    yield* sql`UPDATE manager_phases SET adopted_at=null,adopted_sequence=null,adopted_turn_id=null,adopted_delivery=null WHERE request_id='verify'`;
    assert.equal((yield* report(sql))?.[0]?.state, "unknown");
    yield* sql`UPDATE manager_phases SET adopted_at=${started},adopted_sequence=8,adopted_turn_id='t2',adopted_delivery='original' WHERE request_id='verify'`;
    yield* sql`UPDATE orchestration_events SET stream_id='manager' WHERE sequence=8`;
    assert.isUndefined(yield* report(sql));
    yield* sql`UPDATE orchestration_events SET stream_id='second' WHERE sequence=8`;
    yield* sql`UPDATE projection_turns SET pending_message_id='other' WHERE thread_id='second'`;
    assert.isUndefined(yield* report(sql));
    yield* sql`INSERT INTO projection_turns VALUES ('second','verify','t2','running',null),('second','verify','t3','running',null)`;
    assert.isUndefined(yield* report(sql));
    yield* sql`DELETE FROM projection_turns WHERE thread_id='second'`;
    assert.isUndefined(yield* report(sql));
  }),
);

check(
  "reports scoped waits only before acceptance and respects Stop",
  Effect.fnUntraced(function* (sql) {
    yield* sql`DELETE FROM projection_turns WHERE thread_id='second'`;
    yield* sql`DELETE FROM orchestration_events WHERE sequence=8`;
    yield* sql`UPDATE manager_phases SET accepted=0,attempt=null,attempt_sequence=null,adopted_delivery=null,adopted_at=null,adopted_turn_id=null,adopted_sequence=null,blocker='Waiting for verified worker results' WHERE request_id='verify'`;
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
    yield* sql`UPDATE orchestration_events SET metadata_json='{"delivery":"delayed"}' WHERE sequence=8`;
    yield* sql`UPDATE manager_phases SET adopted_delivery='delayed' WHERE request_id='verify'`;
    const delayed = (yield* report(sql))?.[0];
    assert.equal(delayed?.state, "unknown");
    assert.equal(delayed?.delayedReceipts, 1);
    yield* sql`UPDATE orchestration_events SET metadata_json='{}' WHERE sequence=8`;
    assert.isUndefined(yield* report(sql));
    yield* sql`UPDATE manager_phases SET adopted_delivery='original' WHERE request_id='verify'`;
    yield* sql`UPDATE manager_phases SET adopted_sequence=5 WHERE request_id='verify'`;
    assert.isUndefined(yield* report(sql));
  }),
);

check(
  "counts a duplicated completion once and rejects unrelated trigger requests",
  Effect.fnUntraced(function* (sql) {
    yield* sql`INSERT INTO manager_phases(phase_id,request_id,next_worker_id,trigger_worker_id,trigger_request_id,trigger_turn_id,
    trigger_completed_at,trigger_sequence,trigger_delivery,accepted,attempt)
    VALUES ('other','other','second','first','compile','t1',${completed},6,'original',0,null)`;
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
    yield* sql`INSERT INTO orchestration_events VALUES (9,'thread','coordinator','replacement','thread.created',null,'{}','{}')`;
    assert.isUndefined(yield* report(sql));
  }),
);

check(
  "rejects the entire snapshot when one in-scope handoff loses proof",
  Effect.fnUntraced(function* (sql) {
    const read = () =>
      makeManagerPhaseTurnover(sql).read({
        destinationId: "office",
        projects,
        asOf: Date.parse(started),
      });
    assert.isDefined(yield* read());
    yield* sql`INSERT INTO manager_phases(phase_id,request_id,next_worker_id,trigger_worker_id,trigger_request_id,trigger_turn_id,
    trigger_completed_at,trigger_sequence,trigger_delivery,accepted,attempt)
    VALUES ('another','another','second','first','missing','t1',${completed},6,'original',0,null)`;
    assert.isUndefined(yield* read());
    yield* sql`UPDATE manager_phases SET source_json=null WHERE request_id='another'`;
    assert.isUndefined(yield* read());
    yield* sql`UPDATE manager_phases SET destination_id='elsewhere' WHERE request_id='another'`;
    assert.isDefined(yield* read());
    yield* sql`UPDATE manager_phases SET trigger_completed_at='invalid' WHERE request_id='verify'`;
    assert.isUndefined(yield* read());
  }),
);

check(
  "requires the exact claim and accepted receipt for both phases",
  Effect.fnUntraced(function* (sql) {
    for (const id of ["compile", "verify"]) {
      yield* sql`UPDATE orchestration_command_receipts SET status='rejected' WHERE command_id=${id}`;
      assert.isUndefined(yield* report(sql));
      yield* sql`UPDATE orchestration_command_receipts SET status='accepted' WHERE command_id=${id}`;
      yield* sql`UPDATE manager_phases SET attempt=0 WHERE request_id=${id}`;
      assert.isUndefined(yield* report(sql));
      yield* sql`UPDATE manager_phases SET attempt=3 WHERE request_id=${id}`;
      yield* sql`UPDATE orchestration_events SET command_id='other' WHERE command_id=${id}`;
      assert.isUndefined(yield* report(sql));
      yield* sql`UPDATE orchestration_events SET command_id=${id} WHERE command_id='other'`;
    }
    assert.isDefined(yield* report(sql));
  }),
);

check(
  "does not pass linked, peer or rerouted results through local proof",
  Effect.fnUntraced(function* (sql) {
    for (const path of [
      "$.source.linkedResult",
      "$.source.clarificationOf",
      "$.source.replyTo",
      "$.source.replyPath[0]",
      "$.source.threadId",
      "$.threadId",
    ]) {
      yield* sql`UPDATE orchestration_events SET payload_json=json_set(payload_json,${path},'other') WHERE sequence=6`;
      assert.isUndefined(yield* report(sql));
      yield* sql`UPDATE orchestration_events SET payload_json=json_object('threadId','manager','messageId',command_id,'source',json_object('kind','agent','threadId','first','replyPath',json_array('manager','first'))) WHERE sequence=6`;
    }
    assert.isDefined(yield* report(sql));
  }),
);

check(
  "requires the exact declared result and suppresses evidence across a move",
  Effect.fnUntraced(function* (sql) {
    yield* sql`UPDATE manager_phases SET results_json=json_array(json_object('workerId','first','requestId','other','push',${agentPushId("first", "compile")})) WHERE request_id='verify'`;
    assert.isUndefined(yield* report(sql));
    yield* sql`UPDATE manager_phases SET results_json=json_set(results_json,'$[0].requestId','compile') WHERE request_id='verify'`;
    assert.isDefined(yield* report(sql));
    yield* sql`INSERT INTO project_move_fences VALUES ('project','move')`;
    assert.isUndefined(yield* report(sql));
    yield* sql`DELETE FROM project_move_fences`;
    assert.isDefined(yield* report(sql));
    yield* sql`UPDATE orchestration_command_receipts SET result_sequence=8 WHERE command_id='verify'`;
    assert.isUndefined(yield* report(sql));
  }),
);

check(
  "reports the pending attempt wait and its own causal release only",
  Effect.fnUntraced(function* (sql) {
    yield* sql`DELETE FROM projection_turns WHERE thread_id='second'`;
    yield* sql`DELETE FROM orchestration_events WHERE sequence>=7`;
    yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id='verify'`;
    yield* sql`UPDATE manager_phases SET accepted=0,attempt=null,attempt_sequence=null,
      adopted_at=null,adopted_turn_id=null,adopted_sequence=null,adopted_delivery=null,
      blocker='capacity controller: drain' WHERE request_id='verify'`;
    yield* sql`CREATE TABLE manager_phase_claims(request_id,attempt,project_id,assignment_id,phase_id,manager_id,decision_id,destination_id,target_id,not_delivered, PRIMARY KEY(request_id,attempt))`;
    const base = {
      projectId: "project",
      peerProjectId: "peer",
      destinationId: "office",
      assignmentId: "build",
      owner: "manager",
      decisionId: "decision",
    };
    const now = Date.parse(started);
    const sample = {
      environmentId: "office",
      boot: "boot",
      generation: "g",
      sampledAt: now - 100,
      expiresAt: now + 100,
      state: "drain" as const,
      available: { bytes: 0, millicores: 0 },
      projects: {},
      accounted: {},
    };
    const scope = {
      ...base,
      workerId: "second",
      requestId: "verify",
      phaseId: "verify",
      attempt: 1,
    };
    const reader = makeManagerPhaseTurnover(sql, () => ({
      current: sample,
      inspection: {
        sample,
        scope,
        observationId: "wait",
        sequence: 10,
        inspectedAt: now - 50,
        claims: [],
      },
      release: {
        scope,
        observationId: "wait",
        decisionId: "decision",
        receiptId: "release",
        sequence: 11,
        releasedAt: "2026-12-16T10:00:01.975Z",
      },
    }));
    const query = { destinationId: "office", projects, asOf: now };
    const result = yield* reader.read(query);
    assert.deepEqual(result?.capacityObservations, [
      {
        ...base,
        phaseId: "verify",
        attempt: 1,
        observedAt: "2026-12-16T10:00:01.950Z",
        validUntil: "2026-12-16T10:00:02.100Z",
        observationId: "wait",
        sequence: 10,
        release: {
          observationId: "wait",
          decisionId: "decision",
          receiptId: "release",
          sequence: 11,
          releasedAt: "2026-12-16T10:00:01.975Z",
        },
      },
    ]);
    assert.isUndefined((yield* makeManagerPhaseTurnover(sql).read(query))?.capacityObservations);
    yield* sql`INSERT INTO manager_phase_claims VALUES ('verify',1,'project','build','verify','manager','decision','office','second',null)`;
    const invalid = yield* reader.read(query);
    assert.isDefined(invalid);
    assert.isUndefined(invalid?.capacityObservations);
  }),
);
