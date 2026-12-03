import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE auth_sessions ADD COLUMN paired_ui INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE TABLE machine_project_inbox (
    caller TEXT PRIMARY KEY, revision INTEGER NOT NULL, accepted INTEGER NOT NULL, list TEXT
  )`;
  yield* sql`CREATE TABLE machine_project_outbox (
    destination TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0, digest TEXT, sent INTEGER NOT NULL DEFAULT 0
  )`;
  // Membership checks the latest creation, including a creation restored during a move.
  yield* sql`CREATE INDEX machine_project_thread_creation ON orchestration_events(stream_id,sequence DESC)
    WHERE aggregate_kind='thread' AND (event_type='thread.created' OR
      (event_type='thread.history-restored' AND json_extract(payload_json,'$.event.type')='thread.created'))`;
  yield* sql`CREATE INDEX machine_link_child ON agent_machine_link_renewals(child_session_id)`;
});
