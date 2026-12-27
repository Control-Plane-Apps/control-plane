import * as NodeSqlite from "node:sqlite";
import * as NodeFS from "node:fs";
import type { QuietActivity, QuietAnswerReceipt, QuietEvidence } from "@cp/contracts";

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
      CREATE TABLE IF NOT EXISTS quiet_recovery_cursor (
        thread TEXT NOT NULL, source TEXT NOT NULL, through INTEGER NOT NULL,
        head INTEGER NOT NULL, before INTEGER NOT NULL, PRIMARY KEY(thread, source)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS quiet_answers (
        thread TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL,
        version TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(thread, message, status, version)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS quiet_recovery_decisions (
        thread TEXT NOT NULL, status TEXT NOT NULL, version TEXT NOT NULL,
        message TEXT NOT NULL, answered INTEGER NOT NULL, PRIMARY KEY(thread,status,version)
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
      ON CONFLICT(thread) DO UPDATE SET data=excluded.data, due=excluded.due
      WHERE data<>excluded.data OR due IS NOT excluded.due`)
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

  // Descend newest first. Only move the completed watermark after every
  // older page in this range has committed with its own resume cursor.
  cursor(thread: string, source: string) {
    const row = this.db
      .prepare("SELECT through,head,before FROM quiet_recovery_cursor WHERE thread=? AND source=?")
      .get(thread, source);
    return {
      through: Number(row?.through ?? -1),
      head: Number(row?.head ?? -1),
      before: Number(row?.before ?? Number.MAX_SAFE_INTEGER),
    };
  }

  checkpoint(thread: string, source: string, through: number, head: number, before: number) {
    this.db
      .prepare("INSERT OR REPLACE INTO quiet_recovery_cursor VALUES (?,?,?,?,?)")
      .run(thread, source, through, head, before);
  }

  // A correction can be in a newer project page than the answer it replaced.
  recoverDecision(thread: string, answer: QuietAnswerReceipt) {
    // Track one winner per version as pages arrive. Building an index over
    // every historical answer at startup would itself be an unbounded scan.
    const answered = Date.parse(answer.answeredAt);
    const winner = this.db
      .prepare(`INSERT INTO quiet_recovery_decisions VALUES (?,?,?,?,?)
      ON CONFLICT(thread,status,version) DO UPDATE SET message=excluded.message, answered=excluded.answered
      WHERE excluded.answered>answered OR excluded.message=message
      RETURNING message`)
      .get(thread, answer.statusId, answer.version, answer.messageId, answered);
    this.recordAnswers(thread, [winner ? answer : { ...answer, stage: "replaced" }], true);
  }

  // Import whole rolling windows in SQLite, without preparing a statement
  // for every repeated activity or replacing newer live evidence.
  recoverActivity(thread: string, activity: string) {
    this.db
      .prepare(`INSERT OR IGNORE INTO quiet_activity
      SELECT ?, json_extract(value,'$.id'), value FROM json_each(?)`)
      .run(thread, activity);
  }

  recoverAnswers(thread: string, answers: string) {
    this.db
      .prepare(`INSERT OR IGNORE INTO quiet_answers
      SELECT ?, json_extract(value,'$.messageId'), json_extract(value,'$.statusId'),
        json_extract(value,'$.version'), value FROM json_each(?)
      WHERE json_extract(value,'$.coordinatorThreadId')=?`)
      .run(thread, answers, thread);
  }

  revisionPage(thread: string, through: number, before: number, limit: number) {
    return this.db
      .prepare(`SELECT revision, json_extract(data,'$.answerReceipts') AS answers
      FROM quiet_revisions WHERE thread=? AND revision>? AND revision<? ORDER BY revision DESC LIMIT ?`)
      .all(thread, through, before, limit)
      .map((row) => ({
        sequence: Number(row.revision),
        answers: row.answers ? String(row.answers) : null,
      }));
  }

  recordAnswers(thread: string, answers: readonly QuietAnswerReceipt[], missingOnly = false) {
    const write = this.db.prepare(`INSERT INTO quiet_answers VALUES (?,?,?,?,?)
      ON CONFLICT(thread,message,status,version) DO UPDATE SET data=excluded.data
      WHERE ? AND data<>excluded.data`);
    for (const answer of answers) {
      if (answer.coordinatorThreadId === thread)
        write.run(
          thread,
          answer.messageId,
          answer.statusId,
          answer.version,
          JSON.stringify(answer),
          Number(!missingOnly),
        );
    }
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

// A missing sidecar (older host or restored database) must never hide a reply.
// Use the same message window as the turn query. No scan of older thread history.
export function readQuietPage(
  path: string,
  thread: string,
  messages: readonly { messageId: string; turnId: string | null; role: string }[],
) {
  const evidence = new Map<string, QuietEvidence>();
  if (!messages.length || !NodeFS.existsSync(path)) return evidence;
  const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='quiet_answers'").get())
      return evidence;
    const events = new Map<string, string>();
    const users: string[] = [];
    for (const { messageId, turnId, role } of messages) {
      if (role === "user") {
        users.push(messageId);
        events.set(messageId, messageId);
      } else if (turnId && !events.has("turn:" + turnId)) events.set("turn:" + turnId, messageId);
    }
    // Drive both lookups from this page, probing the thread-scoped primary keys.
    for (const row of db
      .prepare(`SELECT a.event,a.data FROM json_each(?) page
        CROSS JOIN quiet_activity a WHERE a.thread=? AND a.event=page.value`)
      .all(JSON.stringify([...events.keys()]), thread)) {
      const id = events.get(String(row.event));
      if (id) evidence.set(id, { activity: JSON.parse(String(row.data)) as QuietActivity });
    }
    for (const row of db
      .prepare(`SELECT a.message,a.data FROM json_each(?) page
        CROSS JOIN quiet_answers a WHERE a.thread=? AND a.message=page.value`)
      .all(JSON.stringify(users), thread)) {
      const id = String(row.message);
      const current = evidence.get(id);
      const { retryable: _retryable, ...answer } = JSON.parse(
        String(row.data),
      ) as QuietAnswerReceipt;
      evidence.set(id, { ...current, answers: [...(current?.answers ?? []), answer] });
    }
    return evidence;
  } finally {
    db.close();
  }
}
