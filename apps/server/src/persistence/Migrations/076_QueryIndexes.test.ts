import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

layer("076_QueryIndexes", (it) => {
  it.effect("reads a thread's events of one type without scanning its other events", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 73 });
      yield* runMigrations({ toMigrationInclusive: 76 });

      const plan = (rows: ReadonlyArray<{ readonly detail: string }>) =>
        rows.map((row) => row.detail).join("\n");
      // Provider handoff history (ProviderCommandReactor).
      const history = plan(
        yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN
          SELECT sequence FROM orchestration_events
          WHERE aggregate_kind='thread' AND stream_id='t' AND sequence < 100
            AND event_type IN ('thread.created', 'thread.message-sent', 'thread.history-restored')`,
      );
      assert.include(
        history,
        "idx_orch_events_stream_type (aggregate_kind=? AND stream_id=? AND event_type=? AND sequence<?)",
      );
      // First agent turn guard (OrchestrationEngine).
      const guard = plan(
        yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN
          SELECT created.command_id FROM orchestration_events created
          WHERE created.aggregate_kind = 'thread' AND created.stream_id = 't'
            AND created.event_type = 'thread.created'
            AND created.command_id GLOB 'cp-agent-create:*'
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_events started
              WHERE started.aggregate_kind = 'thread' AND started.stream_id = created.stream_id
                AND started.event_type = 'thread.turn-start-requested'
                AND started.sequence > created.sequence
            ) LIMIT 1`,
      );
      assert.notInclude(guard, "idx_orch_events_stream_sequence");
      assert.include(
        guard,
        "idx_orch_events_stream_type (aggregate_kind=? AND stream_id=? AND event_type=? AND sequence>?)",
      );
    }),
  );

  it.effect("finds one request's start failure without scanning the agent's activity", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 76 });
      // Shape of agentPushes' deferred-retry and first-failure lookups.
      const failed = (yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN
          SELECT f.sequence FROM orchestration_events f
          WHERE f.aggregate_kind = 'thread' AND f.stream_id = 't'
            AND f.event_type = 'thread.activity-appended'
            AND json_valid(f.payload_json)
            AND json_extract(f.payload_json, '$.activity.kind') = 'provider.turn.start.failed'
            AND json_extract(f.payload_json, '$.activity.payload.requestId') = 'cp-push:m'
          ORDER BY f.sequence DESC LIMIT 1`)
        .map((row) => row.detail)
        .join("\n");
      assert.include(failed, "idx_orch_events_turn_start_failed");
    }),
  );

  it.effect("builds and keeps accepting events beside a malformed activity payload", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 75 });
      const insert = (eventId: string, version: number) => sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          actor_kind, payload_json, metadata_json
        ) VALUES (
          ${eventId}, 'thread', 'malformed', ${version}, 'thread.activity-appended',
          '2026-01-01T00:00:00.000Z', 'server', '{', '{'
        )`;
      yield* insert("before-index", 0);
      yield* runMigrations({ toMigrationInclusive: 76 });
      yield* insert("after-index", 1);
      const rows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_events WHERE stream_id = 'malformed'`;
      assert.strictEqual(rows[0]?.count, 2);
    }),
  );

  it.effect("serves lookups of the dropped prefix indexes from their longer indexes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 76 });

      const indexes = new Set(
        (yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'index'`).map((row) => row.name),
      );
      assert.isFalse(indexes.has("idx_projection_thread_activities_thread_sequence"));
      assert.isFalse(indexes.has("idx_projection_turns_thread_requested"));
      assert.isFalse(indexes.has("idx_projection_threads_project_id"));
      assert.isTrue(indexes.has("idx_projection_thread_messages_thread_created"));

      const plan = (rows: ReadonlyArray<{ readonly detail: string }>) =>
        rows.map((row) => row.detail).join("\n");
      const activities = plan(
        yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN
          SELECT activity_id FROM projection_thread_activities
          WHERE thread_id = 't' AND sequence > 5 ORDER BY sequence LIMIT 10`,
      );
      assert.include(activities, "(thread_id=? AND sequence>?)");
      assert.notInclude(activities, "TEMP B-TREE");
      const turns = plan(
        yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN
          SELECT turn_id FROM projection_turns
          WHERE thread_id = 't' ORDER BY requested_at DESC LIMIT 10`,
      );
      assert.include(turns, "(thread_id=?)");
      assert.notInclude(turns, "TEMP B-TREE");
      const threads = plan(
        yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN
          SELECT thread_id FROM projection_threads WHERE project_id = 'p'`,
      );
      assert.include(threads, "(project_id=?)");
      // The kept messages index orders the latest user message by its rowid tail.
      const latestUserMessage = plan(
        yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN
          SELECT message_id FROM projection_thread_messages
          WHERE thread_id = 't' AND role = 'user'
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      );
      assert.notInclude(latestUserMessage, "TEMP B-TREE");
    }),
  );
});
