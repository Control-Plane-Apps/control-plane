import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { minPackedBytes, packQuietPayload } from "./codec.ts";

export class QuietCleanupDeferred extends Data.TaggedError("QuietCleanupDeferred")<{}> {}

// Rows examined per page, and full copies rewritten per transaction.
export const packPageSize = 32;
const packBatchSize = 2;

function pack(text: string) {
  const original: object = JSON.parse(text);
  const packed = packQuietPayload(original);
  return packed === original ? undefined : JSON.stringify(packed);
}

// An automatic rollback restores the database but not the sidecar holding the
// cleanup cursor. Rows the cursor calls finished are then full copies again.
// The oldest large row of each finished range tells, without reading the rest.
export const cleanupUndone = Effect.fn("cleanupUndone")(function* (
  sql: SqlClient.SqlClient,
  thread: string,
  cursor: { through: number; head: number; before: number },
) {
  for (const [first, last] of [
    [0, cursor.through],
    [cursor.before, cursor.head],
  ] as const) {
    const [row] = yield* sql<{ full: number | null }>`
      SELECT CASE WHEN json_valid(payload) THEN json_type(payload,'$.quietThread')='object' END AS full
      FROM (SELECT payload_json AS payload FROM orchestration_events
        WHERE aggregate_kind='thread' AND stream_id=${thread} AND event_type='thread.meta-updated'
          AND sequence>=${first} AND sequence<=${last} AND octet_length(payload_json)>=4096
        ORDER BY sequence LIMIT 1)`;
    if (row?.full) return true;
  }
  return false;
});

// Pack one page of old full copies, newest first. Only rows that need packing
// are loaded, so passing over finished history stays cheap.
export const packQuietPage = Effect.fn("packQuietPage")(function* (
  sql: SqlClient.SqlClient,
  thread: string,
  through: number,
  before: number,
) {
  const rows = yield* sql<{ sequence: number; state: "damaged" | "full" | null }>`
    SELECT sequence, CASE WHEN octet_length(payload_json)<${minPackedBytes} THEN NULL
      WHEN NOT json_valid(payload_json) THEN 'damaged'
      WHEN json_type(payload_json,'$.quietThread')='object' THEN 'full' END AS state
    FROM orchestration_events
    WHERE aggregate_kind='thread' AND stream_id=${thread} AND event_type='thread.meta-updated'
      AND sequence>${through} AND sequence<${before}
    ORDER BY sequence DESC LIMIT ${packPageSize}`;
  const full = rows.filter((row) => row.state === "full").map((row) => row.sequence);
  for (let i = 0; i < full.length; i += packBatchSize) {
    yield* packRows(sql, thread, full.slice(i, i + packBatchSize));
    yield* Effect.sleep("10 millis");
  }
  // Leave a damaged row exactly as it is.
  const damaged = rows.filter((row) => row.state === "damaged").map((row) => row.sequence);
  if (damaged.length) yield* Effect.logWarning("Quiet cleanup skipped damaged events", damaged);
  return rows;
});

// The write lock comes before the fence check, so a Project move can never
// start between it and the rewrite.
const packRows = (sql: SqlClient.SqlClient, thread: string, sequences: readonly number[]) =>
  sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`UPDATE project_move_fences SET move_id=move_id WHERE 0`;
      const [fenced] = yield* sql`SELECT 1 FROM project_move_fences WHERE project_id=
        (SELECT project_id FROM projection_threads WHERE thread_id=${thread})`;
      if (fenced) return yield* new QuietCleanupDeferred();
      for (const { sequence, payload } of yield* sql<{ sequence: number; payload: string }>`
        SELECT sequence,payload_json AS payload FROM orchestration_events
        WHERE sequence IN ${sql.in(sequences)}`) {
        const packed = pack(payload);
        if (packed)
          yield* sql`UPDATE orchestration_events SET payload_json=${packed} WHERE sequence=${sequence}`;
      }
    }),
  );

// Return freed pages in 256 KB steps. The freelist is durable, so this resumes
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
    yield* sql`PRAGMA incremental_vacuum(64)`;
    const remaining = yield* free;
    stalled = remaining < pages ? 0 : stalled + 1;
    pages = remaining;
    yield* Effect.sleep("10 millis");
  }
});
