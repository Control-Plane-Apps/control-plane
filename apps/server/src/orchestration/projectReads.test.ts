import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId, type ProjectStatus } from "@cp/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../persistence/Layers/Sqlite.ts";
import { assignmentEvidence, readEach, readInPieces } from "./assignmentReceipts.ts";
import { currentHandoffs, handoffAgents, handoffStatus, type Handoff } from "./handoffRecovery.ts";

const NOW = "2026-12-01T12:00:00.000Z";
const PROJECT = ProjectId.make("project");
const HOME = ThreadId.make("coordinator");

/** Two workers with enough follow-ups that each is read in its own statement. */
const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at,assistant_json)
    VALUES(${PROJECT},'Project','/tmp/project','[]',${NOW},${NOW},${`{"coordinatorThreadId":"${HOME}"}`})`;
  yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at)
    VALUES(${HOME},${PROJECT},'Coordinator',${NOW},${NOW})`;
  for (const worker of ["first", "second"]) {
    yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at,created_by_thread_id)
      VALUES(${worker},${PROJECT},${worker},${NOW},${NOW},${HOME})`;
    yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at,source_json)
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<150)
      SELECT CASE i WHEN 0 THEN 'cp-agent-message:' ELSE 'cp-send:' END||${worker}||':'||i,${worker},'user','Step '||i,0,${NOW},${NOW},
        json_object('kind','agent','threadId',${HOME},'replyTo',${HOME},'assignmentVersion',1,'assignmentFollowUp',json(iif(i,'true','false')))
      FROM n`;
  }
  return sql;
});

const storeEvent = (
  sql: SqlClient.SqlClient,
  kind: string,
  stream: string,
  type: string,
  payload = "{}",
) =>
  sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
    SELECT 'event:'||count(*),${kind},${stream},count(*),${type},${NOW},'server',${payload},'{}' FROM orchestration_events`;

const status = (fields: Partial<ProjectStatus>): ProjectStatus => ({
  id: "row" as ProjectStatus["id"],
  title: "Row",
  summary: "Working",
  state: "working",
  kind: "in-progress",
  updatedAt: NOW,
  ...fields,
});

it.effect("reads only the assignments of the agents on the board", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    // SQLite fails on this payload, so reading the second worker's history fails.
    yield* sql`INSERT INTO projection_thread_activities(activity_id,thread_id,tone,kind,summary,payload_json,created_at)
      VALUES('broken','second','error','provider.turn.start.failed','Failed','not json',${NOW})`;
    const all = yield* Effect.exit(currentHandoffs(sql, [], PROJECT, true));
    assert.strictEqual(all._tag, "Failure");
    const rows = yield* currentHandoffs(sql, [], PROJECT, true, new Set(["first"]));
    assert.deepStrictEqual(
      rows.map((row) => [row.target, row.request, row.version]),
      [["first", "cp-send:first:150", 151]],
    );
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("keeps a manager's workers, but not every worker, when the board names their owner", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    yield* sql`UPDATE projection_threads SET pinned_at=${NOW} WHERE thread_id='first'`;
    yield* sql`UPDATE projection_threads SET created_by_thread_id='first' WHERE thread_id='second'`;
    yield* sql`UPDATE projection_thread_messages SET source_json=json_set(source_json,'$.threadId','first','$.replyTo','first') WHERE thread_id='second'`;
    const targets = (agent: string) =>
      currentHandoffs(sql, [], PROJECT, true, new Set([agent])).pipe(
        Effect.map((rows) => rows.map((row) => String(row.target))),
      );
    assert.deepStrictEqual(yield* targets("first"), ["first", "second"]);
    assert.deepStrictEqual(yield* targets("second"), ["second"]);
    assert.deepStrictEqual(yield* targets(HOME), []);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("lets others in between workers without mixing two states", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    let writes = 0;
    // Both workers always settle and reopen together, so an answer with one of each is mixed.
    const writer = yield* Effect.forkChild(
      Effect.gen(function* () {
        for (;;) {
          yield* sql.withTransaction(
            Effect.andThen(
              sql`UPDATE projection_threads SET settled_at=CASE WHEN settled_at IS NULL THEN ${NOW} END WHERE thread_id<>${HOME}`,
              storeEvent(sql, "thread", "first", "thread.settled"),
            ),
          );
          writes++;
          yield* Effect.yieldNow;
        }
      }),
    );
    for (let read = 0; read < 4; read++) {
      const before = writes;
      const rows = yield* currentHandoffs(sql, [], PROJECT);
      assert.lengthOf(rows, 2);
      assert.isAbove(writes, before);
      assert.strictEqual(rows[0]!.reason, rows[1]!.reason);
    }
    // Inside a transaction nothing else may run until the read is done.
    const before = writes;
    const inside = yield* sql.withTransaction(
      Effect.map(currentHandoffs(sql, [], PROJECT), (rows) => [rows.length, writes]),
    );
    assert.strictEqual(inside[0], 2);
    assert.isAtMost(inside[1]! - before, 1);
    yield* Fiber.interrupt(writer);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("does not mix two states when Effect switches fibers inside a single batch", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    // One message each, so both workers fit in one statement and the read never pauses.
    yield* sql`DELETE FROM projection_thread_messages WHERE message_id GLOB 'cp-send:*'`;
    yield* storeEvent(sql, "thread", HOME, "thread.session-stop-requested");
    yield* sql`UPDATE projection_threads SET settled_at=${NOW} WHERE thread_id<>${HOME}`;
    // Whether the coordinator's Stop applies and the workers' settled state always change together.
    const flip = (closed: boolean) =>
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE orchestration_events SET occurred_at=${closed ? NOW : "2026-11-30T12:00:00.000Z"}
            WHERE event_type='thread.session-stop-requested'`;
          yield* sql`UPDATE projection_threads SET settled_at=${closed ? NOW : null} WHERE thread_id<>${HOME}`;
          yield* storeEvent(sql, "thread", "first", "thread.settled");
        }),
      );
    let during = 0;
    let closed = true;
    // Each round makes one change, a little later in the read than the round before.
    for (let turns = 0; turns < 120; turns++) {
      closed = !closed;
      let reading = true;
      const writer = yield* Effect.forkChild(
        Effect.gen(function* () {
          for (let turn = 0; turn < turns; turn++) yield* Effect.yieldNow;
          yield* flip(closed);
          if (reading) during++;
        }),
      );
      const rows = yield* assignmentEvidence(sql, PROJECT, HOME, [], true).pipe(
        Effect.provideService(Scheduler.MaxOpsBeforeYield, 8),
      );
      reading = false;
      assert.lengthOf(rows, 2);
      for (const row of rows)
        assert.strictEqual(row.reason !== null, row.stopped !== null, `after ${turns} turns`);
      yield* Fiber.join(writer);
    }
    assert.isAbove(during, 0);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("never pauses inside a transaction", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    let turns = 0;
    const other = yield* Effect.forkChild(
      Effect.forever(Effect.andThen(Effect.sync(() => turns++), Effect.yieldNow)),
    );
    const seen = readEach(sql, [1, 2, 3], () => Effect.sync(() => turns)).pipe(
      Effect.map((values) => new Set(values).size),
    );
    assert.strictEqual(yield* seen, 3);
    assert.strictEqual(yield* sql.withTransaction(seen), 1);
    const paused: boolean[] = [];
    yield* sql.withTransaction(
      readInPieces(sql, PROJECT, (pause) => {
        paused.push(pause !== null);
        return storeEvent(sql, "thread", "first", "thread.settled");
      }),
    );
    assert.deepStrictEqual(paused, [false]);
    yield* Fiber.interrupt(other);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("starts over for a write from another connection", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = `${yield* fs.makeTempDirectoryScoped()}/state.sqlite`;
    const mine = yield* Layer.build(makeSqlitePersistenceLive(file));
    const theirs = yield* Layer.build(makeSqlitePersistenceLive(file));
    const sql = yield* setup.pipe(Effect.provide(mine));
    const other = yield* SqlClient.SqlClient.pipe(Effect.provide(theirs));
    const attempts = (write: Effect.Effect<unknown, unknown>) =>
      Effect.gen(function* () {
        const paused: boolean[] = [];
        yield* readInPieces(sql, PROJECT, (pause) => {
          paused.push(pause !== null);
          return write;
        });
        return paused;
      });
    // No event and no changed count: only the connection tells.
    const rename = (on: SqlClient.SqlClient) =>
      on`UPDATE projection_threads SET title=title||'.' WHERE thread_id='first'`;
    assert.deepStrictEqual(yield* attempts(rename(sql)), [true]);
    assert.deepStrictEqual(yield* attempts(rename(other)), [true, true, false]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("starts over only for a change that can alter the assignments", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at)
      VALUES('elsewhere','other','Elsewhere',${NOW},${NOW})`;
    const activity = (kind: string) => `{"activity":{"kind":"${kind}"}}`;
    const message = (role: string, streaming: boolean) =>
      `{"role":"${role}","streaming":${streaming}}`;
    const thread = (type: string, payload?: string, stream = "first") =>
      storeEvent(sql, "thread", stream, "thread." + type, payload);
    const cases: [string, ReturnType<typeof thread>, boolean][] = [
      ["tool activity", thread("activity-appended", activity("tool.updated")), false],
      ["streamed text", thread("message-sent", message("assistant", true)), false],
      ["another Project's agent", thread("settled", "{}", "elsewhere"), false],
      ["another Project", storeEvent(sql, "project", "other", "project.meta-updated"), false],
      ["a task", storeEvent(sql, "task", "task", "task.updated"), false],
      ["a receipt", thread("activity-appended", activity("agent.assignment.receipt")), true],
      ["a question", thread("activity-appended", activity("user-input.requested")), true],
      ["a request", thread("message-sent", message("user", false)), true],
      ["a finished answer", thread("message-sent", message("assistant", false)), true],
      ["a turn's end", thread("session-set"), true],
      ["an unknown event", thread("something-new"), true],
      ["an unknown thread", thread("settled", "{}", "missing"), true],
      ["a Stop elsewhere", thread("session-stop-requested", "{}", "elsewhere"), true],
      ["an interrupt elsewhere", thread("turn-interrupt-requested", "{}", "elsewhere"), true],
      ["a new thread elsewhere", thread("created", "{}", "elsewhere"), true],
      ["restored history elsewhere", thread("history-restored", "{}", "elsewhere"), true],
      ["this Project", storeEvent(sql, "project", PROJECT, "project.meta-updated"), true],
      [
        "retention",
        sql`DELETE FROM projection_thread_messages WHERE rowid=(SELECT max(rowid) FROM projection_thread_messages)`,
        true,
      ],
      [
        "a manager phase",
        sql`INSERT INTO manager_phases(request_id,project_id,manager_id,coordinator_id,assignment_id,phase_id,decision_id,destination_id,action,results_json,approved_sequence)
          SELECT 'phase:'||count(*),${PROJECT},'first',${HOME},'assignment','phase:'||count(*),'decision','second','Continue','[]',0 FROM manager_phases`,
        true,
      ],
    ];
    for (const [name, write, startsOver] of cases) {
      const paused: boolean[] = [];
      yield* readInPieces(sql, PROJECT, (pause) => {
        paused.push(pause !== null);
        return Effect.andThen(pause ?? Effect.void, write);
      });
      // The last attempt never pauses, so a busy server cannot keep a read going.
      assert.deepStrictEqual(paused, startsOver ? [true, true, false] : [true], name);
    }
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it("skips the rows whose status never follows an assignment", () => {
  const agents = [ThreadId.make("worker")];
  const blocked = {
    target: "worker",
    manager: HOME,
    coordinator: HOME,
    state: "blocked",
    assignment: "a",
  } as Handoff;
  const cases: [Partial<ProjectStatus>, boolean][] = [
    [{ kind: "in-progress" }, true],
    [{ kind: "queued", state: "queued" }, true],
    [{ kind: "waiting", state: "queued" }, false],
    [{ kind: "your-move", state: "needs-you" }, false],
    [{ kind: "done", state: "done" }, false],
    [{ kind: "in-progress", dismissedAt: NOW }, false],
  ];
  for (const [fields, follows] of cases) {
    const row = status({ ...fields, agents });
    assert.strictEqual(handoffAgents([row]).has("worker"), follows);
    assert.strictEqual(handoffStatus(row, [blocked]) !== row, follows);
  }
});
