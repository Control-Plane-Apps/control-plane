// Experiment only. Statements, round trips and time per read, off and on workers.
import { ThreadId } from "@cp/contracts";
import * as Effect from "effect/Effect";
import { ProjectionSnapshotQuery } from "../../src/orchestration/Services/ProjectionSnapshotQuery.ts";
import { Slot } from "../../src/persistence/ReadWorkers.ts";
import { environment } from "./env.ts";
const [file, base, longId] = process.argv.slice(2) as [string, string, string];
let n = 0;
const request = Slot.prototype.request;
Slot.prototype.request = function (...args) {
  n++;
  return request.apply(this, args);
};
for (const mode of [undefined, "process", "thread"] as const)
  await Effect.runPromise(
    Effect.gen(function* () {
      const q = yield* ProjectionSnapshotQuery;
      yield* Effect.sleep(1500);
      const long = ThreadId.make(longId);
      for (const [name, e] of Object.entries({
        shell: q.getShellSnapshot(),
        commands: q.getCommandReadModel(),
        "10 turns": q.getThreadDetailSnapshot(long, { turnLimit: 10 }),
        whole: q.getThreadDetailSnapshot(long),
      })) {
        yield* e;
        yield* e;
        n = 0;
        const at = performance.now(),
          c = process.threadCpuUsage();
        for (let i = 0; i < 10; i++) yield* e;
        const u = process.threadCpuUsage(c);
        console.log(
          mode ?? "off",
          name,
          "statements",
          n / 10,
          "ms",
          ((performance.now() - at) / 10).toFixed(1),
          "main CPU",
          ((u.user + u.system) / 10000).toFixed(1),
        );
      }
    }).pipe(
      Effect.provide(environment(file, base, mode ? { transport: mode } : undefined)),
      Effect.scoped,
    ) as Effect.Effect<void>,
  );
process.exit(0);
