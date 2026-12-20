import type * as NodeSqlite from "node:sqlite";

// The caller owns the connection. A writer takes the lock before reading so
// two clients cannot each consume the same revision or issue the same alert.
export class QuietStore {
  private readonly db: NodeSqlite.DatabaseSync;

  constructor(db: NodeSqlite.DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS quiet_threads (
        thread TEXT PRIMARY KEY, data TEXT NOT NULL, due INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS quiet_due ON quiet_threads(due) WHERE due IS NOT NULL;
      CREATE TABLE IF NOT EXISTS quiet_revisions (
        thread TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(thread, revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS quiet_alerts (
        issue TEXT PRIMARY KEY, thread TEXT NOT NULL, published INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS quiet_activity (
        thread TEXT NOT NULL, event TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(thread, event)
      ) STRICT;
    `);
  }

  transaction<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  load<T>(thread: string, revision?: number): T | undefined {
    const row =
      revision === undefined
        ? this.db.prepare("SELECT data FROM quiet_threads WHERE thread=?").get(thread)
        : this.db
            .prepare("SELECT data FROM quiet_revisions WHERE thread=? AND revision=?")
            .get(thread, revision);
    return row ? JSON.parse(String(row.data)) : undefined;
  }

  save(thread: string, data: unknown, due: number | null) {
    this.db
      .prepare(`INSERT INTO quiet_threads VALUES (?,?,?)
      ON CONFLICT(thread) DO UPDATE SET data=excluded.data, due=excluded.due`)
      .run(thread, JSON.stringify(data), due);
  }

  restore(thread: string, revision: number, data: unknown) {
    this.db
      .prepare("INSERT OR REPLACE INTO quiet_revisions VALUES (?,?,?)")
      .run(thread, revision, JSON.stringify(data));
  }

  snapshot(thread: string, revision: number, data: unknown) {
    this.db
      .prepare("INSERT INTO quiet_revisions VALUES (?,?,?)")
      .run(thread, revision, JSON.stringify(data));
  }

  defer(thread: string, until: number) {
    this.db.prepare("UPDATE quiet_threads SET due=? WHERE thread=?").run(until, thread);
  }

  claim(issue: string, thread: string, now: number) {
    return (
      this.db.prepare("INSERT OR IGNORE INTO quiet_alerts VALUES (?,?,?)").run(issue, thread, now)
        .changes === 1
    );
  }

  record(thread: string, event: string, data: unknown) {
    return (
      this.db
        .prepare("INSERT OR IGNORE INTO quiet_activity VALUES (?,?,?)")
        .run(thread, event, JSON.stringify(data)).changes === 1
    );
  }

  activity<T>(thread: string, offset: number, limit: number): T[] {
    return this.db
      .prepare(
        "SELECT data FROM quiet_activity WHERE thread=? ORDER BY rowid DESC LIMIT ? OFFSET ?",
      )
      .all(thread, limit, offset)
      .map((row) => JSON.parse(String(row.data)));
  }

  due(now: number) {
    return this.db
      .prepare("SELECT thread FROM quiet_threads WHERE due<=? ORDER BY due")
      .all(now)
      .map((row) => String(row.thread));
  }

  nextDeadline() {
    const due = this.db
      .prepare("SELECT min(due) AS due FROM quiet_threads WHERE due IS NOT NULL")
      .get()?.due;
    return due == null ? null : Number(due);
  }
}
