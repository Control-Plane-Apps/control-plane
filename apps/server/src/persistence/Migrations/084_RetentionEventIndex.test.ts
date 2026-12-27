import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";

it.effect("answers retention's old event question from the index alone", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const oldEvents = (cutoff: string) => sql<{ detail: string }>`EXPLAIN QUERY PLAN
      SELECT t.thread_id FROM projection_threads t WHERE EXISTS (
        SELECT 1 FROM orchestration_events e
        WHERE e.aggregate_kind = 'thread' AND e.stream_id = t.thread_id
          AND e.sequence <= ${100} AND e.occurred_at < ${cutoff})`;
    const byType = sql<{ detail: string }>`EXPLAIN QUERY PLAN
      SELECT 1 FROM orchestration_events e WHERE e.aggregate_kind = 'thread'
        AND e.stream_id = ${"worker"} AND e.event_type IN ('thread.settled', 'thread.archived')
        AND e.occurred_at >= ${"2026-01-01"}`;
    yield* runMigrations({ toMigrationInclusive: 83 });
    yield* sql`INSERT INTO orchestration_events
      (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
      VALUES ('one','thread','worker',1,'thread.created','2026-01-01','client','{}','{}')`;
    const plan = (rows: ReadonlyArray<{ detail: string }>) =>
      rows.map((row) => row.detail).join("\n");
    expect(plan(yield* oldEvents("2026-02-01"))).not.toContain("SEARCH e USING COVERING INDEX");

    expect(yield* runMigrations({ toMigrationInclusive: 84 })).toEqual([
      [84, "RetentionEventIndex"],
    ]);
    expect(plan(yield* oldEvents("2026-02-01"))).toMatch(
      /COVERING INDEX idx_orch_events_stream_sequence_occurred \(aggregate_kind=\? AND stream_id=\? AND sequence<\?\)/,
    );
    // Lookups by event type keep their exact index.
    expect(plan(yield* byType)).toContain(
      "idx_orch_events_stream_type (aggregate_kind=? AND stream_id=? AND event_type=?)",
    );
    expect(yield* sql`SELECT event_id FROM orchestration_events`).toEqual([{ event_id: "one" }]);

    // A release that stops at 83 opens the same database and keeps writing to it.
    expect(yield* runMigrations({ toMigrationInclusive: 83 })).toEqual([]);
    yield* sql`INSERT INTO orchestration_events
      (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
      VALUES ('two','thread','worker',2,'thread.created','2026-01-02','client','{}','{}')`;
    expect(yield* sql`SELECT event_id FROM orchestration_events ORDER BY sequence`).toHaveLength(2);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
