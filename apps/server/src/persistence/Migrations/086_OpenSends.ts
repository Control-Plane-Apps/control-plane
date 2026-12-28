import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Agent sends whose tool call has not ended; see `mcp/toolkits/threads/openSends.ts`.
 * Starts empty, so sends from before this version are never reported. An older
 * release ignores the table, and `last_sequence` stops following the event log when it runs,
 * which marks the rows it left behind.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS open_sends (
    send_id TEXT PRIMARY KEY NOT NULL,
    sender_id TEXT NOT NULL,
    turn_id TEXT,
    target_id TEXT NOT NULL,
    target_label TEXT NOT NULL,
    text TEXT,
    digest TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_sequence INTEGER NOT NULL,
    message_id TEXT,
    queue_entry TEXT,
    cut_at TEXT,
    resumes_after INTEGER
  ) STRICT`;
});
