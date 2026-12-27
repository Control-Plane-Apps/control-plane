import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// Only new claims enter this ledger. Neither acceptance nor an old native
// event tells us how many earlier attempts failed to reach the destination.
export const createManagerPhaseClaims = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS manager_phase_claims (
    request_id TEXT NOT NULL REFERENCES manager_phases(request_id),
    attempt INTEGER NOT NULL CHECK(attempt BETWEEN 1 AND 9007199254740991),
    project_id TEXT NOT NULL, assignment_id TEXT NOT NULL, phase_id TEXT NOT NULL,
    manager_id TEXT NOT NULL, decision_id TEXT NOT NULL, destination_id TEXT NOT NULL,
    target_id TEXT NOT NULL, not_delivered TEXT CHECK(length(trim(not_delivered)) > 0),
    PRIMARY KEY(request_id, attempt)
  ) STRICT`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS manager_phase_open_claim
    ON manager_phase_claims(request_id) WHERE not_delivered IS NULL`;
});
