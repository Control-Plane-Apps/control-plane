import { ProjectId, ThreadId, type ProjectStatus } from "@cp/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { currentHandoffs, handoffAgents, handoffStatus, type Handoff } from "./handoffRecovery.ts";

const NOW = "2026-12-01T12:00:00.000Z";
const PROJECT = ProjectId.make("project");
const HOME = ThreadId.make("coordinator");
const all = { verified: () => true };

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
    const every = yield* Effect.exit(currentHandoffs(sql, [], PROJECT, all));
    assert.strictEqual(every._tag, "Failure");
    const rows = yield* currentHandoffs(sql, [], PROJECT, { ...all, agents: new Set(["first"]) });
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
      currentHandoffs(sql, [], PROJECT, { ...all, agents: new Set([agent]) }).pipe(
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
          yield* sql`UPDATE projection_threads SET settled_at=CASE WHEN settled_at IS NULL THEN ${NOW} END WHERE thread_id<>${HOME}`;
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
