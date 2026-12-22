import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { minPackedBytes, packQuietPayload } from "./codec.ts";

export class QuietCleanupDeferred extends Data.TaggedError("QuietCleanupDeferred")<{}> {}

export const packPageSize = 4;

function pack(text: string) {
  try {
    const original: object = JSON.parse(text);
    const packed = packQuietPayload(original);
    return packed === original ? undefined : JSON.stringify(packed);
  } catch {
    // Leave a damaged row exactly as it is.
    return undefined;
  }
}

// Pack one page of old full copies, newest first. The write lock comes before
// the fence check, so a Project move can never start between it and the rewrite.
export const packQuietPage = Effect.fn("packQuietPage")(function* (
  sql: SqlClient.SqlClient,
  thread: string,
  through: number,
  before: number,
) {
  const { rows, changed } = yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`UPDATE project_move_fences SET move_id=move_id WHERE 0`;
      const [fenced] = yield* sql`SELECT 1 FROM project_move_fences WHERE project_id=
        (SELECT project_id FROM projection_threads WHERE thread_id=${thread})`;
      if (fenced) return yield* new QuietCleanupDeferred();
      const rows = yield* sql<{ sequence: number; payload: string | null }>`
        SELECT sequence,CASE WHEN octet_length(payload_json)>=${minPackedBytes} THEN payload_json END AS payload
        FROM orchestration_events
        WHERE aggregate_kind='thread' AND stream_id=${thread} AND event_type='thread.meta-updated'
          AND sequence>${through} AND sequence<${before}
        ORDER BY sequence DESC LIMIT ${packPageSize}`;
      let changed = false;
      for (const { sequence, payload } of rows) {
        const packed = payload && pack(payload);
        if (!packed) continue;
        changed = true;
        yield* sql`UPDATE orchestration_events SET payload_json=${packed} WHERE sequence=${sequence}`;
      }
      return { rows, changed };
    }),
  );
  if (changed) yield* Effect.sleep("10 millis");
  return rows;
});

// Return freed pages in 1 MB steps. The freelist is durable, so this resumes
// after a restart. Retention sweeps keep returning pages if progress stops here.
export const reclaimQuietPages = Effect.fn("reclaimQuietPages")(function* (
  sql: SqlClient.SqlClient,
) {
  const [mode] = yield* sql<{ auto_vacuum: number }>`PRAGMA auto_vacuum`;
  if (mode?.auto_vacuum !== 2) return;
  const free = sql<{ freelist_count: number }>`PRAGMA freelist_count`.pipe(
    Effect.map((rows) => rows[0]?.freelist_count ?? 0),
  );
  let pages = yield* free;
  for (let stalled = 0; pages > 0 && stalled < 10;) {
    yield* sql`PRAGMA incremental_vacuum(256)`;
    const remaining = yield* free;
    stalled = remaining < pages ? 0 : stalled + 1;
    pages = remaining;
    yield* Effect.sleep("10 millis");
  }
});
