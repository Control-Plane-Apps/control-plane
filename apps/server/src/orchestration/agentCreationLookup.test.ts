import { EnvironmentId, ThreadId } from "@cp/contracts";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { Statement } from "effect/unstable/sql/Statement";

import { makeAdmission } from "../agentMachines/admission.ts";
import { remoteManagerCreation } from "../agentMachines/remoteManager.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { makeAgentLineage } from "./agentLineage.ts";

const THREAD = ThreadId.make("long");
const environment = Layer.mock(ServerEnvironment)({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
});

const insert = (
  sql: SqlClient.SqlClient,
  type: string,
  payload: string,
  options: { readonly threadId?: string; readonly metadata?: string } = {},
) => sql`
  INSERT INTO orchestration_events (
    event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
    command_id, actor_kind, payload_json, metadata_json
  ) SELECT 'event-' || count(*), 'thread', ${options.threadId ?? THREAD}, count(*), ${type},
      '2026-01-01T00:00:00.000Z', 'cp-agent-create:boss:' || count(*), 'server', ${payload},
      ${options.metadata ?? "{}"}
    FROM orchestration_events`;

/** Many events of one type, so index statistics can be made misleading. */
const insertMany = (sql: SqlClient.SqlClient, type: string, count: number) => sql`
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count}),
    base(b) AS (SELECT count(*) FROM orchestration_events)
  INSERT INTO orchestration_events (
    event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
    actor_kind, payload_json, metadata_json
  ) SELECT 'event-' || (b + i), 'thread', ${THREAD}, b + i, ${type},
      '2026-01-01T00:00:00.000Z', 'server', '{}', '{}' FROM n, base`;

const created = (creator: string | null) => JSON.stringify({ createdByThreadId: creator });
const restored = (type: string, creator: string | null, metadata: object = {}) =>
  JSON.stringify({ event: { type, payload: { createdByThreadId: creator }, metadata } });

const lookups = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const provide = Effect.provideService(SqlClient.SqlClient, sql);
  const lineage = yield* makeAgentLineage.pipe(provide);
  const admission = yield* makeAdmission.pipe(provide, Effect.provide(environment));
  return {
    creatorOf: lineage.creatorOf(THREAD),
    remoteManagerCreation: remoteManagerCreation(sql, THREAD),
    creationRole: admission.creationRole(THREAD),
  };
});

/** Query plans of the statements the three lookups really run. */
const eventPlans = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const statements: Array<Statement<unknown>> = [];
  const recording = new Proxy(sql, {
    apply: (target, self, args) => {
      const statement = Reflect.apply(target, self, args) as Statement<unknown>;
      statements.push(statement);
      return statement;
    },
  });
  const run = yield* lookups(recording);
  const plans: Record<string, ReadonlyArray<string>> = {};
  for (const [name, lookup] of Object.entries(run)) {
    statements.length = 0;
    yield* lookup;
    // The full statement is built last, after the fragments inside it.
    const [text, params] = statements.at(-1)!.compile();
    const rows = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${text}`,
      params,
    );
    plans[name] = rows
      .map((row) => row.detail)
      .filter((line) =>
        /orchestration_events|idx_orch_events|^(SEARCH|SCAN) (e|event|restored) /.test(line),
      );
  }
  return plans;
});

const assertIndexed = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, when: string) {
  for (const [name, plan] of Object.entries(yield* eventPlans(sql))) {
    const byType = plan.filter((line) =>
      line.includes(
        "idx_orch_events_stream_type (aggregate_kind=? AND stream_id=? AND event_type=?",
      ),
    );
    const byRow = plan.filter((line) => line.endsWith("USING INTEGER PRIMARY KEY (rowid=?)"));
    // Latest creation, latest restored creation, and the bound for the latter.
    const expected = name === "remoteManagerCreation" ? 4 : 3;
    assert.strictEqual(byType.length, expected, `${name} ${when}: ${plan.join("\n")}`);
    // The restored event's payload, then the creation itself.
    assert.strictEqual(byRow.length, 2, `${name} ${when}: ${plan.join("\n")}`);
    assert.strictEqual(plan.length, expected + 2, `${name} ${when}: ${plan.join("\n")}`);
  }
});

const withDatabase = <A, E>(
  body: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    yield* runMigrations();
    return yield* body(yield* SqlClient.SqlClient);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory()));

it.effect("finds a thread's creation by event type whatever the statistics say", () =>
  withDatabase(
    Effect.fnUntraced(function* (sql) {
      yield* insert(sql, "thread.created", created("boss"));
      yield* assertIndexed(sql, "without statistics");
      yield* insertMany(sql, "thread.message-sent", 500);
      yield* sql`ANALYZE`;
      yield* assertIndexed(sql, "after ANALYZE");
      yield* insertMany(sql, "thread.activity-appended", 5_000);
      yield* assertIndexed(sql, "with old statistics");
    }),
  ),
);

it.effect("keeps using the event type when statistics call it useless", () =>
  withDatabase(
    Effect.fnUntraced(function* (sql) {
      // One thread, one event type: the type narrows nothing in these statistics.
      yield* insertMany(sql, "thread.history-restored", 500);
      yield* sql`ANALYZE`;
      yield* assertIndexed(sql, "with one event type");
      yield* insertMany(sql, "thread.activity-appended", 5_000);
      yield* assertIndexed(sql, "with one event type, then grown");
    }),
  ),
);

it.effect("lets the newest creation win, local or restored", () =>
  withDatabase(
    Effect.fnUntraced(function* (sql) {
      const { creatorOf, creationRole } = yield* lookups(sql);
      assert.isNull(yield* creatorOf);
      assert.isUndefined(yield* creationRole);

      const role = (agentExecutionRole: string) => ({ agentExecutionRole });
      const metadata = (name: string) => ({ metadata: JSON.stringify(role(name)) });
      yield* insert(sql, "thread.created", created("first"), metadata("worker"));
      assert.strictEqual(yield* creatorOf, "first");
      yield* insert(
        sql,
        "thread.history-restored",
        restored("thread.created", "moved", role("standing")),
      );
      assert.strictEqual(yield* creatorOf, "moved");
      assert.strictEqual(yield* creationRole, "standing");
      // Any other restored event is not a creation.
      yield* insert(sql, "thread.history-restored", restored("thread.message-sent", "nobody"));
      yield* insert(sql, "thread.created", created("other"), { threadId: "another-thread" });
      assert.strictEqual(yield* creatorOf, "moved");
      yield* insert(sql, "thread.created", created(null), metadata("manager"));
      assert.isNull(yield* creatorOf);
      assert.strictEqual(yield* creationRole, "manager");
    }),
  ),
);

it.effect("reads no payload older than the newest creation, and fails on a newer bad one", () =>
  withDatabase(
    Effect.fnUntraced(function* (sql) {
      const { creatorOf } = yield* lookups(sql);
      yield* insert(sql, "thread.created", "{");
      yield* insert(sql, "thread.history-restored", "{");
      yield* insert(sql, "thread.created", created("boss"));
      assert.strictEqual(yield* creatorOf, "boss");
      yield* insert(sql, "thread.history-restored", "{");
      assert.strictEqual((yield* Effect.flip(creatorOf))._tag, "PersistenceSqlError");
    }),
  ),
);
