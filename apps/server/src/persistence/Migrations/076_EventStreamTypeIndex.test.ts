import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

layer("076_EventStreamTypeIndex", (it) => {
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
});
