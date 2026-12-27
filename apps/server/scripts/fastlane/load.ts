// Experiment only. Main thread delay while heavy reads run at once. load.ts DB BASE LONG off|thread|process
import { ProjectId, ThreadId } from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { dropFileCache } from "../../integration/LargeDatabaseColdFile.integration.ts";
import { makeAgentPushQueries } from "../../src/orchestration/agentPushes.ts";
import { ProjectionSnapshotQuery } from "../../src/orchestration/Services/ProjectionSnapshotQuery.ts";
import { ReadWorkers } from "../../src/persistence/ReadWorkers.ts";
import { environment } from "./env.ts";
const [file, baseDir, longId, mode] = process.argv.slice(2) as [
  string,
  string,
  string,
  "off" | "thread" | "process",
];
const pct = (xs: number[]) => {
  const s = xs.toSorted((a, b) => a - b);
  const f = (q: number) => +(s[Math.min(s.length - 1, Math.floor(s.length * q))] ?? 0).toFixed(0);
  return `${f(0.5)}/${f(0.95)}/${f(1)}`;
};
const main = Effect.gen(function* () {
  const query = yield* ProjectionSnapshotQuery;
  const sql = yield* SqlClient.SqlClient;
  const pushes = makeAgentPushQueries(sql);
  const workers = Option.getOrUndefined(yield* Effect.serviceOption(ReadWorkers));
  const read = workers ? workers.read(sql) : <A, E, R>(e: Effect.Effect<A, E, R>) => e;
  const long = ThreadId.make(longId);
  const [p] = yield* sql<{
    id: string;
  }>`SELECT project_id id FROM projection_threads WHERE thread_id=${long}`;
  const project = ProjectId.make(p!.id);
  while (workers && workers.stats.startMs.length < 2) yield* Effect.sleep(20);
  const groups: Record<string, Array<Effect.Effect<unknown, unknown>>> = {
    "deliveries, search": [
      query.searchThreads({ query: "ba", limit: 50 } as never),
      read(pushes.listDeliveries(project)),
      read(pushes.listProjectsWithHeldDeliveries()),
      read(pushes.hasHeldDelivery(long)),
    ],
    snapshots: [
      query.getShellSnapshot(),
      query.getCommandReadModel(),
      query.getThreadDetailSnapshot(long),
      query.getThreadDetailSnapshot(long, { turnLimit: 10 }),
    ],
  };
  for (const [name, effects] of Object.entries(groups)) for (const e of effects) yield* e;
  startedAt = performance.now();
  for (const phase of ["warm", "cold"])
    for (const [name, effects] of Object.entries(groups)) {
      const late: number[] = [],
        took: number[] = [];
      let last = performance.now(),
        stop = false;
      if (phase === "cold") {
        yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
      }
      const tick = setInterval(() => {
        const now = performance.now();
        late.push(Math.max(0, now - last - 5));
        last = now;
      }, 5);
      const drop =
        phase === "cold"
          ? setInterval(() => dropFileCache(file, process.platform), 500)
          : undefined;
      const cpu = process.threadCpuUsage(),
        at = performance.now();
      yield* Effect.forEach(
        effects,
        (e, i) =>
          Effect.gen(function* () {
            yield* Effect.sleep(i * 40);
            while (!stop) {
              const at = performance.now();
              yield* Effect.catch(e, () => Effect.sync(() => void failed++));
              took.push(performance.now() - at);
              yield* Effect.sleep(150);
              if (performance.now() - startedAt > 5_000) stop = true;
            }
          }),
        { concurrency: "unbounded", discard: true },
      );
      const used = process.threadCpuUsage(cpu);
      clearInterval(tick);
      if (drop) clearInterval(drop);
      rows.push({
        mode,
        phase,
        reads: name,
        "main late p50/p95/max": pct(late),
        "read ms p50/p95/max": pct(took),
        n: took.length,
        failed,
        "main CPU ms per read": +((used.user + used.system) / 1000 / took.length).toFixed(1),
        seconds: +((performance.now() - at) / 1000).toFixed(1),
      });
      startedAt = performance.now();
    }
  if (workers) console.log(mode, { ...workers.stats, startMs: undefined });
});
const rows: unknown[] = [];
let failed = 0;
let startedAt = performance.now();
await Effect.runPromise(
  main.pipe(
    Effect.provide(environment(file, baseDir, mode === "off" ? undefined : { transport: mode })),
    Effect.scoped,
  ) as Effect.Effect<void>,
);
for (const row of rows) console.log(JSON.stringify(row));
process.exit(0);
