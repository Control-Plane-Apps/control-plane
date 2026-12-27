// Experiment only. Splits the main thread time of each heavy read into SQLite and the rest,
// and prices the ways a worker could hand the result back.
import * as NodeSqlite from "node:sqlite";
import * as NodeV8 from "node:v8";
import {
  OrchestrationShellSnapshot,
  OrchestrationReadModel,
  OrchestrationThreadDetailSnapshot,
  ProjectId,
  ThreadId,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { RemoteAgentStore } from "../../src/agentMachines/RemoteAgentStore.ts";
import { makeAgentPushQueries } from "../../src/orchestration/agentPushes.ts";
import { currentHandoffs } from "../../src/orchestration/handoffRecovery.ts";
import { ProjectionSnapshotQuery } from "../../src/orchestration/Services/ProjectionSnapshotQuery.ts";
import { environment } from "./env.ts";

const [file, baseDir] = process.argv.slice(2) as [string, string];
interface Call {
  sql: string;
  params: unknown[];
  rows: unknown[];
  ms: number;
}
let calls: Call[] | null = null;
const all = NodeSqlite.StatementSync.prototype.all;
NodeSqlite.StatementSync.prototype.all = function (
  this: NodeSqlite.StatementSync,
  ...params: never[]
) {
  const at = performance.now();
  const rows = all.apply(this, params);
  calls?.push({ sql: this.sourceSQL, params, rows, ms: performance.now() - at });
  return rows;
} as typeof all;

const median = (xs: number[]) => xs.toSorted((a, b) => a - b)[xs.length >> 1]!;
const time = (f: () => unknown) => {
  const xs: number[] = [];
  for (let i = 0; i < 9; i++) {
    const at = performance.now();
    f();
    xs.push(performance.now() - at);
  }
  return median(xs);
};
const plain = new NodeSqlite.DatabaseSync(file, { readOnly: true });
const steps = (c: Call) => {
  try {
    const s = plain.prepare(
      `SELECT * FROM (${c.sql.replace(/;\s*$/, "")}) LIMIT 1 OFFSET 1000000000`,
    );
    return time(() => all.apply(s, c.params as never[]));
  } catch {
    return Number.NaN;
  }
};
const table: Record<string, unknown>[] = [];

const main = Effect.gen(function* () {
  const query = yield* ProjectionSnapshotQuery;
  const sql = yield* SqlClient.SqlClient;
  const store = yield* RemoteAgentStore;
  const [long] = yield* sql<{
    id: string;
    project: string;
  }>`SELECT m.stream_id id, t.project_id project FROM orchestration_events m JOIN projection_threads t ON t.thread_id=m.stream_id WHERE m.sequence>(SELECT max(sequence)-5000 FROM orchestration_events) GROUP BY 1 ORDER BY count(*) DESC LIMIT 1`;
  const [other] = yield* sql<{
    id: string;
  }>`SELECT thread_id id FROM projection_thread_activities WHERE thread_id IN (SELECT thread_id FROM projection_threads WHERE archived_at IS NULL AND deleted_at IS NULL) AND thread_id<>${long!.id} GROUP BY 1 ORDER BY count(*) DESC LIMIT 1`;
  const longId = ThreadId.make(long!.id);
  const pushes = makeAgentPushQueries(sql);
  const project = ProjectId.make(long!.project);
  const measure = Effect.fnUntraced(function* (
    name: string,
    effect: Effect.Effect<unknown, unknown>,
    schema?: Schema.Top,
  ) {
    const totals: number[] = [],
      sqls: number[] = [];
    let last: Call[] = [],
      value: unknown;
    for (let i = 0; i < 7; i++) {
      calls = [];
      const at = process.threadCpuUsage(),
        wall = performance.now();
      value = yield* effect;
      const cpu = process.threadCpuUsage(at);
      void wall;
      totals.push((cpu.user + cpu.system) / 1000);
      last = calls;
      calls = null;
      sqls.push(last.reduce((n, c) => n + c.ms, 0));
      yield* Effect.sleep(5);
    }
    if (Option.isOption(value) && Option.isSome(value)) value = value.value;
    const rows = last.map((c) => c.rows);
    const bytes = NodeV8.serialize(rows),
      text = JSON.stringify(rows);
    const arrays = rows.map((set) => ({
      keys: Object.keys((set[0] as object) ?? {}),
      rows: set.map((r) => Object.values(r as object)),
    }));
    const arrayBytes = NodeV8.serialize(arrays),
      valueBytes = NodeV8.serialize(value),
      valueText = JSON.stringify(value) ?? "";
    const encode = schema ? Schema.encodeUnknownSync(schema as never) : (v: unknown) => v;
    const total = median(totals),
      db = median(sqls);
    table.push({
      read: name,
      stmts: last.length,
      rows: rows.reduce((n, r) => n + r.length, 0),
      rowKB: Math.round(text.length / 1024),
      total: +total.toFixed(1),
      sqlite: +db.toFixed(1),
      "step~": +last
        .map(steps)
        .reduce((a, b) => a + b, 0)
        .toFixed(1),
      rest: +(total - db).toFixed(1),
      "rows clone in": +time(() => NodeV8.deserialize(bytes)).toFixed(1),
      "arrays in": +time(() => NodeV8.deserialize(arrayBytes)).toFixed(1),
      "rows JSON.parse": +time(() => JSON.parse(text)).toFixed(1),
      "value clone in": +time(() => NodeV8.deserialize(valueBytes)).toFixed(1),
      "socket encode": +time(() => JSON.stringify(encode(value))).toFixed(1),
      valueKB: Math.round(valueText.length / 1024),
    });
    const slow = last.toSorted((a, b) => b.ms - a.ms)[0];
    if (slow)
      console.log(name, "slowest", slow.ms.toFixed(1), slow.sql.replace(/\s+/g, " ").slice(0, 110));
  });
  yield* measure("shell snapshot", query.getShellSnapshot(), OrchestrationShellSnapshot);
  yield* measure(
    "shell, unsettled only",
    query.getShellSnapshot({ unsettledOnly: true }),
    OrchestrationShellSnapshot,
  );
  yield* measure("archived shell", query.getArchivedShellSnapshot(), OrchestrationShellSnapshot);
  yield* measure("command read model", query.getCommandReadModel(), OrchestrationReadModel);
  yield* measure(
    "long thread, 10 turns",
    query.getThreadDetailSnapshot(longId, { turnLimit: 10 }),
    OrchestrationThreadDetailSnapshot,
  );
  yield* measure(
    "long thread, whole",
    query.getThreadDetailSnapshot(longId),
    OrchestrationThreadDetailSnapshot,
  );
  yield* measure(
    "other thread, 10 turns",
    query.getThreadDetailSnapshot(ThreadId.make(other!.id), { turnLimit: 10 }),
    OrchestrationThreadDetailSnapshot,
  );
  yield* measure("search threads", query.searchThreads({ query: "ba", limit: 50 } as never));
  yield* measure(
    "event replay stats (5000)",
    query.getEventReplayStats({
      fromSequenceExclusive: 440_000,
      toSequenceInclusive: 445_000,
      threadId: longId,
    } as never),
  );
  yield* measure("quiet: Project shells", query.getProjectShells());
  yield* measure("one Project shell", query.getProjectShellById(project));
  yield* measure("quiet: current handoffs, one Project", currentHandoffs(sql, [], project));
  yield* measure("quiet: deliveries, one Project", pushes.listDeliveries(project));
  yield* measure("quiet: Projects with held deliveries", pushes.listProjectsWithHeldDeliveries());
  yield* measure("quiet: has held delivery", pushes.hasHeldDelivery(longId));
  yield* measure("linked: registry list", store.list);
  yield* measure(
    "linked: registry update",
    store.update("linked-3", (r) => ({ ...r, lastActivityAt: new Date().toISOString() })),
  );
});
await Effect.runPromise(
  main.pipe(Effect.provide(environment(file, baseDir)), Effect.scoped) as Effect.Effect<void>,
);
console.table(table);
