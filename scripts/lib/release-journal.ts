// @effect-diagnostics nodeBuiltinImport:off - Standalone release tooling.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import type { Journal } from "./fork-publication.ts";

// The lock and the committed receipts use separate databases. A dead process
// loses its OS lock without rolling back the last intent.
export async function withJournal<T>(
  directory: string,
  scope: string,
  run: (journal: Journal) => Promise<T>,
  scopeFile?: string,
) {
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = new NodeSqlite.DatabaseSync(NodePath.join(directory, "writer.sqlite"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const db = new NodeSqlite.DatabaseSync(NodePath.join(directory, "receipts.sqlite"));
    try {
      db.exec(
        "CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ')), key TEXT, value TEXT)",
      );
      const read = db.prepare("SELECT value FROM events WHERE key=? ORDER BY id DESC LIMIT 1");
      const write = db.prepare("INSERT INTO events(key,value) VALUES (?,?)");
      const get = (key: string) => read.get(key)?.value as string | undefined;
      const save = (key: string, value: string) => {
        write.run(key, value);
      };
      if (get("scope") === undefined) save("scope", scope);
      const guard = () => {
        if (
          get("scope") !== scope ||
          (scopeFile && NodeFS.readFileSync(scopeFile, "utf8") !== scope)
        )
          throw Error("Approval scope changed");
        if (NodeFS.existsSync(NodePath.join(directory, "STOP"))) save("stop", "requested");
        if (get("stop")) throw Error("Release stopped");
        if (NodeFS.existsSync(NodePath.join(directory, "HOLD"))) throw Error("Release paused");
      };
      if (get("scope") !== scope) throw Error("Approval scope changed");
      return await run({ get, save, guard });
    } finally {
      db.close();
    }
  } finally {
    lock.close();
  }
}
