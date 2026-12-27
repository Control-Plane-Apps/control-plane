import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// Existing installations need a forward migration invoking this helper.
// Earlier phases cannot be attributed from a snapshot of their current state.
export const upgradeManagerPhaseProvenance = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ name: string }>`PRAGMA table_info(manager_phases)`;
  const names = new Set(columns.map(({ name }) => name));
  if (!names.has("attempt"))
    yield* sql`ALTER TABLE manager_phases ADD COLUMN attempt INTEGER CHECK(attempt > 0)`;
  if (!names.has("attempt_sequence"))
    yield* sql`ALTER TABLE manager_phases ADD COLUMN attempt_sequence INTEGER`;
  if (!names.has("trigger_delivery"))
    yield* sql`ALTER TABLE manager_phases ADD COLUMN trigger_delivery TEXT`;
  if (!names.has("adopted_delivery"))
    yield* sql`ALTER TABLE manager_phases ADD COLUMN adopted_delivery TEXT`;
});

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
  yield* upgradeManagerPhaseProvenance;
  yield* sql`CREATE INDEX IF NOT EXISTS manager_phases_target ON manager_phases(next_worker_id) WHERE accepted=1 AND adopted_at IS NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS manager_phases_waiting ON manager_phases(project_id) WHERE accepted=0 AND stopped IS NULL`;
});
