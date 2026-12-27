// Experiment only. Where the non-SQLite time of a read goes, from a V8 CPU profile.
import * as NodeInspector from "node:inspector/promises";
import { ThreadId } from "@cp/contracts";
import * as Effect from "effect/Effect";
import { ProjectionSnapshotQuery } from "../../src/orchestration/Services/ProjectionSnapshotQuery.ts";
import { environment } from "./env.ts";
const [file, baseDir, longId] = process.argv.slice(2) as [string, string, string];
const main = Effect.gen(function* () {
  const query = yield* ProjectionSnapshotQuery;
  const session = new NodeInspector.Session();
  session.connect();
  yield* Effect.promise(() => session.post("Profiler.enable"));
  yield* Effect.promise(() => session.post("Profiler.setSamplingInterval", { interval: 200 }));
  for (const [name, effect] of [
    ["shell", query.getShellSnapshot()], ["command read model", query.getCommandReadModel()],
    ["long thread whole", query.getThreadDetailSnapshot(ThreadId.make(longId))],
  ] as Array<[string, Effect.Effect<unknown, unknown>]>) {
    for (let i = 0; i < 5; i++) yield* effect;
    yield* Effect.promise(() => session.post("Profiler.start"));
    for (let i = 0; i < 20; i++) yield* effect;
    const { profile } = yield* Effect.promise(() => session.post("Profiler.stop"));
    const nodes = new Map(profile.nodes.map((n) => [n.id, n]));
    const parent = new Map<number, number>();
    for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
    const buckets = new Map<string, number>();
    profile.samples!.forEach((id, i) => {
      const frames: string[] = [];
      for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) { const f = nodes.get(at)!.callFrame; frames.push(`${f.functionName}@${f.url.split("/").slice(-1)[0]}:${f.lineNumber + 1}`); }
      const has = (p: RegExp) => frames.some((f) => p.test(f));
      const bucket = has(/^\(idle|^\(program/) ? "idle/program" : has(/garbage/) ? "gc" : has(/^all@/) ? "sqlite" : has(/RemoteAgentStore/) || has(/readFileSync/) ? "registry file"
        : has(/SchemaParser|SchemaAST|SchemaGetter|Schema\.js|SchemaIssue/) ? "schema" : has(/ProjectionSnapshotQuery|pullRequests|statusOwnership|threadPullRequest/i) ? "assembly" : "effect runtime/other";
      buckets.set(bucket, (buckets.get(bucket) ?? 0) + profile.timeDeltas![i]! / 1000 / 20);
    });
    console.log(name, Object.fromEntries([...buckets].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, +v.toFixed(1)])));
  }
});
await Effect.runPromise(main.pipe(Effect.provide(environment(file, baseDir)), Effect.scoped) as Effect.Effect<void>);
