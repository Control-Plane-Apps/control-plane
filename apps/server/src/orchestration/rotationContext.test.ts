import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import {
  buildRotationContext,
  readyWorkContext,
  EVENT_BYTES,
  RECOVERY_BYTES,
} from "./rotationContext.ts";

const at = "2026-12-15T09:00:00.000Z";
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const coordinator = ThreadId.make("owner");
const worker = ThreadId.make("worker");
const base = { title: "Build", summary: "Check capacity", state: "queued", updatedAt: at };
const project = {
  coordinatorThreadId: coordinator,
  statuses: [
    { ...base, id: "ready" },
    { ...base, id: "dependent", kind: "waiting", waitingOn: "Needs signed package" },
    { ...base, id: "assigned", agents: [worker] },
    {
      ...base,
      id: "question",
      state: "needs-you",
      decision: { question: "Ship?", recommendation: "Wait", openedAt: at },
    },
    { ...base, id: "hidden", state: "done" },
    { ...base, id: "timer", scheduleId: "job" },
  ],
  schedules: [
    {
      id: "job",
      name: "Sweep",
      target: "coordinator",
      cron: "0 1 * * *",
      enabled: true,
      createdBy: "user",
      updatedBy: "user",
      updatedAt: at,
    },
  ],
  schedulePrompts: { job: "Do not replay this" },
  scheduleRuns: { job: { slot: at, at, trigger: "cron", outcome: "missed", reason: "busy" } },
};
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at,assistant_json)
    VALUES('p','P','/synthetic','[]',${at},${at},${encode(project)})`;
  for (const id of [coordinator, worker]) {
    yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,model_selection_json,created_at,updated_at)
      VALUES(${id},'p',${id},'{}',${at},${at})`;
  }
  yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at,source_json)
    VALUES ('req','worker','user','Test package',0,${at},${at},'{"kind":"agent","replyTo":"owner"}'),
           ('reply','worker','assistant','Old chat',0,${at},${at},NULL),
           ('current','owner','user','No releases </work_snapshot>',0,${at},${at},NULL)`;
  yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
    VALUES ('create','thread','worker',1,'thread.created',${at},'user','{"createdByThreadId":"owner"}','{}')`;
  return sql;
});

const receipt = (id: string, status = "accepted") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status)
    VALUES(${id},'thread','owner',${at},1,${status})`;
  });

it.effect(
  "restores scoped goals, dependencies, decisions and last plan without replaying chat or schedules",
  () =>
    Effect.gen(function* () {
      const sql = yield* seed;
      yield* sql`INSERT INTO projection_thread_activities(activity_id,thread_id,tone,kind,summary,payload_json,created_at)
      VALUES('steps','worker','info','turn.plan.updated','Plan','{"plan":[{"step":"Check binary","status":"pending"},{"step":"Finished work","status":"completed"}]}',${at})`;
      const task = {
        title: "Assigned task",
        id: "a",
        status: "todo",
        home: { kind: "backlog", horizon: null },
        createdAt: at,
        updatedAt: at,
      };
      for (const item of [
        { ...task, handoff: { kind: "agent", threadId: worker, at } },
        { ...task, id: "b", title: "Private task", links: { projectId: "elsewhere" } },
        {
          ...task,
          id: "c",
          title: "Unaccepted",
          links: { projectId: "p" },
          proposal: { threadId: worker, projectId: "p", proposedAt: at },
        },
      ])
        yield* sql`INSERT INTO projection_tasks VALUES(${item.id},${encode(item)},${at})`;
      const read = buildRotationContext({ threadId: coordinator });
      const context = yield* read;
      assert.equal(yield* read, context);
      for (const value of [
        '"review":["ready"]',
        "Needs signed package",
        "Ship?",
        "missed",
        '"owner":"worker"',
      ])
        assert.include(context, value);
      for (const value of [
        "hidden",
        "timer",
        "Do not replay this",
        "Private task",
        "Unaccepted",
        "No releases",
        "Test package",
      ])
        assert.notInclude(context, value);
      const agent = yield* buildRotationContext({ threadId: worker });
      for (const value of ["Assigned task", "req", "Check binary", "assigned"])
        assert.include(agent, value);
      for (const value of [
        "Old chat",
        "Finished work",
        "Test package",
        "Private task",
        "Ship?",
        "No releases",
        "Needs signed package",
      ])
        assert.notInclude(agent, value);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("honors Stop, outstanding approvals and a late receipt, without writing receipts", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const read = readyWorkContext({ threadId: coordinator, messageId: "cp-push:worker:req" });
    assert.include(yield* read, '"requestId":"req"');
    yield* receipt("cp-agent-stop:owner:worker:req", "rejected");
    assert.include(yield* read, '"requestId":"req"');
    yield* sql`UPDATE orchestration_command_receipts SET status='accepted'`;
    assert.notInclude(yield* read, '"requestId":"req"');
    assert.include(yield* read, '"stopped":["req"]');
    yield* sql`INSERT INTO projection_pending_approvals(request_id,thread_id,status,created_at)
       VALUES('approval','owner','pending',${at})`;
    assert.include(yield* read, '"review":[]');
    assert.include(yield* read, '"requestId":"approval"');
    yield* receipt("cp-push:worker:req");
    assert.notInclude(yield* read, '"requestId":"req"');
    assert.deepStrictEqual(yield* sql`SELECT COUNT(*) AS n FROM orchestration_command_receipts`, [
      { n: 2 },
    ]);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("reconstructs held deliveries once and skips already started or foreign messages", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const read = buildRotationContext({ threadId: coordinator });
    yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at)
      VALUES ('cp-send:owner:held','owner','user','held',0,${at},${at})`;
    assert.include(yield* read, '"deliveries":[]');
    yield* receipt("cp-send:owner:held");
    assert.include(yield* read, '"messageId":"cp-send:owner:held"');
    yield* receipt("cp-start:cp-send:owner:held");
    assert.include(yield* read, '"deliveries":[]');
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("fails closed on missing, oversized or moving work and leaves normal turns alone", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    assert.equal(yield* readyWorkContext({ threadId: worker, messageId: "normal" }), "");
    yield* Effect.flip(buildRotationContext({ threadId: ThreadId.make("missing") }));
    const read = buildRotationContext({ threadId: coordinator });
    yield* sql`UPDATE projection_threads SET title=${"a".repeat(33000)} WHERE thread_id='owner'`;
    assert.include((yield* Effect.flip(read)).message, "budget");
    yield* sql`INSERT INTO project_move_fences(project_id,move_id) VALUES('p','move')`;
    assert.include((yield* Effect.flip(read)).message, "unavailable");
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "reviews a completed dependency only after delivery and withdraws it on reassignment",
  () =>
    Effect.gen(function* () {
      const sql = yield* seed;
      const read = readyWorkContext({ threadId: coordinator, messageId: "cp-push:worker:req" });
      yield* sql`UPDATE projection_threads SET latest_turn_id = 'done' WHERE thread_id='worker'`;
      yield* sql`INSERT INTO projection_turns(thread_id,turn_id,pending_message_id,state,requested_at,completed_at,checkpoint_files_json)
      VALUES ('worker','done','req','completed',${at},${at},'[]')`;
      assert.include(yield* read, '"review":[]');
      yield* receipt("cp-push:worker:req");
      assert.include(yield* read, '"review":["assigned"]');
      yield* sql`INSERT INTO projection_turns(thread_id,state,requested_at,checkpoint_files_json)
      VALUES ('worker','pending',${at},'[]')`;
      assert.include(yield* read, '"review":[]');
      yield* sql`DELETE FROM projection_turns WHERE state='pending'`;
      yield* sql`UPDATE projection_threads SET pending_approval_count=1 WHERE thread_id='worker'`;
      assert.include(yield* read, '"review":[]');
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("keeps Assistant task access off unless enabled and omits peer tasks", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const task = {
      id: "a",
      title: "Private job",
      status: "todo",
      home: { kind: "backlog", horizon: null },
      createdAt: at,
      updatedAt: at,
      links: { projectId: "p", threadId: worker },
    };
    yield* sql`INSERT INTO projection_tasks VALUES('a',${encode(task)},${at})`;
    assert.notInclude(yield* buildRotationContext({ threadId: worker }), "Private job");
    assert.include(yield* buildRotationContext({ threadId: coordinator }), "Private job");
    yield* sql`UPDATE projection_projects SET assistant_json=${encode({ ...project, scope: "global" })}`;
    assert.notInclude(yield* buildRotationContext({ threadId: coordinator }), "Private job");
    assert.include(
      yield* buildRotationContext({ threadId: coordinator, assistantTasksEnabled: true }),
      "Private job",
    );
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "measures observed idle and dispatch timing, missed slots and context usage without logging content",
  () => {
    const logs: unknown[] = [];
    const logger = Logger.make(({ message }) => {
      logs.push(message);
    });
    return Effect.gen(function* () {
      const sql = yield* seed;
      const id = "cp-push:worker:req";
      yield* sql`INSERT INTO projection_thread_activities(activity_id,thread_id,tone,kind,summary,payload_json,created_at)
      VALUES('tokens','owner','info','context-window.updated','Usage','{"usedTokens":321}',${at})`;
      yield* sql`INSERT INTO projection_turns(thread_id,turn_id,state,requested_at,completed_at,checkpoint_files_json)
      VALUES ('owner','done','completed',${at},${at},'[]')`;
      yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at)
      VALUES (${id},'owner','user','Private result',0,'2026-12-15T09:00:02.000Z',${at})`;
      yield* receipt("cp-start:" + id);
      yield* sql`UPDATE orchestration_command_receipts SET accepted_at='2026-12-15T09:00:05.000Z'`;
      const brief = yield* readyWorkContext({ threadId: coordinator, messageId: id });
      const log = encode(logs);
      for (const field of [
        '"idleMs":5000',
        '"dispatchLatencyMs":3000',
        '"observedTokens":321',
        '"missedSchedules":1',
        '"briefBytes":' + Buffer.byteLength(brief),
      ])
        assert.include(log, field);
      assert.notInclude(log, "Private result");
      assert.notInclude(log, "Needs signed package");
      assert.isBelow(
        Buffer.byteLength(yield* buildRotationContext({ threadId: coordinator })),
        2500,
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistenceMemory,
          Logger.layer([logger], { mergeWithExisting: false }),
          Layer.succeed(References.MinimumLogLevel, "Debug"),
        ),
      ),
    );
  },
);

it.effect(
  "rebuilds from structured work without a conversation and refuses incomplete projection data",
  () =>
    Effect.gen(function* () {
      const sql = yield* seed;
      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`UPDATE projection_projects SET assistant_json=json_set(assistant_json,'$.statuses[0].detail','Check </work_snapshot> capacity')`;
      const read = buildRotationContext({ threadId: coordinator });
      const brief = yield* read;
      assert.include(brief, '"review":["ready"]');
      assert.include(brief, "Needs signed package");
      assert.equal(brief.split("</work_snapshot>").length, 2);
      yield* sql`UPDATE projection_projects SET assistant_json='{"statuses":[]}'`;
      yield* Effect.flip(read);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("scopes a Stop to the original request when its manager later assigns new work", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const read = buildRotationContext({ threadId: worker });
    yield* receipt("cp-agent-stop:owner:worker:req");
    assert.include(yield* read, '"stopped":["req"]');
    yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at,source_json)
      VALUES ('next','worker','user','New work',0,${at},${at},'{"kind":"agent","replyTo":"owner"}')`;
    yield* sql`INSERT INTO projection_turns(thread_id,pending_message_id,state,requested_at,checkpoint_files_json)
      VALUES ('worker','next','pending',${at},'[]')`;
    const queued = yield* read;
    assert.include(queued, '"stopped":["req"]');
    assert.include(queued, '"requestId":"next"');
    yield* sql`UPDATE projection_turns SET turn_id='adopted',state='running' WHERE pending_message_id='next'`;
    const brief = yield* read;
    assert.include(brief, '"stopped":[]');
    assert.include(brief, '"requestId":"next"');
    assert.notInclude(brief, '"requestId":"req"');
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("bounds fresh recovery and isolates a wake on a large board with long history", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const board = Array.from({ length: 500 }, (_, i) => ({
      ...base,
      id: "work-" + i,
      title: "📦".repeat(300),
      summary: "Internal note ".repeat(50),
      kind: "waiting",
      waitingOn: "Hold for user " + i,
    }));
    yield* sql`UPDATE projection_projects SET assistant_json=${encode({ ...project, statuses: [...project.statuses, ...board] })}`;
    yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000)
      INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at)
      SELECT 'log-'||i,'owner','assistant','Historical output '||i,0,${at},${at} FROM n`;
    yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<100)
      INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at,source_json)
      SELECT 'ask-'||i,'worker','user','Private ask '||i,0,${at},${at},'{"kind":"agent","replyTo":"owner"}' FROM n`;
    yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<100)
      INSERT INTO projection_tasks(task_id,task_json,updated_at)
      SELECT 'task-'||i,json_object('id','task-'||i,'title','Linked task','home',json_object('kind','backlog','horizon',NULL),
        'status','todo','links',json_object('projectId','p'),'createdAt',${at},'updatedAt',${at}),${at} FROM n`;
    const brief = yield* buildRotationContext({ threadId: coordinator });
    assert.isAtMost(Buffer.byteLength(brief), RECOVERY_BYTES);
    assert.include(brief, '"holdUntilVerified":{"count":502');
    assert.include(brief, '"review":[]');
    assert.include(brief, '"overflow"');
    assert.include(brief, '"from":"work-');
    assert.include(brief, '"active":{"id":"assigned","owner":"worker"}');
    assert.include(brief, '"from":"ask-');
    assert.include(brief, '"from":"task-');
    for (const text of ["Internal note", "Historical output", "Private ask", "work-499"])
      assert.notInclude(brief, text);
    const delta = yield* readyWorkContext({
      threadId: coordinator,
      messageId: "cp-status:p:dependent:stalled:12",
    });
    assert.isAtMost(Buffer.byteLength(delta), EVENT_BYTES);
    assert.include(delta, "Needs signed package");
    for (const text of ["Ship?", "work-", "assigned", "ask-", "task-", "ready"])
      assert.notInclude(delta, text);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("blocks continuation when mandatory safety records cannot fit", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<120)
      INSERT INTO projection_pending_approvals(request_id,thread_id,status,created_at)
      SELECT 'approval-'||i,'owner','pending',${at} FROM n`;
    assert.include(
      (yield* Effect.flip(buildRotationContext({ threadId: coordinator }))).message,
      "budget",
    );
    const delta = yield* readyWorkContext({
      threadId: coordinator,
      messageId: "cp-push:worker:req",
    });
    assert.include(delta, "Hold follow-through");
    assert.notInclude(delta, "review");
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("uses latest restored creator over reply recipient and blocks unavailable managers", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    yield* receipt("cp-push:worker:req");
    yield* sql`UPDATE projection_threads SET latest_turn_id='done' WHERE thread_id='worker'`;
    yield* sql`INSERT INTO projection_turns(thread_id,turn_id,pending_message_id,state,requested_at,completed_at,checkpoint_files_json)
      VALUES ('worker','done','req','completed',${at},${at},'[]')`;
    const delta = readyWorkContext({ threadId: coordinator, messageId: "cp-push:worker:req" });
    assert.include(yield* delta, '"review":["assigned"]');
    yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
      VALUES ('restore','thread','worker',2,'thread.history-restored',${at},'user','{"event":{"type":"thread.created","payload":{"createdByThreadId":"mgr"}}}','{}')`;
    const blocked = yield* delta;
    assert.include(blocked, '"creatorThreadId":"mgr"');
    assert.include(blocked, '"blocked":"manager unavailable"');
    assert.include(blocked, '"review":[]');
    yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,model_selection_json,created_at,updated_at,pinned_at)
      VALUES ('mgr','p','Manager','{}',${at},${at},${at})`;
    assert.include(yield* delta, '"review":["assigned"]');
    yield* sql`UPDATE projection_threads SET archived_at=${at} WHERE thread_id='mgr'`;
    assert.include(yield* delta, '"blocked":"manager unavailable"');
    yield* sql`DELETE FROM orchestration_events`;
    assert.include(yield* delta, '"creatorThreadId":null');
    assert.include(yield* delta, '"review":[]');
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("scopes linked creators to the home project and keeps absent owners blocked", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    yield* sql`UPDATE projection_projects SET assistant_json=${encode({ ...project, statuses: [{ ...base, id: "placed", agents: ["remote"] }] })}`;
    const input = { threadId: coordinator, messageId: "cp-push:remote:request" };
    const linked = {
      homeProjectId: "p",
      threadId: "remote",
      creatorThreadId: coordinator,
      state: "open",
      lastPhase: "completed",
    } as const;
    // A linked result later in a batch must carry its own hold, even
    // when the batch head has no placement or Status link.
    const head = "cp-push:other:prior";
    const mixed = yield* readyWorkContext({
      threadId: coordinator,
      messageId: head,
      batch: [head, input.messageId],
      linkedWorkers: [{ ...linked, unreachableSince: at }],
    });
    assert.include(mixed, '"blocked":"worker unavailable"');
    assert.include(mixed, '"review":[]');
    const missing = yield* readyWorkContext({
      ...input,
      linkedWorkers: [{ ...linked, homeProjectId: "other", creatorThreadId: "secret" }],
    });
    assert.include(missing, '"blocked":"manager unavailable"');
    assert.notInclude(missing, "secret");
    const brief = yield* buildRotationContext({ threadId: coordinator, linkedWorkers: [linked] });
    assert.include(brief, '"workerId":"remote","creatorThreadId":"owner"');
    const unavailable = yield* readyWorkContext({
      ...input,
      linkedWorkers: [{ ...linked, creatorThreadId: "gone" }],
    });
    assert.include(unavailable, '"blocked":"manager unavailable"');
    assert.include(unavailable, '"review":[]');
    assert.include(
      yield* readyWorkContext({ ...input, linkedWorkers: [{ ...linked, unreachableSince: at }] }),
      '"blocked":"worker unavailable"',
    );
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("distinguishes accepted unadopted starts from dropped sends and actual turns", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const read = buildRotationContext({ threadId: coordinator });
    yield* receipt("cp-start:req");
    assert.notInclude(yield* read, "awaitingAdoption");
    yield* sql`INSERT INTO projection_turns(thread_id,pending_message_id,state,requested_at,checkpoint_files_json)
      VALUES('worker','req','pending','2020-01-01T00:00:00.000Z','[]')`;
    assert.include(yield* read, '"awaitingAdoption":[{"workerId":"worker","messageId":"req"}]');
    yield* sql`INSERT INTO projection_thread_activities(activity_id,thread_id,tone,kind,summary,payload_json,created_at)
      VALUES('drop','worker','info','agent-send.dropped','Dropped','{"messageId":"req","stoppedBy":"owner"}',${at})`;
    const dropped = yield* read;
    assert.notInclude(dropped, "awaitingAdoption");
    assert.notInclude(dropped, '"requestId":"req"');
    yield* sql`DELETE FROM projection_thread_activities`;
    yield* sql`UPDATE projection_turns SET turn_id='adopted',state='running' WHERE pending_message_id='req'`;
    const adopted = yield* read;
    assert.notInclude(adopted, "awaitingAdoption");
    assert.include(adopted, '"requestId":"req"');
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "keeps creator on a delivered result after its status has closed and excludes unrelated pending input",
  () =>
    Effect.gen(function* () {
      const sql = yield* seed;
      yield* sql`UPDATE projection_projects SET assistant_json='{"coordinatorThreadId":"owner"}'`;
      yield* receipt("cp-push:worker:req");
      yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at,source_json)
      VALUES('cp-push:worker:req','owner','user','Private result',0,${at},${at},'{"kind":"agent","threadId":"worker"}')`;
      yield* sql`INSERT INTO projection_turns(thread_id,pending_message_id,state,requested_at,checkpoint_files_json)
      VALUES('owner','current','pending',${at},'[]')`;
      const delta = yield* readyWorkContext({
        threadId: coordinator,
        messageId: "cp-push:worker:req",
      });
      assert.include(delta, '"workerId":"worker","creatorThreadId":"owner"');
      assert.notInclude(delta, "Private result");
      assert.notInclude(delta, "awaitingAdoption");
      assert.isAtMost(Buffer.byteLength(delta), EVENT_BYTES);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "marks an old accepted Assistant ask pending without treating its recipient as a worker",
  () =>
    Effect.gen(function* () {
      const sql = yield* seed;
      const id = "cp-send:owner:ask:abc123:unique";
      yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at,source_json)
      VALUES(${id},'owner','user','Private question',0,${at},${at},'{"kind":"agent","replyTo":"assistant"}')`;
      yield* receipt(id);
      yield* receipt("cp-start:" + id);
      yield* sql`INSERT INTO projection_turns(thread_id,pending_message_id,state,requested_at,checkpoint_files_json)
      VALUES('owner',${id},'pending','2020-01-01T00:00:00.000Z','[]')`;
      const brief = yield* buildRotationContext({ threadId: coordinator });
      assert.include(brief, '"awaitingAdoption":[{"workerId":"owner","messageId":"' + id + '"}]');
      assert.include(brief, '"review":[]');
      assert.notInclude(brief, '"workerId":"owner","creatorThreadId"');
      assert.notInclude(brief, "Private question");
      assert.isAtMost(Buffer.byteLength(brief), RECOVERY_BYTES);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);
