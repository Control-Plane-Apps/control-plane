import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS manager_phases (
   request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, manager_id TEXT NOT NULL,
   coordinator_id TEXT NOT NULL, assignment_id TEXT NOT NULL, phase_id TEXT NOT NULL,
   decision_id TEXT NOT NULL, destination_id TEXT NOT NULL, action TEXT NOT NULL,
   results_json TEXT NOT NULL, approved_sequence INTEGER NOT NULL,
   trigger_worker_id TEXT, trigger_request_id TEXT, trigger_turn_id TEXT, trigger_completed_at TEXT,
   trigger_sequence INTEGER, adopted_at TEXT, adopted_turn_id TEXT, adopted_sequence INTEGER,
   next_worker_id TEXT, source_json TEXT, hold TEXT, stopped TEXT, blocker TEXT, accepted INTEGER NOT NULL DEFAULT 0,
   UNIQUE(project_id,assignment_id,phase_id)
 ) STRICT`;
  yield* sql`CREATE INDEX IF NOT EXISTS manager_phases_target ON manager_phases(next_worker_id) WHERE accepted=1 AND adopted_at IS NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS manager_phases_waiting ON manager_phases(project_id) WHERE accepted=0 AND stopped IS NULL`;
});
