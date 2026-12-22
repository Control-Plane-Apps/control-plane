import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The current update belongs to the line, even when all its history has expired.
  yield* sql`CREATE TABLE projection_status_latest (
    project_id TEXT NOT NULL,
    status_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    at_ms INTEGER NOT NULL,
    actor TEXT NOT NULL,
    text TEXT NOT NULL,
    PRIMARY KEY (project_id, status_id)
  ) STRICT, WITHOUT ROWID`;
  yield* sql`CREATE TABLE projection_status_updates (
    sequence INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL,
    status_id TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    actor TEXT NOT NULL,
    text TEXT NOT NULL
  ) STRICT`;
  yield* sql`CREATE INDEX status_updates_page ON projection_status_updates(project_id, status_id, sequence DESC)`;
  yield* sql`CREATE INDEX status_updates_expiry ON projection_status_updates(at_ms)`;
});
