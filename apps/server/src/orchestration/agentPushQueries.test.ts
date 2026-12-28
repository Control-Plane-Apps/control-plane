import * as NodeSqlite from "node:sqlite";
import { MessageId, ProjectId, ThreadId } from "@cp/contracts";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import { vi } from "vite-plus/test";

import { runMigrations } from "../persistence/Migrations.ts";
import {
  AGENT_DELIVERY_RETRY_PREFIX,
  AGENT_DELIVERY_START_PREFIX,
  agentPushId,
  REGISTRY_RETRY_PREFIX,
} from "./agentProtocol.ts";
import { makeAgentPushQueries } from "./agentPushes.ts";
import { resultMayWake } from "./agentResultReconciliation.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const at = "2026-12-24T00:00:00.000Z";
const project = ProjectId.make("project");
const thread = ThreadId.make("recipient");
const push = MessageId.make(agentPushId("worker", "request"));
const parent = "cp-managed-send:parent";
const managed = MessageId.make(`cp-send:${thread}:managed-v2:${parent}`);

const receipt = (commandId: string, sequence: number) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`INSERT INTO orchestration_command_receipts
      (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
      VALUES (${commandId}, 'thread', ${thread}, ${at}, ${sequence}, 'accepted')`,
  );
const event = (sequence: number, type: string, payload: unknown = {}, commandId = `c${sequence}`) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`INSERT INTO orchestration_events
      (sequence, event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
       command_id, actor_kind, payload_json, metadata_json)
      VALUES (${sequence}, ${`e${sequence}`}, 'thread', ${thread}, ${sequence}, ${type}, ${at},
       ${commandId}, 'server', ${encodeJson(payload)}, '{}')`,
  );
const message = (id: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`INSERT INTO projection_thread_messages
      (message_id, thread_id, role, text, is_streaming, created_at, updated_at, source_json)
      VALUES (${id}, ${thread}, 'user', 'result', 0, ${at}, ${at},
       ${encodeJson({ kind: "agent", threadId: "worker" })})`,
  );
const append = Effect.andThen(message(push), receipt(push, 10));
const start = receipt(AGENT_DELIVERY_START_PREFIX + push, 20);
const retry = receipt(AGENT_DELIVERY_RETRY_PREFIX + push, 40);
const fail = Effect.fn("fail")(function* (
  sequence: number,
  resultDelivery?: "uncertain" | "registry-deferred",
) {
  const sql = yield* SqlClient.SqlClient;
  const payload = { requestId: push, ...(resultDelivery ? { resultDelivery } : {}) };
  yield* event(sequence, "thread.activity-appended", {
    activity: { kind: "provider.turn.start.failed", payload },
  });
  yield* sql`INSERT INTO projection_thread_activities
    (activity_id, thread_id, tone, kind, summary, payload_json, created_at)
    VALUES (${`a${sequence}`}, ${thread}, 'error', 'provider.turn.start.failed', 'failed',
      ${encodeJson(payload)}, ${at})`;
});
const stop = (sequence: number) => event(sequence, "thread.session-stop-requested");
const completedTurn = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql`INSERT INTO projection_turns
    (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
    VALUES (${thread}, 'turn', ${push}, 'completed', ${at}, '[]')`,
);

const prepare = Effect.gen(function* () {
  yield* runMigrations();
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_threads
    (thread_id, project_id, title, created_at, updated_at)
    VALUES (${thread}, ${project}, 'Recipient', ${at}, ${at})`;
});

/** Runs `query` and returns the one statement it sent to SQLite, with its parameters. */
const statementOf = Effect.fn("statementOf")(function* <A, E>(query: Effect.Effect<A, E>) {
  const all = vi.spyOn(NodeSqlite.StatementSync.prototype, "all");
  const calls = yield* query.pipe(
    Effect.map(() =>
      all.mock.calls.map((params, index) => ({
        params,
        text: (all.mock.contexts[index] as NodeSqlite.StatementSync).sourceSQL,
      })),
    ),
    Effect.ensuring(Effect.sync(() => all.mockRestore())),
  );
  assert.lengthOf(calls, 1);
  return calls[0]!;
});

/** The plan SQLite picks for the statement `query` really runs, parameters included. */
const planOf = Effect.fn("planOf")(function* <A, E>(query: Effect.Effect<A, E>) {
  const sql = yield* SqlClient.SqlClient;
  const { params, text } = yield* statementOf(query);
  const rows = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params);
  return rows.map((row) => row.detail);
});

it.effect("owed results read each dropped and joined message once, and scan no table", () =>
  Effect.gen(function* () {
    yield* prepare;
    const queries = makeAgentPushQueries(yield* SqlClient.SqlClient);
    const plan = yield* planOf(queries.listOwedResults(project));
    const times = (step: string) => plan.filter((line) => line.startsWith(step)).length;
    assert.strictEqual(
      times("SEARCH m USING INDEX idx_projection_thread_messages_user_requests (thread_id=?)"),
      1,
    );
    // Outside the materialized step, a lookup here would parse them for every request.
    assert.strictEqual(times("MATERIALIZE dropped"), 1);
    assert.strictEqual(
      times("SEARCH d USING INDEX idx_projection_thread_activities_thread_kind"),
      1,
    );
    assert.strictEqual(times("MATERIALIZE joined"), 1);
    assert.strictEqual(
      times("SEARCH j USING INDEX idx_projection_thread_activities_thread_kind"),
      1,
    );
    const scans = plan.filter((line) => line.startsWith("SCAN"));
    assert.deepStrictEqual([...new Set(scans)].toSorted(), ["SCAN u", "SCAN unreported"]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.layer(NodeSqliteClient.layerMemory())("agent push query plans", (it) => {
  it.effect("every caller seeks to a delivery's start failures by request id", () =>
    Effect.gen(function* () {
      yield* prepare;
      const queries = makeAgentPushQueries(yield* SqlClient.SqlClient);
      const seek =
        "SEARCH f USING INDEX idx_orch_events_turn_start_failed (aggregate_kind=? AND stream_id=? AND <expr>=?";
      const lookups = {
        listDeliveries: [yield* planOf(queries.listDeliveries(project)), 3],
        listWaitingResults: [yield* planOf(queries.listWaitingResults(thread, 100)), 3],
        canStartResultBatch: [yield* planOf(queries.canStartResultBatch(thread, [push], true)), 2],
        "canStartResultBatch, recovery": [
          yield* planOf(queries.canStartResultBatch(thread, [push], true, "recovery")),
          3,
        ],
        hasHeldDelivery: [yield* planOf(queries.hasHeldDelivery(thread)), 2],
        listProjectsWithHeldDeliveries: [
          yield* planOf(queries.listProjectsWithHeldDeliveries()),
          2,
        ],
      } as const;
      for (const [caller, [plan, count]] of Object.entries(lookups)) {
        const failures = plan.filter((line) => /^(SEARCH|SCAN) f .*idx_orch_events/.test(line));
        assert.lengthOf(failures, count, caller);
        for (const line of failures) assert.include(line, seek, caller);
      }
      // projection_turns has no index on the message, so closing a thread must
      // rule pushes out by their failures before it reads the thread's turns.
      const waiting = lookups.listWaitingResults[0];
      const first = (text: string) => waiting.findIndex((line) => line.includes(text));
      assert.isAbove(first("SEARCH t "), first("SEARCH f "));
      // A long thread has many events after a result, and few that close the thread.
      for (const [caller, [plan]] of Object.entries(lookups)) {
        const closings = plan.filter((line) =>
          /^(SEARCH|SCAN) boundary .*idx_orch_events/.test(line),
        );
        assert.isNotEmpty(closings, caller);
        for (const line of closings)
          assert.include(
            line,
            "idx_orch_events_stream_type (aggregate_kind=? AND stream_id=? AND event_type=? AND sequence>?)",
            caller,
          );
      }
    }),
  );
});

/** Enough finished results that reading each message would look tempting to SQLite. */
const finishedResults = (from: number, count: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM n WHERE i < ${from + count - 1})
      INSERT INTO projection_thread_messages
        (message_id, thread_id, role, text, is_streaming, created_at, updated_at, source_json)
      SELECT ${agentPushId("worker", "done")} || i, ${thread}, 'user', 'result', 0, ${at}, ${at},
        ${encodeJson({ kind: "agent", threadId: "worker" })} FROM n`;
    yield* sql`INSERT INTO orchestration_command_receipts
      (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
      SELECT prefix.value || m.message_id, 'thread', m.thread_id, ${at}, m.rowid, 'accepted'
      FROM projection_thread_messages m, json_each(${encodeJson(["", AGENT_DELIVERY_START_PREFIX])}) prefix
      WHERE true ON CONFLICT DO NOTHING`;
  });

/** Live threads that came after the statistics were taken. */
const moreThreads = (count: number) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
      INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at)
      SELECT 'live-' || i, ${project}, 'Live', ${at}, ${at} FROM n`,
  );

const analyze = Effect.flatMap(SqlClient.SqlClient, (sql) => sql`ANALYZE`);
const grown = Effect.andThen(finishedResults(1000, 1000), moreThreads(300));
const statistics = {
  "no statistics": grown,
  "current statistics": Effect.andThen(grown, analyze),
  "old statistics from a few messages": finishedResults(0, 3).pipe(
    Effect.andThen(analyze),
    Effect.andThen(grown),
  ),
  "old statistics from a thread with no messages": event(1, "thread.settled").pipe(
    Effect.andThen(analyze),
    Effect.andThen(grown),
  ),
  "old statistics from one long thread": finishedResults(0, 1000).pipe(
    Effect.andThen(analyze),
    Effect.andThen(grown),
  ),
};
for (const [name, history] of Object.entries(statistics)) {
  it.effect(`finds held deliveries once and reads only those messages, with ${name}`, () =>
    Effect.gen(function* () {
      yield* prepare;
      const sql = yield* SqlClient.SqlClient;
      yield* history;
      const queries = makeAgentPushQueries(sql);
      const lookups = {
        listDeliveries: yield* planOf(queries.listDeliveries(project)),
        hasHeldDelivery: yield* planOf(queries.hasHeldDelivery(thread)),
        listProjectsWithHeldDeliveries: yield* planOf(queries.listProjectsWithHeldDeliveries()),
        listWaitingResults: yield* planOf(queries.listWaitingResults(thread, 5000)),
        listSettledRequests: yield* planOf(queries.listSettledRequests(project)),
      };
      for (const [caller, plan] of Object.entries(lookups)) {
        // Message rows hold the text. Only rows already picked out by id may be opened.
        assert.deepStrictEqual(
          plan.filter((line) => /^(SEARCH|SCAN) m\b/.test(line)),
          ["SEARCH m USING INTEGER PRIMARY KEY (rowid=?)"],
          caller,
        );
        const byThread = plan.filter((line) => /^(SEARCH|SCAN) d\b.*thread_id=/.test(line));
        assert.deepStrictEqual(
          byThread,
          [
            "SEARCH d USING COVERING INDEX idx_projection_thread_messages_user_requests (thread_id=?)",
          ],
          caller,
        );
        // With no messages in the statistics, SQLite takes these tables for empty.
        if (name !== "old statistics from a thread with no messages")
          assert.isEmpty(
            plan.filter((line) => /^SCAN (d|f|t|e|stop|boundary)\b/.test(line)),
            caller,
          );
        // An outer loop over threads would repeat the list, or a message read, for each one.
        const thread = plan.findIndex((line) => /^(SEARCH|SCAN) r\b/.test(line));
        if (caller !== "hasHeldDelivery")
          assert.isAbove(
            thread,
            plan.findIndex((line) => /^SEARCH m\b/.test(line)),
            caller,
          );
      }
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );
}

it.effect("only a completed turn in the receiving thread marks a held result handled", () =>
  Effect.gen(function* () {
    yield* prepare;
    yield* append;
    const sql = yield* SqlClient.SqlClient;
    const handled = Effect.map(makeAgentPushQueries(sql).listDeliveries(project), (rows) =>
      rows.map((row) => [row.messageId, row.handled]),
    );
    const turn = (threadId: string, turnId: string | null, state: string) =>
      sql`INSERT INTO projection_turns
        (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
        VALUES (${threadId}, ${turnId}, ${push}, ${state}, ${at}, '[]')`;
    yield* turn("elsewhere", "turn", "completed");
    yield* turn(thread, null, "completed");
    yield* turn(thread, "failed", "error");
    assert.deepStrictEqual(yield* handled, [[push, false]]);
    yield* turn(thread, "done", "completed");
    assert.deepStrictEqual(yield* handled, [[push, true]]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

const settled = "thread.settled";
const sessionStop = "thread.session-stop-requested";
const interrupt = "thread.turn-interrupt-requested";
/** Whether a result appended at sequence 10 may still wake its recipient after one event. */
const closings: ReadonlyArray<
  readonly [name: string, sequence: number, type: string, commandId: string, mayWake: boolean]
> = [
  ["settled", 11, settled, "settle", false],
  ["session stop by an agent", 11, sessionStop, "mcp-agent-session-stop:x", false],
  ["session stop by a linked agent", 11, sessionStop, "cp-remote-session-stop:x", false],
  ["session stop by anything else", 11, sessionStop, "client-stop", true],
  ["session stop with an interrupt's command", 11, sessionStop, "mcp-agent-stop:x", true],
  ["interrupt by an agent", 11, interrupt, "mcp-agent-stop:x", false],
  ["interrupt by a linked agent", 11, interrupt, "cp-remote-stop:x", false],
  ["interrupt by anything else", 11, interrupt, "client-interrupt", true],
  ["interrupt with a session stop's command", 11, interrupt, "mcp-agent-session-stop:x", true],
  ["unrelated event", 11, "thread.unsettled", "mcp-agent-stop:x", true],
  ["settled at the result's own sequence", 10, settled, "settle", true],
  ["settled before the result", 9, settled, "settle", true],
  ["session stop before the result", 9, sessionStop, "mcp-agent-session-stop:x", true],
  ["interrupt before the result", 9, interrupt, "mcp-agent-stop:x", true],
];
const mayWake = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT 1 FROM projection_thread_messages m
    WHERE m.message_id = ${push} AND ${resultMayWake(sql)}`;
  return rows.length === 1;
});

for (const [name, sequence, type, commandId, expected] of closings) {
  it.effect(`a result ${expected ? "may" : "may not"} wake: ${name}`, () =>
    Effect.gen(function* () {
      yield* prepare;
      yield* append;
      assert.isTrue(yield* mayWake);
      yield* event(sequence, type, {}, commandId);
      assert.strictEqual(yield* mayWake, expected);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );
}

it.effect("a result without a receipt may wake, whatever closed the thread", () =>
  Effect.gen(function* () {
    yield* prepare;
    yield* message(push);
    yield* event(11, settled);
    assert.isTrue(yield* mayWake);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

interface Expected {
  /** `[started, handled, deferredSequence]` of the listed delivery, or null when none is. */
  readonly listed: readonly [boolean, boolean, number | null] | null;
  readonly waiting: boolean;
  readonly canStart: boolean;
  readonly canRecover?: boolean;
}
const none: Expected = { listed: null, waiting: false, canStart: false };
const retryable: Expected = { listed: [true, false, null], waiting: true, canStart: true };

const cases: Record<
  string,
  readonly [Effect.Effect<unknown, SqlError, SqlClient.SqlClient>, Expected]
> = {
  held: [append, { listed: [false, false, null], waiting: true, canStart: true }],
  handled: [
    Effect.andThen(append, completedTurn),
    { listed: [false, true, null], waiting: false, canStart: false },
  ],
  started: [Effect.andThen(append, start), none],
  "failed once": [Effect.all([append, start, fail(30)]), retryable],
  uncertain: [Effect.all([append, start, fail(30, "uncertain")]), none],
  retried: [Effect.all([append, start, fail(30), retry, fail(50)]), none],
  "registry-deferred": [
    Effect.all([append, start, fail(30), retry, fail(50, "registry-deferred")]),
    { listed: [true, false, 50], waiting: true, canStart: true, canRecover: true },
  ],
  "registry-deferred again": [
    Effect.all([
      append,
      start,
      fail(30),
      retry,
      fail(50, "registry-deferred"),
      receipt(`${REGISTRY_RETRY_PREFIX}50`, 60),
      fail(70, "registry-deferred"),
    ]),
    { listed: [true, false, 70], waiting: true, canStart: true },
  ],
  "registry-deferred, recovery used": [
    Effect.all([
      append,
      start,
      fail(30),
      retry,
      fail(50, "registry-deferred"),
      receipt(`${REGISTRY_RETRY_PREFIX}50`, 60),
    ]),
    none,
  ],
  "registry-deferred, then stopped": [
    Effect.all([append, start, fail(30), retry, fail(50, "registry-deferred"), stop(60)]),
    none,
  ],
  "stop before failure": [Effect.all([append, start, stop(25), fail(30)]), none],
  "stop after failure": [Effect.all([append, start, fail(30), stop(35)]), retryable],
  "settled after append": [
    Effect.andThen(append, event(100, "thread.settled")),
    { listed: null, waiting: true, canStart: false },
  ],
  "managed-v2": [
    Effect.all([
      message(managed),
      receipt(parent, 10),
      event(10, "thread.message-sent", { messageId: managed, threadId: thread }, parent),
    ]),
    { listed: [false, false, null], waiting: false, canStart: false },
  ],
};

for (const [name, [seed, expected]] of Object.entries(cases)) {
  it.effect(`agent push results: ${name}`, () =>
    Effect.gen(function* () {
      yield* prepare;
      yield* seed;
      const queries = makeAgentPushQueries(yield* SqlClient.SqlClient);
      const id = name === "managed-v2" ? managed : push;
      assert.deepStrictEqual(
        (yield* queries.listDeliveries(project)).map((row) => [
          row.messageId,
          [row.started, row.handled, row.deferredSequence],
        ]),
        expected.listed ? [[id, [...expected.listed]]] : [],
      );
      assert.strictEqual(yield* queries.hasHeldDelivery(thread), expected.listed !== null);
      assert.deepStrictEqual(
        yield* queries.listProjectsWithHeldDeliveries(),
        expected.listed ? [project] : [],
      );
      assert.deepStrictEqual(
        (yield* queries.listWaitingResults(thread, 100)).map((row) => row.messageId),
        expected.waiting ? [id] : [],
      );
      for (const retrying of [false, true]) {
        assert.strictEqual(
          yield* queries.canStartResultBatch(thread, [id], retrying),
          expected.canStart && expected.listed?.[0] === retrying,
        );
      }
      assert.strictEqual(
        yield* queries.canStartResultBatch(thread, [id], true, `${REGISTRY_RETRY_PREFIX}50`),
        expected.canRecover ?? false,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );
}

/** Swaps text that must occur exactly `times` times. */
const swap = (text: string, from: RegExp, to: string, times: number) => {
  const parts = text.split(from);
  assert.lengthOf(parts, times + 1, `${times} times: ${from}`);
  return parts.join(to);
};

it.layer(NodeSqliteClient.layerMemory())("startup lookup of held deliveries", (it) => {
  it.effect("finds failed starts through each thread's index, never a full scan", () =>
    Effect.gen(function* () {
      yield* prepare;
      const queries = makeAgentPushQueries(yield* SqlClient.SqlClient);
      const plan = yield* planOf(queries.listProjectsWithHeldDeliveries());
      // Two lists of failures, and the check for one message's uncertain failure.
      assert.deepStrictEqual(
        plan.filter((line) => /^SCAN f\b/.test(line)),
        [],
      );
      assert.lengthOf(
        plan.filter((line) =>
          line.startsWith(
            "SEARCH f USING INDEX idx_projection_thread_activities_thread_kind (thread_id=? AND kind=?)",
          ),
        ),
        3,
      );
    }),
  );
});

it.effect("the startup lookup finds what a scan of every activity finds", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const queries = makeAgentPushQueries(sql);
    let sequence = 0;
    const addThread = (id: string, projectId: string) => sql`INSERT INTO projection_threads
      (thread_id, project_id, title, created_at, updated_at)
      VALUES (${id}, ${projectId}, 'Recipient', ${at}, ${at})`;
    const addFailure = (id: string, requestId: string) =>
      sql`INSERT INTO projection_thread_activities
        (activity_id, thread_id, tone, kind, summary, payload_json, created_at)
        VALUES (${`failure-${id}`}, ${id}, 'error', 'provider.turn.start.failed', 'failed',
          ${encodeJson({ requestId })}, ${at})`;
    /** A result whose only start failed, so it may be tried once more. */
    const addFailedPush = Effect.fn("addFailedPush")(function* (id: string) {
      const messageId = agentPushId("worker", id);
      yield* sql`INSERT INTO projection_thread_messages
        (message_id, thread_id, role, text, is_streaming, created_at, updated_at, source_json)
        VALUES (${messageId}, ${id}, 'user', 'result', 0, ${at}, ${at},
          ${encodeJson({ kind: "agent", threadId: "worker" })})`;
      for (const commandId of [messageId, AGENT_DELIVERY_START_PREFIX + messageId]) {
        sequence += 1;
        yield* sql`INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
          VALUES (${commandId}, 'thread', ${id}, ${at}, ${sequence}, 'accepted')`;
      }
      sequence += 1;
      yield* sql`INSERT INTO orchestration_events
        (sequence, event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
         command_id, actor_kind, payload_json, metadata_json)
        VALUES (${sequence}, ${`event-${id}`}, 'thread', ${id}, 1, 'thread.activity-appended', ${at},
          ${`command-${id}`}, 'server', ${encodeJson({
            activity: { kind: "provider.turn.start.failed", payload: { requestId: messageId } },
          })}, '{}')`;
      yield* addFailure(id, messageId);
    });

    /** The threads the lookup finds, which must be those an unscoped list of failures gives. */
    const expectFound = Effect.fn("expectFound")(function* (
      step: string,
      threadIds: ReadonlyArray<string>,
      projectIds: ReadonlyArray<string>,
    ) {
      const { text, params } = yield* statementOf(queries.listProjectsWithHeldDeliveries());
      const byMessage = swap(
        text,
        /SELECT DISTINCT r\.project_id AS "projectId"/,
        'SELECT m.thread_id AS "threadId", m.message_id AS "messageId"',
        1,
      );
      const unscoped = swap(
        byMessage,
        /f\.thread_id IN \(\s*SELECT thread_id FROM projection_threads WHERE deleted_at IS NULL AND archived_at IS NULL\s*\)/,
        "1",
        2,
      );
      const inOrder = `ORDER BY m.rowid`;
      const found = yield* sql.unsafe<{ readonly threadId: string }>(
        `${byMessage} ${inOrder}`,
        params,
      );
      assert.deepStrictEqual(found, yield* sql.unsafe(`${unscoped} ${inOrder}`, params), step);
      assert.sameMembers(
        found.map((row) => row.threadId),
        [...threadIds],
        step,
      );
      assert.sameMembers(
        [...(yield* queries.listProjectsWithHeldDeliveries())],
        projectIds.map((id) => ProjectId.make(id)),
        step,
      );
    });

    yield* addThread("live", "one");
    yield* addThread("neighbour", "one");
    yield* addThread("changing", "two");
    yield* addThread("archived", "three");
    yield* addThread("deleted", "four");
    // Activity, even a failed start, but no result waiting for it.
    yield* addThread("no-push", "five");
    yield* addFailure("no-push", agentPushId("worker", "gone"));
    for (const id of ["live", "neighbour", "changing", "archived", "deleted", "no-thread-row"]) {
      yield* addFailedPush(id);
    }
    yield* sql`UPDATE projection_threads SET archived_at = ${at} WHERE thread_id = 'archived'`;
    yield* sql`UPDATE projection_threads SET deleted_at = ${at} WHERE thread_id = 'deleted'`;

    const others = ["live", "neighbour"];
    yield* expectFound("at first", [...others, "changing"], ["one", "two"]);
    yield* sql`UPDATE projection_threads SET archived_at = ${at} WHERE thread_id = 'changing'`;
    yield* expectFound("archived", others, ["one"]);
    yield* sql`UPDATE projection_threads SET archived_at = NULL WHERE thread_id = 'changing'`;
    yield* expectFound("restored", [...others, "changing"], ["one", "two"]);
    yield* sql`UPDATE projection_threads SET deleted_at = ${at} WHERE thread_id = 'changing'`;
    yield* expectFound("deleted", others, ["one"]);
    // Creating a thread under a deleted one's ID takes over the row, in a Project of its own.
    yield* sql`UPDATE projection_threads SET deleted_at = NULL, project_id = 'six'
      WHERE thread_id = 'changing'`;
    yield* expectFound("created again", [...others, "changing"], ["one", "six"]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
