import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Agents started on linked machines, one row each; see `agentMachines/linkedAgentDatabase.ts`.
 * Starts switched off and empty: `remote-agents.json` stays in charge until `active` is 1, and
 * `active` only changes in the transaction that imports that file. An older release ignores
 * these tables.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // `record` is the whole record without the results below. The other columns repeat parts of
  // it for lookups. A removed agent keeps its row for a while, so another server can notice.
  yield* sql`CREATE TABLE IF NOT EXISTS linked_agents (
    thread_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    creator_thread_id TEXT NOT NULL,
    state TEXT NOT NULL,
    manager INTEGER NOT NULL,
    held INTEGER NOT NULL,
    queued INTEGER NOT NULL,
    ended_at TEXT,
    position INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    copied_hash TEXT,
    removed_at TEXT,
    record TEXT NOT NULL
  ) STRICT`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_linked_agents_revision ON linked_agents(revision)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_linked_agents_project ON linked_agents(project_id, state)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_linked_agents_machine ON linked_agents(machine_id, state)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_linked_agents_creator ON linked_agents(creator_thread_id)`;
  yield* sql`CREATE TABLE IF NOT EXISTS linked_agent_results (
    thread_id TEXT NOT NULL,
    result_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    assignment TEXT,
    placement TEXT,
    PRIMARY KEY (thread_id, result_id)
  ) STRICT, WITHOUT ROWID`;
  // `unreadable` holds the text of agents the import could not read. The copy_* columns
  // describe the last `remote-agents.json` written for older releases.
  yield* sql`CREATE TABLE IF NOT EXISTS linked_agent_store (
    id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
    active INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0,
    imported_at TEXT,
    imported_hash TEXT,
    import_error TEXT,
    unreadable TEXT NOT NULL DEFAULT '[]',
    reports TEXT NOT NULL DEFAULT '[]',
    hold_number INTEGER NOT NULL DEFAULT 0,
    copy_kind TEXT,
    copy_revision INTEGER,
    copy_hash TEXT,
    next_copy_hash TEXT
  ) STRICT`;
  yield* sql`INSERT OR IGNORE INTO linked_agent_store (id) VALUES (1)`;
});
