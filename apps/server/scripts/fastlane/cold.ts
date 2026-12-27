// Experiment only. The same reads with nothing of the database in memory.
import * as NodeSqlite from "node:sqlite";
import { ProjectId, ThreadId } from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { dropFileCache } from "../../integration/LargeDatabaseColdFile.integration.ts";
import { makeAgentPushQueries } from "../../src/orchestration/agentPushes.ts";
import { ProjectionSnapshotQuery } from "../../src/orchestration/Services/ProjectionSnapshotQuery.ts";
import { environment } from "./env.ts";
const [file, baseDir, longId] = process.argv.slice(2) as [string, string, string];
let sqlite = 0;
const all = NodeSqlite.StatementSync.prototype.all;
NodeSqlite.StatementSync.prototype.all = function (
  this: NodeSqlite.StatementSync,
  ...params: never[]
) {
  const at = performance.now();
  try {
    return all.apply(this, params);
  } finally {
    sqlite += performance.now() - at;
  }
} as typeof all;
const rows: unknown[] = [];
const main = Effect.gen(function* () {
  const query = yield* ProjectionSnapshotQuery;
  const sql = yield* SqlClient.SqlClient;
  const pushes = makeAgentPushQueries(sql);
  const long = ThreadId.make(longId);
  const [project] = yield* sql<{
    id: string;
  }>`SELECT project_id id FROM projection_threads WHERE thread_id=${long}`;
  for (const [name, effect] of [
    ["full Project reads: all shells", query.getProjectShells()],
    ["full Project reads: one shell", query.getProjectShellById(ProjectId.make(project!.id))],
    ["shell snapshot", query.getShellSnapshot()],
    ["command read model", query.getCommandReadModel()],
    ["long thread, 10 turns", query.getThreadDetailSnapshot(long, { turnLimit: 10 })],
    ["long thread, whole", query.getThreadDetailSnapshot(long)],
    ["search threads", query.searchThreads({ query: "ba", limit: 50 } as never)],
    ["deliveries, one Project", pushes.listDeliveries(ProjectId.make(project!.id))],
    ["Projects with held deliveries", pushes.listProjectsWithHeldDeliveries()],
    ["has held delivery", pushes.hasHeldDelivery(long)],
  ] as Array<[string, Effect.Effect<unknown, unknown>]>) {
    yield* effect; // warm code
    const runs: [number, number][] = [];
    for (let i = 0; i < 3; i++) {
      yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
      yield* sql`PRAGMA shrink_memory`;
      dropFileCache(file, process.platform);
      sqlite = 0;
      const at = performance.now();
      yield* effect;
      runs.push([performance.now() - at, sqlite]);
    }
    const [total, db] = runs.toSorted((a, b) => a[0] - b[0])[1]!;
    rows.push({
      read: name,
      "cold total ms": Math.round(total),
      "cold sqlite ms": Math.round(db),
      "sqlite share": `${Math.round((db / total) * 100)}%`,
    });
  }
});
await Effect.runPromise(
  main.pipe(Effect.provide(environment(file, baseDir)), Effect.scoped) as Effect.Effect<void>,
);
console.table(rows);
