import { ProjectId, ThreadId, type RemoteAgentRecord } from "@cp/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeRecord } from "../agentMachines/testFixtures.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { assignmentEvidence } from "./assignmentReceipts.ts";
import { boardHandoffs, currentHandoffs } from "./handoffRecovery.ts";

const NOW = "2026-12-01T12:00:00.000Z";
const PROJECT = ProjectId.make("project");
const HOME = ThreadId.make("coordinator");
const MANAGER = ThreadId.make("manager");
const first = (worker: string) => "cp-agent-message:" + worker;

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at,assistant_json)
    VALUES(${PROJECT},'Project','/tmp/project','[]',${NOW},${NOW},${`{"coordinatorThreadId":"${HOME}"}`})`;
  yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at)
    VALUES(${HOME},${PROJECT},'Coordinator',${NOW},${NOW})`;
  return sql;
});

const ask = (
  sql: SqlClient.SqlClient,
  worker: string,
  id: string,
  source: Record<string, unknown> = {},
) =>
  sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at,source_json)
    VALUES(${id},${worker},'user','Do it',0,${NOW},${NOW},${JSON.stringify({ kind: "agent", threadId: HOME, replyTo: HOME, ...source })})`;

const assign = (sql: SqlClient.SqlClient, worker: string, manager = HOME) =>
  Effect.andThen(
    sql`INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at,created_by_thread_id)
      VALUES(${worker},${PROJECT},${worker},${NOW},${NOW},${manager})`,
    ask(sql, worker, first(worker), { assignmentVersion: 1, threadId: manager, replyTo: manager }),
  );

const receipt = (
  sql: SqlClient.SqlClient,
  worker: string,
  state: string,
  {
    request = first(worker),
    version = 1,
    revision = 0,
    assignment = first(worker),
    manager = HOME,
  } = {},
) =>
  sql`INSERT INTO projection_thread_activities(activity_id,thread_id,tone,kind,summary,payload_json,created_at)
    VALUES(${`cp-assignment-receipt:${JSON.stringify([manager, worker, request, version, revision])}`},${manager},'info','agent.assignment.receipt','Receipt',
    ${JSON.stringify({ requestId: request, scopeVersion: version, revision, state, evidence: "seen", target: worker, assignmentId: assignment, managerId: manager })},${NOW})`;

const open = (
  sql: SqlClient.SqlClient,
  options?: Parameters<typeof currentHandoffs>[3],
  records: readonly RemoteAgentRecord[] = [],
) =>
  Effect.map(currentHandoffs(sql, records, PROJECT, options), (rows) =>
    rows.map((row) => [row.target, row.request, row.version, row.state]),
  );

/** The same answer from the full read, which skips no verified assignment. */
const fullRead = (sql: SqlClient.SqlClient, records: readonly RemoteAgentRecord[] = []) =>
  Effect.map(open(sql, { verified: () => true }, records), (rows) =>
    rows.filter(([, , , state]) => state !== "verified"),
  );

const next = (worker: string) => `cp-remote-send:${worker}:next`;
const linked = (worker: string, overrides: Partial<RemoteAgentRecord> = {}) =>
  makeRecord({
    threadId: worker,
    homeProjectId: PROJECT,
    creatorThreadId: HOME,
    firstMessageId: first(worker),
    firstMessageAccepted: true,
    assignment: { requestId: next(worker), version: 2, action: "Review", since: NOW },
    ...overrides,
  });

it.effect("leaves closed assignments out before their history is read", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    for (const worker of ["verified", "cancelled", "followed", "open"]) yield* assign(sql, worker);
    yield* receipt(sql, "verified", "verified", { revision: 10 });
    yield* receipt(sql, "verified", "working", { revision: 9 });
    yield* receipt(sql, "cancelled", "not-needed");
    // Two requests from the manager that are not follow-ups, around one that is.
    yield* ask(sql, "followed", "cp-send:question");
    yield* ask(sql, "followed", "cp-send:next", { assignmentFollowUp: true });
    yield* ask(sql, "followed", "cp-send:answer");
    yield* receipt(sql, "followed", "verified", { request: "cp-send:next", version: 2 });
    // SQLite fails on these payloads, so reading the history of a closed assignment fails.
    for (const worker of ["verified", "cancelled", "followed"])
      yield* sql`INSERT INTO projection_thread_activities(activity_id,thread_id,tone,kind,summary,payload_json,created_at)
        VALUES(${"broken-" + worker},${worker},'error','provider.turn.start.failed','Failed','not json',${NOW})`;
    assert.deepStrictEqual(yield* open(sql), [["open", first("open"), 1, "queued"]]);
    const all = yield* Effect.exit(open(sql, { verified: () => true }));
    assert.strictEqual(all._tag, "Failure");
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("shows an assignment again when anything reopens it", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    yield* assign(sql, "worker");
    const queued = [["worker", first("worker"), 1, "queued"]];
    assert.deepStrictEqual(yield* open(sql), queued);
    yield* receipt(sql, "worker", "verified");
    assert.deepStrictEqual(yield* open(sql), []);
    // A late result, a peer's message or a reopened thread is not a new request.
    yield* ask(sql, "worker", "cp-push:other:result", { threadId: "other", replyTo: undefined });
    yield* sql`UPDATE projection_threads SET settled_at=${NOW},archived_at=${NOW} WHERE thread_id='worker'`;
    yield* sql`UPDATE projection_threads SET settled_at=NULL,archived_at=NULL WHERE thread_id='worker'`;
    assert.deepStrictEqual(yield* open(sql), []);
    // A receipt after the verification, for the same scope.
    yield* receipt(sql, "worker", "blocked", { revision: 1 });
    assert.deepStrictEqual(yield* open(sql), [["worker", first("worker"), 1, "blocked"]]);
    yield* receipt(sql, "worker", "verified", { revision: 2 });
    assert.deepStrictEqual(yield* open(sql), []);
    // A follow-up is a new scope. The receipts of the one before no longer count.
    yield* ask(sql, "worker", "cp-send:next", { assignmentFollowUp: true });
    assert.deepStrictEqual(yield* open(sql), [["worker", "cp-send:next", 2, "queued"]]);
    yield* receipt(sql, "worker", "verified", { request: "cp-send:next", version: 2 });
    assert.deepStrictEqual(yield* open(sql), []);
    // A rewind takes the follow-up away, and a receipt that was lost takes its state with it.
    yield* sql`DELETE FROM projection_thread_messages WHERE message_id='cp-send:next'`;
    assert.deepStrictEqual(yield* open(sql), []);
    yield* sql`DELETE FROM projection_thread_activities`;
    assert.deepStrictEqual(yield* open(sql), queued);
    // Another Project's worker comes with a move, and leaves with one.
    yield* sql`UPDATE projection_threads SET project_id='other' WHERE thread_id='worker'`;
    assert.deepStrictEqual(yield* open(sql), []);
    yield* sql`UPDATE projection_threads SET project_id=${PROJECT} WHERE thread_id='worker'`;
    assert.deepStrictEqual(yield* open(sql), queued);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("closes an assignment only on a receipt for its own current request and scope", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    for (const worker of ["intruder", "rescoped", "both", "either"]) yield* assign(sql, worker);
    // Another sender's message never becomes the manager's follow-up.
    yield* ask(sql, "intruder", "cp-send:intruder", { threadId: "x", assignmentFollowUp: true });
    yield* receipt(sql, "intruder", "verified", { request: "cp-send:intruder", version: 2 });
    // Verified as version 3. Without the follow-up that was deleted since, it is version 2.
    yield* ask(sql, "rescoped", "cp-send:rescoped", { assignmentFollowUp: true });
    yield* receipt(sql, "rescoped", "verified", { request: "cp-send:rescoped", version: 3 });
    // Two first messages are two assignments at version 1, not one at version 2.
    for (const worker of ["both", "either"]) {
      const second = first(worker) + ":2";
      yield* ask(sql, worker, second, { assignmentVersion: 1 });
      const version = worker === "both" ? 2 : 1;
      yield* receipt(sql, worker, "verified", { request: second, assignment: second, version });
    }
    const rows = yield* open(sql);
    assert.deepStrictEqual(rows, [
      ["intruder", first("intruder"), 1, "queued"],
      ["rescoped", "cp-send:rescoped", 2, "queued"],
      ["both", first("both"), 1, "queued"],
      ["both", first("both") + ":2", 1, "queued"],
      ["either", first("either"), 1, "queued"],
    ]);
    assert.deepStrictEqual(rows, yield* fullRead(sql));
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("keeps an agent whose ID is both here and linked", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    yield* assign(sql, "manager");
    yield* receipt(sql, "manager", "verified");
    yield* sql`UPDATE projection_threads SET pinned_at=${NOW} WHERE thread_id=${MANAGER}`;
    yield* assign(sql, "shared", MANAGER);
    // The linked record moves the agent's receipts to the coordinator's journal, so this one,
    // in the manager's, closes nothing.
    yield* receipt(sql, "shared", "verified", { manager: MANAGER });
    assert.deepStrictEqual(yield* open(sql), []);
    const records = [
      linked("shared", {
        creatorThreadId: MANAGER,
        creatorPlacement: {
          machineId: "mini",
          peerProjectId: "peer-project",
          createdAt: NOW,
          peerCreatedAt: NOW,
        },
      }),
    ];
    const rows = [
      ["shared", first("shared"), 1, "queued"],
      ["shared", next("shared"), 2, "queued"],
    ];
    assert.deepStrictEqual(yield* open(sql, {}, records), rows);
    assert.deepStrictEqual(yield* fullRead(sql, records), rows);
    // Settled here, but its linked record can still call for a review.
    yield* sql`UPDATE projection_threads SET settled_at=${NOW} WHERE thread_id='shared'`;
    assert.deepStrictEqual(yield* open(sql, { activeOnly: true }, records), rows);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("skips a settled linked agent, unless its record is there twice", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    const settled = linked("settled", { state: "settled" });
    const reasons = (records: readonly RemoteAgentRecord[], activeOnly: boolean) =>
      Effect.map(currentHandoffs(sql, records, PROJECT, { activeOnly }), (rows) =>
        rows.map((row) => row.reason),
      );
    assert.deepStrictEqual(yield* reasons([settled], true), []);
    // Which record is right is unknown, and that does call for a review.
    const twice = [settled, settled];
    const changed = "Linked owner unavailable or changed";
    assert.deepStrictEqual(yield* reasons(twice, true), [changed, changed]);
    assert.deepStrictEqual(yield* reasons(twice, true), yield* reasons(twice, false));
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("finds one request like the full read does, here and on linked agents", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    for (const worker of ["local", "other"]) yield* assign(sql, worker);
    // Verified ones count too: a repeated receipt must still find its request.
    yield* receipt(sql, "local", "verified");
    const records = [linked("remote"), linked("elsewhere")];
    for (const recovery of [false, true]) {
      const all = yield* assignmentEvidence(sql, PROJECT, HOME, records, recovery);
      assert.lengthOf(all, 4);
      for (const [target, request] of [
        ["local", first("local")],
        ["remote", next("remote")],
      ] as const) {
        const read = yield* assignmentEvidence(sql, PROJECT, HOME, records, recovery, request);
        const found = read.filter((row) => row.requestId === request);
        assert.deepStrictEqual(
          found.map((row) => String(row.targetId)),
          [target],
        );
        assert.deepStrictEqual(
          found,
          all.filter((row) => row.requestId === request),
        );
        assert.notInclude(
          read.map((row) => String(row.targetId)),
          "other",
        );
      }
    }
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("keeps settled work without a closing receipt, except for active agents only", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    yield* assign(sql, "settled");
    yield* assign(sql, "active");
    yield* sql`UPDATE projection_threads SET settled_at=${NOW} WHERE thread_id='settled'`;
    const targets = (activeOnly: boolean) =>
      Effect.map(open(sql, { activeOnly }), (rows) => rows.map(([target]) => target));
    assert.deepStrictEqual(yield* targets(false), ["settled", "active"]);
    assert.deepStrictEqual(yield* targets(true), ["active"]);
    yield* sql`UPDATE projection_threads SET settled_at=NULL WHERE thread_id='settled'`;
    assert.deepStrictEqual(yield* targets(true), ["settled", "active"]);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it("asks for verified work only for the board's own rows and agents", () => {
  const status = {
    id: "row",
    title: "Row",
    summary: "Working",
    state: "working" as const,
    kind: "in-progress" as const,
    updatedAt: NOW,
    agents: [ThreadId.make("manager")],
  };
  assert.isNull(boardHandoffs([{ ...status, agents: [] }]));
  const needs = boardHandoffs([status]);
  assert.isTrue(needs?.verified("manager", "other"));
  assert.isTrue(needs?.verified("child", "row"));
  assert.isFalse(needs?.verified("child", "other"));
});

it.effect("does not mix two states when rows are deleted without an event", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    // More than one page of receipts, so the read pauses between the first worker and the last.
    const workers = Array.from({ length: 160 }, (_, index) => "w" + String(index).padStart(3, "0"));
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const worker of workers) {
          yield* assign(sql, worker);
          if (worker !== workers[0]) yield* receipt(sql, worker, "verified");
        }
      }),
    );
    const [head, tail] = [workers[0]!, workers.at(-1)!];
    let writes = 0;
    // Exactly one of the two is open at any time.
    const writer = yield* Effect.forkChild(
      Effect.gen(function* () {
        for (let closed = tail, next = head; ; [closed, next] = [next, closed]) {
          yield* sql.withTransaction(
            Effect.andThen(
              sql`DELETE FROM projection_thread_activities WHERE activity_id GLOB ${`cp-assignment-receipt:*"${closed}"*`}`,
              receipt(sql, next, "verified"),
            ),
          );
          writes++;
          yield* Effect.yieldNow;
        }
      }),
    );
    for (let read = 0; read < 6; read++) {
      const before = writes;
      assert.lengthOf(yield* open(sql), 1);
      assert.isAbove(writes, before);
    }
    yield* Fiber.interrupt(writer);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("tells requests apart from the index, whatever the statistics say", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    yield* sql`ANALYZE`;
    yield* assign(sql, "worker");
    yield* receipt(sql, "worker", "verified");
    const statements = new Set<string>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const attribute = span.attribute.bind(span);
        span.attribute = (key, value) => {
          if (key === "db.query.text" && typeof value === "string") statements.add(value);
          attribute(key, value);
        };
        return span;
      },
    });
    assert.deepStrictEqual(yield* Effect.withTracer(open(sql), tracer), []);
    const explain = <Row extends object>(mode: string, text: string) =>
      sql.unsafe<Row>(
        mode + text,
        text
          .split("?")
          .slice(1)
          .map(() => "[]"),
      );
    const find = (part: string) => {
      const [text, ...rest] = [...statements].filter((statement) => statement.includes(part));
      assert.lengthOf(rest, 0);
      return text!;
    };
    // Every value comes from the index, so no column of the message table is read.
    const [table] = yield* sql<{
      root: number;
    }>`SELECT rootpage AS root FROM sqlite_schema WHERE name='projection_thread_messages'`;
    const steps = yield* explain<{ opcode: string; p1: number; p2: number }>(
      "EXPLAIN ",
      find("AS openings"),
    );
    const cursors = new Set(
      steps
        .filter((step) => step.opcode === "OpenRead" && step.p2 === table!.root)
        .map((step) => step.p1),
    );
    assert.lengthOf(
      steps.filter((step) => step.opcode === "Column" && cursors.has(step.p1)),
      0,
    );
    const receipts = yield* explain<{ detail: string }>("EXPLAIN QUERY PLAN ", find("9e999"));
    assert.deepStrictEqual(
      receipts.map((row) => row.detail).filter((detail) => /^(SEARCH|SCAN) [ab]\b/.test(detail)),
      [
        "SEARCH a USING INDEX sqlite_autoindex_projection_thread_activities_1 (activity_id=?)",
        "SEARCH b USING COVERING INDEX sqlite_autoindex_projection_thread_activities_1 (activity_id>? AND activity_id<?)",
      ],
    );
    // A closed assignment's messages, turns and events are never read.
    assert.isFalse([...statements].some((statement) => statement.includes("WITH work")));
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);
