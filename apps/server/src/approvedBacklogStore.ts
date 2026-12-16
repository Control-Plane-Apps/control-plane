// @effect-diagnostics nodeBuiltinImport:off - isolated offline SQLite adapter.
import * as NodeSqlite from "node:sqlite";

// Each change returns at most one replacement. The snapshot and replacement
// share a write transaction, so a competing process must observe the new state.
export function openPhaseStore<Row extends object>(
  path: string,
  key: (row: Row) => string,
  decode: (value: unknown) => Row,
) {
  const db = new NodeSqlite.DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=1000;
      PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS approved_phases (
      id TEXT PRIMARY KEY, body TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS observed_gaps (id TEXT PRIMARY KEY) STRICT`);
  } catch (error) {
    db.close();
    throw error;
  }

  function read() {
    const rows = new Map<string, Row>();
    for (const record of db.prepare("SELECT id, body FROM approved_phases ORDER BY rowid").all()) {
      const row = decode(JSON.parse(String(record.body)));
      if (key(row) !== record.id) throw new Error("Invalid phase identity");
      rows.set(record.id, row);
    }
    return rows;
  }

  // Serialize selection with the durable write, including across two open handles.
  function transaction<T>(change: (rows: Map<string, Row>) => T) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = change(read());
      db.exec("COMMIT");
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }

  function write<T extends Row | null>(change: (rows: Map<string, Row>) => T) {
    return transaction((rows) => {
      const result = change(rows);
      if (result !== null) save(result);
      return result;
    });
  }

  function recordGaps<T extends { key: string }>(select: (rows: Map<string, Row>) => T[]) {
    return transaction((rows) => {
      const insert = db.prepare("INSERT INTO observed_gaps VALUES (?) ON CONFLICT(id) DO NOTHING");
      return select(rows).filter((gap) => insert.run(gap.key).changes === 1);
    });
  }

  function save(row: Row) {
    db.prepare(`INSERT INTO approved_phases VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(key(row), JSON.stringify(row));
  }

  return { read, write, recordGaps, close: () => db.close() };
}
