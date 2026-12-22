import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import { fromLatestCreation } from "./threadCreation.ts";

const layer = it.layer(NodeSqliteClient.layerMemory());

layer("fromLatestCreation", (it) => {
  it.effect("finds the latest creation without reading the rest of the thread", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const add = (thread: string, version: number, type: string, payload: string) => sql`
        INSERT INTO orchestration_events
          (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json)
        VALUES (${`${thread}-${version}`}, 'thread', ${thread}, ${version}, ${type}, '2026-01-01T00:00:00.000Z', 'client', ${payload}, '{}')`;
      const restored = (type: string) => `{"event":{"type":"${type}"}}`;
      yield* add("native", 1, "thread.created", "{}");
      yield* add("native", 2, "thread.message-sent", "{}");
      yield* add("moved", 1, "thread.created", "{}");
      yield* add("moved", 2, "thread.history-restored", restored("thread.created"));
      yield* add("moved", 3, "thread.history-restored", restored("thread.message-sent"));
      yield* add("none", 1, "thread.history-restored", restored("thread.message-sent"));

      const find = (thread: string) =>
        sql<{ readonly event_id: string }>`SELECT event_id ${fromLatestCreation(sql, thread)}`;
      assert.deepEqual(yield* find("native"), [{ event_id: "native-1" }]);
      assert.deepEqual(yield* find("moved"), [{ event_id: "moved-2" }]);
      assert.deepEqual(yield* find("none"), []);

      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN SELECT event_id ${fromLatestCreation(sql, "native")}`;
      assert.include(
        plan.map((row) => row.detail).join("\n"),
        "idx_orch_events_stream_type (aggregate_kind=? AND stream_id=? AND event_type=?)",
      );
    }),
  );
});
