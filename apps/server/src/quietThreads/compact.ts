import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

// The command transaction writes the new snapshot, projection and receipt together.
// Keep a replayable latest event. Older envelopes still carry their original
// sequence, command identity, updatedAt and any unrelated metadata.
export function supersedeQuietSnapshot(sql: SqlClient.SqlClient, thread: string, sequence: number) {
  return sql`
    UPDATE orchestration_events SET payload_json=json_remove(payload_json,'$.quietThread')
    WHERE sequence=(
      SELECT sequence FROM orchestration_events
      WHERE aggregate_kind='thread' AND stream_id=${thread} AND sequence<${sequence}
        AND event_type='thread.meta-updated' AND json_type(payload_json,'$.quietThread')='object'
      ORDER BY sequence DESC LIMIT 1
    )`;
}

// Start only after recovery has committed the evidence to the sidecar.
// Advance by metadata rows, including already compacted pages on restart.
export const compactQuietSnapshots = Effect.fn("compactQuietSnapshots")(function* (
  sql: SqlClient.SqlClient,
  thread: string,
) {
  let before = Number.MAX_SAFE_INTEGER;
  let keep = true;
  const incremental =
    (yield* sql<{ auto_vacuum: number }>`PRAGMA auto_vacuum`)[0]?.auto_vacuum === 2;
  for (;;) {
    const rows: readonly { sequence: number; snapshot: number }[] = yield* sql`
      SELECT sequence, json_type(payload_json,'$.quietThread')='object' AS snapshot
      FROM orchestration_events
      WHERE aggregate_kind='thread' AND stream_id=${thread} AND event_type='thread.meta-updated' AND sequence<${before}
      ORDER BY sequence DESC LIMIT 8`;
    if (!rows.length) return;
    before = rows[rows.length - 1]!.sequence;
    const ids = rows.filter((row) => row.snapshot).map((row) => row.sequence);
    if (keep && ids.length) {
      ids.shift();
      keep = false;
    }
    if (ids.length) {
      yield* sql`UPDATE orchestration_events SET payload_json=json_remove(payload_json,'$.quietThread')
        WHERE sequence IN ${sql.in(ids)}`;
      if (incremental) yield* sql`PRAGMA incremental_vacuum(512)`;
      yield* Effect.sleep("10 millis");
    } else yield* Effect.yieldNow;
  }
});
