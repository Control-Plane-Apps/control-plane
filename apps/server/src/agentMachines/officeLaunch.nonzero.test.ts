import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { runOfficePreflight } from "./officeLaunch.ts";

it.live(
  "fails closed and stops a preflight descendant that closed its pipes after a nonzero exit",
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
if os.fork():
    os._exit(17)
signal.alarm(8)
with open(sys.argv[1], "w") as f:
    print(os.getpid(), file=f)
os.close(1)
os.close(2)
signal.pause()
`;
      const error = yield* runOfficePreflight(["-IB", "-c", script, receipt]).pipe(
        Effect.scoped,
        Effect.timeout("2 seconds"),
        Effect.flip,
      );
      expect(error).toMatchObject({
        _tag: "OfficeLaunchError",
        message: "Office preflight failed.",
      });
      const pid = (yield* fs.readFileString(receipt)).trim();
      expect(pid).toMatch(/^\d+$/);
      const state = yield* fs.readFileString(`/proc/${pid}/status`).pipe(
        Effect.catchIf(
          (cause) => cause.reason._tag === "NotFound",
          () => Effect.void,
        ),
      );
      if (state !== undefined) expect(state).toMatch(/^State:\s+Z/m);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  5000,
);
