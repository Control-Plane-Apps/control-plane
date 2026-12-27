import { ThreadId } from "@cp/contracts";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { Statement } from "effect/unstable/sql/Statement";

import { runMigrations } from "../persistence/Migrations.ts";
import { makeAgentLineage } from "./agentLineage.ts";
import { instructionBlock } from "./coordinatorInstruction.ts";

const at = "2026-01-01T00:00:00.000Z";
const CHANGED = "Agent ownership changed.";

const event = (sql: SqlClient.SqlClient, type: string, payload: string) => sql`
  INSERT INTO orchestration_events (
    event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
    actor_kind, payload_json, metadata_json
  ) SELECT 'event-' || count(*), 'thread', 'agent', count(*), ${type}, ${at}, 'server', ${payload}, '{}'
    FROM orchestration_events`;

const created = (creator: string | null) => JSON.stringify({ createdByThreadId: creator });
const restored = (type: string, creator: string | null) =>
  JSON.stringify({ event: { type, payload: { createdByThreadId: creator } } });

/** A running coordinator turn that claimed an instruction for `agent`, which has no events yet. */
const withClaim = <A, E>(
  body: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at, assistant_json)
      VALUES ('project', 'Project', '/synthetic', '[]', ${at}, ${at}, '{"coordinatorThreadId":"boss"}')`;
    for (const id of ["boss", "agent"]) {
      yield* sql`INSERT INTO projection_threads
        (thread_id, project_id, title, model_selection_json, created_at, updated_at)
        VALUES (${id}, 'project', ${id}, '{}', ${at}, ${at})`;
    }
    yield* sql`INSERT INTO projection_thread_sessions
      (thread_id, status, runtime_mode, active_turn_id, updated_at)
      VALUES ('boss', 'running', 'full-access', 'turn', ${at})`;
    yield* sql`INSERT INTO projection_turns
      (thread_id, turn_id, state, requested_at, checkpoint_files_json)
      VALUES ('boss', 'turn', 'running', ${at}, '[]')`;
    yield* sql`INSERT INTO projection_thread_activities
      (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at)
      VALUES ('claim', 'boss', 'turn', 'info', 'agent-instruction.claim', '', '{"target":"agent"}', ${at})`;
    return yield* body(sql);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory()));

/** The refusal, checked against who the agent lineage says created the agent. */
const block = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const reason = yield* instructionBlock(sql, "claim", "boss", "agent", false);
  const { creatorOf } = yield* makeAgentLineage;
  assert.strictEqual(reason === null, (yield* creatorOf(ThreadId.make("agent"))) === "boss");
  return reason;
});

it.effect("lets only the agent's latest creator instruct it", () =>
  withClaim(
    Effect.fnUntraced(function* (sql) {
      assert.strictEqual(yield* block(sql), CHANGED, "no creation");
      yield* event(sql, "thread.history-restored", restored("thread.message-sent", "boss"));
      assert.strictEqual(yield* block(sql), CHANGED, "restored, but not a creation");
      yield* event(sql, "thread.created", created("boss"));
      assert.isNull(yield* block(sql), "native");
      yield* event(sql, "thread.message-sent", created("other"));
      assert.isNull(yield* block(sql), "native, then other events");
      yield* event(sql, "thread.history-restored", restored("thread.created", "other"));
      assert.strictEqual(yield* block(sql), CHANGED, "restored from another creator");
      yield* event(sql, "thread.history-restored", restored("thread.created", "boss"));
      assert.isNull(yield* block(sql), "restored");
      yield* event(sql, "thread.created", created(null));
      assert.strictEqual(yield* block(sql), CHANGED, "created again by the user");
    }),
  ),
);

it.effect("finds the agent's creation without walking its history", () =>
  withClaim(
    Effect.fnUntraced(function* (sql) {
      yield* event(sql, "thread.created", created("boss"));
      yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          actor_kind, payload_json, metadata_json
        ) SELECT 'long-' || i, 'thread', 'agent', i + 1, 'thread.activity-appended', ${at},
            'server', '{}', '{}' FROM n`;
      const statements: Array<Statement<unknown>> = [];
      const recording = new Proxy(sql, {
        apply: (target, self, args) => {
          const statement = Reflect.apply(target, self, args) as Statement<unknown>;
          statements.push(statement);
          return statement;
        },
      });
      for (const when of ["without statistics", "after ANALYZE"]) {
        statements.length = 0;
        assert.isNull(yield* instructionBlock(recording, "claim", "boss", "agent", false));
        // The full statement is built last, after the fragments inside it.
        const [text, params] = statements.at(-1)!.compile();
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${text}`,
          params,
        )).map((row) => row.detail);
        assert.notInclude(plan.join("\n"), "idx_orch_events_stream_sequence", when);
        assert.notMatch(plan.join("\n"), /SCAN (orchestration_events|e|event|restored)\b/, when);
        assert.include(plan, "SEARCH e USING INTEGER PRIMARY KEY (rowid=?)", when);
        yield* sql`ANALYZE`;
      }
    }),
  ),
);
