import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layerMemory())("078_ProjectionThreadsCreatedBy", (it) => {
  it.effect("backfills each thread's creator from its latest creation event", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 77 });
      const now = "2026-01-01T00:00:00.000Z";
      for (const threadId of ["worker", "restored", "manager"]) {
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode,
            created_at, updated_at
          ) VALUES (
            ${threadId}, 'project', 'Thread',
            '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', ${now}, ${now}
          )
        `;
      }
      let version = 0;
      const event = (streamId: string, type: string, payload: unknown) => sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          actor_kind, payload_json, metadata_json
        ) VALUES (
          ${`event-${++version}`}, 'thread', ${streamId}, ${version}, ${type}, ${now},
          'server', ${JSON.stringify(payload)}, '{}'
        )`;
      // A re-created thread keeps the creator of its latest incarnation.
      yield* event("worker", "thread.created", { threadId: "worker", createdByThreadId: "old" });
      yield* event("worker", "thread.created", {
        threadId: "worker",
        createdByThreadId: "manager",
      });
      yield* event("restored", "thread.history-restored", {
        threadId: "restored",
        event: { type: "thread.created", payload: { createdByThreadId: "manager" } },
      });
      yield* event("manager", "thread.created", { threadId: "manager" });

      yield* runMigrations({ toMigrationInclusive: 78 });
      const rows = yield* sql<{ readonly threadId: string; readonly createdBy: string | null }>`
        SELECT thread_id AS "threadId", created_by_thread_id AS "createdBy"
        FROM projection_threads ORDER BY thread_id
      `;
      assert.deepEqual(rows, [
        { threadId: "manager", createdBy: null },
        { threadId: "restored", createdBy: "manager" },
        { threadId: "worker", createdBy: "manager" },
      ]);
    }),
  );
});
