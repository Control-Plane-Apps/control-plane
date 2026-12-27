// Experiment only. What a reader that stays in one transaction does to the WAL.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
const file = process.argv[2]!;
for (const f of [file, `${file}-wal`, `${file}-shm`]) NodeFS.rmSync(f, { force: true });
const db = new NodeSqlite.DatabaseSync(file);
db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA journal_size_limit=33554432; CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)");
const insert = db.prepare("INSERT INTO t (body) VALUES (?)");
const body = "x".repeat(2_000);
const mb = () => +(NodeFS.statSync(`${file}-wal`).size / 1048576).toFixed(1);
const write = (megabytes: number) => { const ms: number[] = []; for (let i = 0; i < megabytes * 100; i++) { const at = performance.now(); db.exec("BEGIN"); for (let k = 0; k < 5; k++) insert.run(body); db.exec("COMMIT"); ms.push(performance.now() - at); } ms.sort((a, b) => a - b); return { p50: +ms[ms.length >> 1]!.toFixed(2), p99: +ms[Math.floor(ms.length * 0.99)]!.toFixed(2), max: +ms.at(-1)!.toFixed(1) }; };
console.log("no reader, 100 MB written:", write(100), "wal MB", mb());
const reader = new NodeSqlite.DatabaseSync(file, { readOnly: true });
reader.exec("BEGIN"); reader.prepare("SELECT count(*) FROM t").all();
console.log("reader open, 100 MB written:", write(100), "wal MB", mb(), "checkpoint", db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get());
reader.exec("COMMIT");
const at = performance.now(); insert.run(body); console.log("first commit after the reader ends, ms", +(performance.now() - at).toFixed(1), "wal MB", mb());
console.log("then 20 MB written:", write(20), "wal MB", mb());
for (let i = 0; i < 400; i++) { reader.exec("BEGIN"); reader.prepare("SELECT max(id) FROM t").all(); write(0.1); reader.exec("COMMIT"); }
console.log("back to back short readers, 40 MB written: wal MB", mb());
reader.close(); db.close(); for (const f of [file, `${file}-wal`, `${file}-shm`]) NodeFS.rmSync(f, { force: true });
