// @effect-diagnostics nodeBuiltinImport:off - stops this process inside the store's own file and SQLite calls.
/**
 * A separate server on the database that changes two agents, quits, and kills itself at one step.
 * Usage: node linkedAgentCopies.testHelper.ts <baseDir> <phase>/<moment>
 */
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import { layerConfig } from "../persistence/Layers/Sqlite.ts";
import { RemoteAgentStore, remoteAgentStoreLayer } from "./RemoteAgentStore.ts";

const [, , baseDir, step] = process.argv;
/** merge: the start itself. first: the first save. urgent: a save that needs its own copy. */
let phase: "merge" | "first" | "urgent" | "quit" = "merge";
const at = (moment: string) => {
  if (step === `${phase}/${moment}`) process.kill(process.pid, "SIGKILL");
};

const fs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
const { renameSync, writeFileSync } = fs;
const { open } = fs.promises;
const isCopy = (path: unknown) => /remote-agents\.json\..*\.copy\.tmp$/.test(String(path));
fs.writeFileSync = (path, data, options) => {
  if (isCopy(path) && step === `${phase}/half-written`)
    writeFileSync(path, (data as Buffer).subarray(0, 100), options);
  if (isCopy(path)) at("half-written");
  writeFileSync(path, data, options);
};
fs.promises.open = async (path, flags, mode) => {
  const file = await open(path, flags, mode);
  if (!isCopy(path)) return file;
  const writev = file.writev.bind(file);
  file.writev = async (buffers, position) => {
    if (step === `${phase}/half-written`) await writev([buffers[0]!]);
    at("half-written");
    return writev(buffers, position);
  };
  return file;
};
let renamed = false;
fs.renameSync = (from, to) => {
  if (isCopy(from)) at("before-rename");
  renameSync(from, to);
  if (!isCopy(from)) return;
  at("after-rename");
  renamed = true;
};
NodeModule.syncBuiltinESMExports();

const { run } = NodeSqlite.StatementSync.prototype;
NodeSqlite.StatementSync.prototype.run = function (this: NodeSqlite.StatementSync, ...params) {
  if (this.sourceSQL === "COMMIT" && (renamed || phase === "merge")) at("before-commit");
  const result = Reflect.apply(run, this, params) as ReturnType<typeof run>;
  if (this.sourceSQL === "COMMIT" && renamed) at("after-commit");
  return result;
} as typeof run;

await Effect.runPromise(
  Effect.gen(function* () {
    const store = yield* RemoteAgentStore;
    phase = "first";
    renamed = false;
    yield* store.update("a", (agent) => ({ ...agent, title: "First" }));
    phase = "urgent";
    renamed = false;
    yield* store.update("a", (agent) => ({
      ...agent,
      title: "Urgent",
      peerReceipts: [{ messageId: "p1", senderThreadId: "coordinator", text: "Do it" }],
    }));
    at("saved");
    phase = "quit";
    renamed = false;
  }).pipe(
    Effect.provide(
      remoteAgentStoreLayer({ switchOn: true }).pipe(
        Layer.provide(layerConfig),
        Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir!)),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);
