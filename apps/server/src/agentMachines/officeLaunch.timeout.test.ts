import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { runOfficePreflight } from "./officeLaunch.ts";

it.live(
  "fails closed and stops the preflight group when SIGTERM is ignored",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcessPlatform) !== "linux") return;
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const receipt = paths.join(directory, "pids");
      const script = `
import os, signal, sys
signal.signal(signal.SIGTERM, signal.SIG_IGN)
child = os.fork()
signal.alarm(8)
if child:
    with open(sys.argv[1], "w") as f:
        print(os.getpid(), child, file=f)
signal.pause()
`;
      const error = yield* runOfficePreflight(["-IB", "-c", script, receipt]).pipe(
        Effect.scoped,
        Effect.timeout("1 second"),
        Effect.flip,
      );
      expect(error._tag).toBe("TimeoutError");
      const pids = (yield* fs.readFileString(receipt)).trim().split(" ");
      expect(pids).toHaveLength(2);
      for (const pid of pids) {
        const status = `/proc/${pid}/status`;
        const state = yield* fs.readFileString(status).pipe(
          Effect.catchIf(
            (cause) => cause.reason._tag === "NotFound",
            () => Effect.void,
          ),
        );
        if (state !== undefined) expect(state).toMatch(/^State:\s+Z/m);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  5000,
);
