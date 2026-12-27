// Experiment only. What a worker would weigh if it ran the whole read, schemas included.
import * as NodeFS from "node:fs";
const priv = () => {
  const t = NodeFS.readFileSync("/proc/self/smaps_rollup", "utf8");
  return Math.round(
    [...t.matchAll(/^Private_(?:Clean|Dirty):\s+(\d+)/gm)].reduce((n, m) => n + Number(m[1]), 0) /
      1024,
  );
};
const base = priv(),
  c0 = process.cpuUsage();
const Effect = await import("effect/Effect");
const { environment } = await import("./env.ts");
const { ProjectionSnapshotQuery } =
  await import("../../src/orchestration/Services/ProjectionSnapshotQuery.ts");
const c1 = process.cpuUsage(c0);
await Effect.runPromise(
  Effect.gen(function* () {
    const q = yield* ProjectionSnapshotQuery;
    for (let i = 0; i < 10; i++) yield* q.getShellSnapshot();
  }).pipe(Effect.provide(environment(process.argv[2]!, process.argv[3]!)), Effect.scoped) as never,
);
globalThis.gc!();
console.log({
  bareMB: base,
  withServerCodeAfterReadsMB: priv(),
  importCpuMs: Math.round((c1.user + c1.system) / 1000),
});
process.exit(0);
