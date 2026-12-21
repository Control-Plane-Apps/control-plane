import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Existing accepted flags are command receipts. They say nothing about owner consent.
  yield* sql`ALTER TABLE manager_phases ADD COLUMN scope_version INTEGER NOT NULL DEFAULT 1 CHECK(scope_version>0)`;
  yield* sql`ALTER TABLE manager_phases ADD COLUMN scope_json TEXT`;
  yield* sql`ALTER TABLE manager_phases ADD COLUMN receipt_state TEXT CHECK(receipt_state IN ('queued','delivered','accepted','working','blocked','verified'))`;
  yield* sql`ALTER TABLE manager_phases ADD COLUMN receipt_evidence TEXT`;
  yield* sql`ALTER TABLE manager_phases ADD COLUMN receipt_revision INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE TABLE manager_phase_receipts (
    request_id TEXT NOT NULL REFERENCES manager_phases(request_id) ON DELETE CASCADE,
    scope_version INTEGER NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL,
    reporter_id TEXT NOT NULL, evidence TEXT NOT NULL, recorded_at TEXT NOT NULL,
    PRIMARY KEY(request_id, scope_version, revision)
  ) STRICT`;
  // Keep delivery observations separate from explicit human or agent reports.
  yield* sql`CREATE TRIGGER manager_phase_delivery_receipts AFTER UPDATE OF receipt_state ON manager_phases
    WHEN NEW.receipt_state IN ('queued','delivered') AND NEW.receipt_state IS NOT OLD.receipt_state
    BEGIN
      UPDATE manager_phases SET receipt_revision=OLD.receipt_revision+1 WHERE request_id=NEW.request_id;
      INSERT INTO manager_phase_receipts(request_id,scope_version,revision,state,reporter_id,evidence,recorded_at)
      VALUES(NEW.request_id,NEW.scope_version,OLD.receipt_revision+1,NEW.receipt_state,
        CASE WHEN NEW.next_worker_id IS NULL THEN NEW.coordinator_id ELSE NEW.manager_id END,
        CASE WHEN NEW.receipt_state='queued' THEN 'Approved route bound' ELSE 'Start confirmed' END,
        strftime('%Y-%m-%dT%H:%M:%fZ','now'));
    END`;
});
