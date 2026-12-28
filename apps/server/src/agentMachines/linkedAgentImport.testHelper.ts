// @effect-diagnostics nodeBuiltinImport:off - stops this process inside the import's own file and SQLite calls.
/**
 * A separate server start that imports `remote-agents.json` and kills itself at one step.
 * Usage: node linkedAgentImport.testHelper.ts <baseDir> <step>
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
const die = () => process.kill(process.pid, "SIGKILL");

const fs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
const { renameSync, writeFileSync } = fs;
fs.writeFileSync = (path, data, options) => {
  if (!String(path).endsWith(".copy.tmp")) return writeFileSync(path, data, options);
  if (step === "copy-writing") {
    writeFileSync(path, (data as Buffer).subarray(0, 1_000), options);
    die();
  }
  writeFileSync(path, data, options);
  if (step === "copy-written") die();
};
fs.renameSync = (from, to) => {
  renameSync(from, to);
  if (step === "copy-renamed" && String(to).endsWith("before-database.json")) die();
};
NodeModule.syncBuiltinESMExports();

// The commit that matters is the one after agents were inserted.
let inserted = 0;
const { run } = NodeSqlite.StatementSync.prototype;
NodeSqlite.StatementSync.prototype.run = function (this: NodeSqlite.StatementSync, ...params) {
  if (step === "before-commit" && inserted > 0 && this.sourceSQL === "COMMIT") die();
  const result = Reflect.apply(run, this, params) as ReturnType<typeof run>;
  if (/INSERT INTO linked_agents /.test(this.sourceSQL)) inserted++;
  if (step === "inserting" && inserted === 60) die();
  if (step === "after-commit" && inserted > 0 && this.sourceSQL === "COMMIT") die();
  return result;
} as typeof run;

await Effect.runPromise(
  RemoteAgentStore.pipe(
    Effect.provide(
      remoteAgentStoreLayer({ switchOn: true }).pipe(
        Layer.provide(layerConfig),
        Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir!)),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);
if (step === "started") die();
