import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Migration 077: Database retention watermark state, durable multi-segment
 * thread provider history ledger, event horizon index, and dead
 * `checkpoint_diff_blobs` cleanup.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_retention_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      pruned_through_sequence INTEGER NOT NULL DEFAULT 0,
      last_pruned_at TEXT,
      last_vacuum_at TEXT,
      auto_vacuum_migrated_at TEXT,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    INSERT OR IGNORE INTO orchestration_retention_state (
      id,
      pruned_through_sequence,
      last_pruned_at,
      last_vacuum_at,
      auto_vacuum_migrated_at,
      updated_at
    )
    VALUES (1, 0, NULL, NULL, NULL, datetime('now'))
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_provider_history_index (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      title TEXT,
      model_selection_json TEXT,
      working_directory TEXT,
      provider_name TEXT NOT NULL,
      provider_instance_id TEXT,
      provider_session_id TEXT NOT NULL,
      claude_account_id TEXT,
      resume_cursor_json TEXT,
      switch_reason TEXT NOT NULL CHECK (
        switch_reason IN ('initial', 'switch', 'rotation', 'account-handover', 'prune-snapshot')
      ),
      settled_at TEXT,
      archived_at TEXT,
      deleted_at TEXT,
      pull_requests_json TEXT,
      created_at TEXT NOT NULL,
      last_active_at TEXT NOT NULL,
      history_pruned_before_at TEXT,
      pruned_message_count INTEGER NOT NULL DEFAULT 0,
      pruned_activity_count INTEGER NOT NULL DEFAULT 0
    )
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_provider_history_unique_segment
    ON thread_provider_history_index(thread_id, provider_name, provider_session_id)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_thread_provider_history_thread_active
    ON thread_provider_history_index(thread_id, last_active_at DESC)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_thread_provider_history_project_active
    ON thread_provider_history_index(project_id, last_active_at DESC)
  `;

  // No index on orchestration_events(occurred_at, ...): every retention query
  // filters by stream and is served by idx_orch_events_stream_sequence.

  yield* sql`DELETE FROM checkpoint_diff_blobs`;
});
