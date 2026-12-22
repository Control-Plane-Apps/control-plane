import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { packQuietPayload } from "./codec.ts";

// Only touch native rows in the current ownership interval. Check the fence
// and retirement again in the write itself, since a move can start between pages.
export const compactQuietSnapshots = Effect.fn("compactQuietSnapshots")(function* (
  sql: SqlClient.SqlClient,
  thread: string,
) {
  let before = Number.MAX_SAFE_INTEGER;
  const boundary = sql`SELECT coalesce(max(sequence),0) FROM orchestration_events
    WHERE aggregate_kind='thread' AND stream_id=${thread} AND event_type='thread.deleted'
    AND substr(command_id,1,19)='cp-project-cleanup:'`;
  const fenced = sql`SELECT 1 FROM project_move_fences WHERE project_id IN
    (SELECT project_id FROM projection_threads WHERE thread_id=${thread})
    UNION ALL SELECT 1 FROM project_move_history_claims WHERE kind='thread' AND identity=${thread}`;
  for (;;) {
    const rows = yield* sql<{ sequence: number; payload_json: string }>`
      SELECT sequence,payload_json FROM orchestration_events
      WHERE aggregate_kind='thread' AND stream_id=${thread} AND event_type='thread.meta-updated'
        AND sequence<${before} AND sequence>(${boundary})
        AND octet_length(payload_json)>=1024 AND json_type(payload_json,'$.quietThread.revision') IS NOT NULL
      ORDER BY sequence DESC LIMIT 4`;
    if (!rows.length) break;
    const changes = rows.flatMap(({ sequence, payload_json }) => {
      const original: object = JSON.parse(payload_json);
      const packed = packQuietPayload(original);
      return packed === original ? [] : [{ sequence, payload_json, replacement: JSON.stringify(packed) }];
    });
    const blocked = yield* sql.withTransaction(Effect.gen(function* () {
      for (const row of changes) {
        yield* sql`UPDATE orchestration_events SET payload_json=${row.replacement}
          WHERE sequence=${row.sequence} AND payload_json=${row.payload_json}
          AND sequence>(${boundary}) AND NOT EXISTS (${fenced})`;
      }
      return (yield* fenced).length > 0;
    }));
    if (!blocked) before = rows[rows.length - 1]!.sequence;
    yield* Effect.sleep(blocked ? "5 seconds" : "10 millis");
  }
});

// Freelist state survives a crash between the last rewrite and the first vacuum.
export const reclaimQuietPages = Effect.fn("reclaimQuietPages")(function* (sql: SqlClient.SqlClient) {
  if ((yield* sql<{ auto_vacuum: number }>`PRAGMA auto_vacuum`)[0]?.auto_vacuum !== 2) return;
  const free = sql<{ freelist_count: number }>`PRAGMA freelist_count`;
  let pages = (yield* free)[0]!.freelist_count;
  while (pages > 0) {
    yield* sql`PRAGMA incremental_vacuum(256)`;
    const remaining = (yield* free)[0]!.freelist_count;
    yield* Effect.sleep(remaining >= pages ? "1 second" : "10 millis");
    pages = remaining;
  }
});
