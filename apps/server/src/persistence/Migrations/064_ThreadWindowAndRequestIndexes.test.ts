import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import Migration0064 from "./064_ThreadWindowAndRequestIndexes.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

layer("064_ThreadWindowAndRequestIndexes", (it) => {
  it.effect("indexes activities by turn and user messages by request", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 63 });
      // Rows written before the migration are indexed by it.
      yield* sql`
        INSERT INTO projection_thread_messages
          (message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at, source_json)
        VALUES
          ('request', 't', NULL, 'user', 'do it', 0, 'a', 'a', '{"kind":"agent","replyTo":"home"}'),
          ('typed', 't', NULL, 'user', 'hello', 0, 'b', 'b', NULL),
          ('reply', 't', 'turn', 'assistant', 'done', 0, 'c', 'c', NULL)
      `;
      yield* runMigrations({ toMigrationInclusive: 64 });
      // A rerun is a no-op.
      yield* Migration0064;

      const columns = (index: string) =>
        sql<{ readonly name: string | null }>`SELECT name FROM pragma_index_info(${index})`.pipe(
          Effect.map((rows) => rows.map((row) => row.name)),
        );
      assert.deepStrictEqual(yield* columns("idx_projection_thread_activities_thread_turn"), [
        "thread_id",
        "turn_id",
        "created_at",
        "sequence",
        "activity_id",
      ]);
      // The third column is the replyTo expression, which has no column name.
      assert.deepStrictEqual(yield* columns("idx_projection_thread_messages_user_requests"), [
        "thread_id",
        "message_id",
        null,
      ]);

      const plan = (rows: ReadonlyArray<{ readonly detail: string }>) =>
        rows.map((row) => row.detail).join("\n");
      const turnIds = plan(
        yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN
          SELECT activity_id, sequence, created_at FROM projection_thread_activities
          WHERE thread_id = 't' AND turn_id IN ('turn')`,
      );
      assert.include(
        turnIds,
        "USING COVERING INDEX idx_projection_thread_activities_thread_turn (thread_id=? AND turn_id=?)",
      );
      const turnless = plan(
        yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN
          SELECT activity_id, sequence, created_at FROM projection_thread_activities
          WHERE thread_id = 't' AND turn_id IS NULL AND created_at >= 'a' AND created_at < 'b'`,
      );
      assert.include(
        turnless,
        "USING COVERING INDEX idx_projection_thread_activities_thread_turn (thread_id=? AND turn_id=? AND created_at>? AND created_at<?)",
      );
      const requests = plan(
        yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN
          SELECT m.message_id, json_extract(m.source_json, '$.replyTo')
          FROM projection_thread_messages m
          WHERE m.thread_id = 't' AND m.role = 'user'
            AND json_extract(m.source_json, '$.replyTo') IS NOT NULL`,
      );
      assert.include(requests, "USING INDEX idx_projection_thread_messages_user_requests");
      assert.deepStrictEqual(
        yield* sql`SELECT m.message_id AS id, json_extract(m.source_json, '$.replyTo') AS "replyTo"
          FROM projection_thread_messages m
          WHERE m.thread_id = 't' AND m.role = 'user'
            AND json_extract(m.source_json, '$.replyTo') IS NOT NULL`,
        [{ id: "request", replyTo: "home" }],
      );
    }),
  );
});
