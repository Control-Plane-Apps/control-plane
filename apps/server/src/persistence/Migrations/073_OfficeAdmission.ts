import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The unprivileged broker adapter serializes with agent_admission in this
  // same database. A process identity cannot acquire a second grant.
  yield* sql`CREATE TABLE IF NOT EXISTS office_admission (
    boot TEXT NOT NULL, pid INTEGER NOT NULL, birth INTEGER NOT NULL,
    peak_bytes INTEGER NOT NULL, peak_millicores INTEGER NOT NULL,
    generation TEXT NOT NULL, granted REAL NOT NULL, direct INTEGER NOT NULL,
    PRIMARY KEY(boot, pid, birth)
  ) STRICT`;
  yield* sql`CREATE TABLE IF NOT EXISTS office_provider (
    thread_id TEXT PRIMARY KEY REFERENCES agent_admission(thread_id) ON DELETE CASCADE,
    request_id TEXT NOT NULL, boot TEXT NOT NULL, pid INTEGER NOT NULL, birth INTEGER NOT NULL
  ) STRICT`;
});
