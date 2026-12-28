// @effect-diagnostics nodeBuiltinImport:off - acknowledgements must reach the parent before a kill.
/**
 * A separate process that keeps saving to a linked-agent registry until it is killed.
 * It counts up in `own-<name>` and `shared`, and prints a count only after its save returned.
 * Usage: node remoteAgentStoreWriter.testHelper.ts <baseDir> <name> <file|database>
 */
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import { layerConfig } from "../persistence/Layers/Sqlite.ts";
import { RemoteAgentStore, remoteAgentStoreLayer } from "./RemoteAgentStore.ts";

const [, , baseDir, name, kind] = process.argv;

const program = Effect.gen(function* () {
  const store = yield* RemoteAgentStore;
  while (true) {
    for (const id of [`own-${name}`, "shared"]) {
      const saved = yield* store.update(id, (record) => ({
        ...record,
        title: String(Number(record.title) + 1),
      }));
      NodeFS.writeSync(1, `${id} ${Option.getOrThrow(saved).title}\n`);
    }
  }
});

await Effect.runPromise(
  program.pipe(
    Effect.provide(
      remoteAgentStoreLayer({ switchOn: kind === "database" }).pipe(
        Layer.provide(layerConfig),
        Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir!)),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);
