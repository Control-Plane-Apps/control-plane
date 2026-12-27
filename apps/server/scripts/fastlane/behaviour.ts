// Experiment only. Failure behaviour of the read workers. Usage: behaviour.ts DB thread|process
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ReadWorkers, readWorkersLayer } from "../../src/persistence/ReadWorkers.ts";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";

const file = process.argv[2]!, transport = process.argv[3] as "thread" | "process";
const HANG = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 12000000) SELECT count(*) n FROM c";
const report = (name: string, value: unknown) => console.log(`${transport.padEnd(8)}${name.padEnd(46)}`, value);
const messageOf = (exit: Exit.Exit<unknown, unknown>) => Exit.isSuccess(exit) ? "ok" : String((exit.cause as { reasons?: Array<{ error?: { reason?: { message?: string }; message?: string } }> }).reasons?.[0]?.error?.reason?.message ?? exit.cause).slice(0, 90);
const rss = (pid?: number) => pid === undefined ? process.memoryUsage().rss / 1048576 : Number(/^Pss:\s+(\d+)/m.exec(NodeFS.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"))![1]) / 1024;
const wait = (ms: number) => Effect.promise(() => new Promise((r) => setTimeout(r, ms)));
let lastExit = 0;
const main = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA journal_mode = WAL`; yield* sql`PRAGMA synchronous = NORMAL`; yield* sql.unsafe("PRAGMA journal_size_limit = 33554432");
  yield* sql`CREATE TABLE seq (id INTEGER PRIMARY KEY, n INTEGER)`; yield* sql`CREATE TABLE rows_ (n INTEGER, body TEXT)`; yield* sql`INSERT INTO seq VALUES (1, 0)`;
  globalThis.gc?.();
  const workers = yield* ReadWorkers;
  while (workers.stats.startMs.length < 2) yield* wait(5);
  const read = workers.read(sql);
  yield* read(sql`SELECT count(*) FROM rows_`); yield* wait(50);
  report("start to ready, ms each", workers.stats.startMs.map((n) => +n.toFixed(0)));

  let stale = 0, torn = 0;
  for (let n = 1; n <= 2000; n++) {
    yield* sql.withTransaction(Effect.andThen(sql`UPDATE seq SET n=${n} WHERE id=1`, sql`INSERT INTO rows_ VALUES (${n}, 'x')`));
    if (n % 2 === 0) { const [row] = yield* read(sql<{ n: number }>`SELECT n FROM seq`); if (row!.n < n) stale++; }
  }
  const writer = yield* Effect.forkChild(Effect.gen(function* () { for (let n = 2001; n <= 6000; n++) { yield* sql.withTransaction(Effect.andThen(sql`UPDATE seq SET n=${n} WHERE id=1`, sql`INSERT INTO rows_ VALUES (${n}, 'x')`)); if (n % 10 === 0) yield* wait(0); } }));
  let pairs = 0;
  while (writer.pollUnsafe() === undefined) { const [seq, count] = yield* read(Effect.all([sql<{ n: number }>`SELECT n FROM seq`, Effect.andThen(wait(1), sql<{ n: number }>`SELECT count(*) n FROM rows_`)])); pairs++; if (seq[0]!.n !== count[0]!.n) torn++; }
  report("reads after a commit that missed it, of 1000", stale);
  report(`sequence and rows disagree, of ${pairs}`, torn);
  const inside = yield* sql.withTransaction(Effect.gen(function* () { yield* sql`UPDATE seq SET n=-1`; const [row] = yield* read(sql<{ n: number }>`SELECT n FROM seq`); yield* sql`UPDATE seq SET n=6000`; return row!.n; }));
  report("inside a main transaction sees uncommitted", inside === -1);
  report("write through a worker", messageOf(yield* Effect.exit(read(sql`INSERT INTO rows_ VALUES (0,'')`))));
  report("rolled back or committed, still usable", messageOf(yield* Effect.exit(read(sql`SELECT 1`))));

  const lost = [...workers.slots][0]!;
  let first = true;
  const crashed = yield* Effect.exit(read(Effect.suspend(() => { if (first) { first = false; for (const slot of workers.slots) if (!workers.idle.includes(slot)) { if (slot.pid) process.kill(slot.pid, "SIGKILL"); else void slot.request({ sql: "", params: [], crash: true }, 1000, () => {}).pipe(Effect.runFork); } } return sql<{ n: number }>`SELECT n FROM seq`; })));
  void lost;
  report("worker killed during a read", `${messageOf(crashed)}, retried on a worker: ${workers.stats.retries}, on main: ${workers.stats.fallbacks}`);
  yield* wait(200);
  report("workers after the crash", workers.slots.size);

  const at = performance.now();
  let late = 0, last = at;
  const tick = setInterval(() => { const now = performance.now(); late = Math.max(late, now - last - 2); last = now; }, 2);
  const slow = yield* Effect.exit(read(sql.unsafe(HANG)));
  report("query over its limit", `${messageOf(slow)}, after ${(performance.now() - at).toFixed(0)} ms, main late by ${late.toFixed(0)} ms`);
  const again = performance.now(); yield* read(sql`SELECT 1`); report("next read waits, ms", +(performance.now() - again).toFixed(1));
  const cancelled = yield* Effect.forkChild(read(sql.unsafe(HANG))); yield* wait(30);
  const c = performance.now(); yield* Fiber.interrupt(cancelled); report("cancel returns after, ms", +(performance.now() - c).toFixed(1));
  clearInterval(tick);
  yield* wait(300);

  const flood = yield* Effect.forEach(Array.from({ length: 40 }), () => Effect.exit(read(sql`SELECT count(*) FROM rows_, (SELECT 1 FROM rows_ LIMIT 200)`)), { concurrency: "unbounded" });
  report("40 at once, 2 workers, queue of 16", { ok: flood.filter(Exit.isSuccess).length, refused: workers.stats.refused });
  report("totals", { ...workers.stats, startMs: undefined });
  const hanging = yield* Effect.forkChild(read(sql.unsafe(HANG.replace("12000000", "30000000")))); void hanging; yield* wait(50);
  lastExit = performance.now();
});
NodeFS.rmSync(file, { force: true });
await Effect.runPromise(main.pipe(Effect.provide(readWorkersLayer({ filename: file, transport, size: 2, maxQueue: 16, timeoutMs: 500 }).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: file })), Layer.provideMerge(NodeServices.layer))), Effect.scoped) as Effect.Effect<void>);
report("close with a query running, ms", +(performance.now() - lastExit).toFixed(1));
process.on("exit", () => { NodeFS.writeSync(1, `${transport.padEnd(8)}EXIT ${Date.now()}\n`); });
void NodeSqlite;
process.exit(0);
