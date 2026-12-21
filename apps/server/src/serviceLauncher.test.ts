import * as NodeAssert from "node:assert/strict";
import * as NodeURL from "node:url";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  verifyServiceDatabasePath,
  backupDatabaseOnce,
  Launcher,
  readServiceState,
  writeServiceState,
} from "./serviceLauncher.ts";
import {
  compareExactServiceVersions,
  decodeServiceState,
  isExactServiceVersion,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STOP_MARKER_FILE,
} from "./cloud/serviceProtocol.ts";

function prepareDatabase(file: string) {
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    db.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status,error)",
    );
  } finally {
    db.close();
  }
}

it.effect("accepts sealed paths through an alias but rejects a distinct archived database", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    for (const name of [".t3", ".cplane"]) {
      yield* fs.makeDirectory(path.join(root, name, "userdata"), { recursive: true });
      yield* fs.writeFileString(path.join(root, name, "userdata/state.sqlite"), name);
    }
    const cp = path.join(root, ".cp");
    yield* fs.symlink(path.join(root, ".cplane"), cp);
    verifyServiceDatabasePath(cp, path.join(root, ".cplane/userdata/state.sqlite"));
    assert.throws(
      () => verifyServiceDatabasePath(cp, path.join(root, ".t3/userdata/state.sqlite")),
      /does not belong/,
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("accepts only exact semantic versions", () => {
  for (const version of ["0.0.0", "1.2.3", "1.2.3-alpha.1", "1.2.3-0", "1.2.3+001"]) {
    assert.isTrue(isExactServiceVersion(version), version);
  }
  for (const version of ["latest", "01.2.3", "1.2.3-01", "1.2.3-alpha..1", "1.2.3+."]) {
    assert.isFalse(isExactServiceVersion(version), version);
  }
});

it("orders exact semantic versions without treating build metadata as precedence", () => {
  assert.equal(compareExactServiceVersions("1.2.3", "1.2.3"), 0);
  assert.equal(compareExactServiceVersions("1.2.4", "1.2.3"), 1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha.1", "2.0.0-alpha.2"), -1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha.2", "2.0.0-alpha.beta"), -1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha-beta", "2.0.0-alpha-alpha"), 1);
  assert.equal(compareExactServiceVersions("2.0.0", "2.0.0-rc.1"), 1);
  assert.equal(compareExactServiceVersions("2.0.0+one", "2.0.0+two"), 0);
});

it("rejects contradictory service state", () => {
  assert.isUndefined(
    decodeServiceState({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "0.0.31",
      update: {
        id: "update-1",
        fromVersion: "0.0.30",
        targetVersion: "0.0.32",
        dbPath: "/tmp/state.sqlite",
        status: "pending",
      },
    }),
  );

  assert.isUndefined(
    decodeServiceState({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "1.0.0",
      update: {
        id: "update-3",
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        status: "pending",
      },
    }),
  );

  assert.isUndefined(
    decodeServiceState({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "1.0.0",
      update: {
        id: "update-2",
        fromVersion: "1.0.0",
        targetVersion: "0.9.0",
        dbPath: "/tmp/state.sqlite",
        status: "pending",
      },
    }),
  );
});

// A pinned runtime is an executable at <versionDir>/t3. The tests stand one up
// as a Node shebang script so the launcher spawns it the way it spawns the
// real single-executable, IPC channel included.
const writeFakeRuntime = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  versionDir: string,
  childSource: string,
  supported = true,
) =>
  Effect.gen(function* () {
    const entryPath = path.join(versionDir, "t3");
    yield* fs.makeDirectory(versionDir, { recursive: true });
    // @effect-diagnostics-next-line preferSchemaOverJson:off - embeds a path in fake child source.
    const preflight = JSON.stringify(
      NodeURL.fileURLToPath(new URL("./cloud/servicePreflight.ts", import.meta.url)),
    );
    yield* fs.writeFileString(
      entryPath,
      `#!${process.execPath}
if (process.argv[2] === "__service-preflight") {
  const version = "${path.basename(versionDir)}";
  const flag = name => process.argv[process.argv.indexOf(name) + 1];
  const result = ${supported} ? require(${preflight}).runServicePreflight({
    version,
    databasePath: flag("--database-path"),
    launcherProtocol: Number(flag("--launcher-protocol")),
    launcherCapability: flag("--launcher-capability"),
  }) : { status: "ready", version, launcherProtocol: 4 };
  console.log(JSON.stringify(result));
  process.exit(0);
}
${childSource}`,
    );

    yield* fs.chmod(entryPath, 0o755);
    yield* fs.writeFileString(
      path.join(versionDir, ".install-complete"),
      `${path.basename(versionDir)}\n`,
    );
    return entryPath;
  });

it.layer(NodeServices.layer)("service state persistence", (it) => {
  it.effect("durably replaces and strictly reads one state document", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cp-service-launcher-test-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const state = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "0.0.31",
      } as const;

      yield* Effect.promise(() => writeServiceState(statePath, state));
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), state);
    }),
  );

  it.effect("a fresh launcher clears a restart deferred by t3 update", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cp-service-launcher-restart-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const restartPending = path.join(root, "runtime", SERVICE_RESTART_PENDING_FILE);
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        "setInterval(() => {}, 1_000);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const run = () =>
        Effect.gen(function* () {
          const launcher = new Launcher(
            root,
            yield* Effect.promise(() => readServiceState(statePath)),
          );
          const running = launcher.run();
          yield* Effect.promise(() => launcher.stop("SIGTERM"));
          yield* Effect.promise(() => running);
        });

      // A launcher that is still the old version leaves a marker that waits
      // for a newer one.
      yield* fs.writeFileString(restartPending, "1.0.1\n");
      yield* run();
      assert.isTrue(yield* fs.exists(restartPending));

      // Whoever restarted the service, the launcher now runs what the unit
      // names, so the deferred-restart marker is gone.
      yield* fs.writeFileString(restartPending, "1.0.0\n");
      yield* run();
      assert.isFalse(yield* fs.exists(restartPending));
    }),
  );

  it.effect("serializes shutdown with launcher recovery", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cp-service-launcher-stop-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        "setInterval(() => {}, 1_000);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );

      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      const running = launcher.run();
      const stopping = launcher.stop("SIGTERM");
      // An explicit stop leaves the marker that tells a child shutting down
      // mid-update that no replacement server is coming. It is present as
      // soon as stop() returns its promise, before queued transitions run.
      assert.isTrue(yield* fs.exists(path.join(root, "runtime", SERVICE_STOP_MARKER_FILE)));
      yield* Effect.promise(() => stopping);
      yield* Effect.promise(() => running);
    }),
  );

  it.effect("recovery never boots either unverified reader of retained admission state", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(root, "userdata"));
      const dbPath = path.join(root, "userdata", "state.sqlite");
      prepareDatabase(dbPath);
      const db = new NodeSqlite.DatabaseSync(dbPath);
      try {
        db.exec(`CREATE TABLE agent_phase_admission(request_id,scope_json,attempt,sequence,observation_id,inspection_json);
          INSERT INTO agent_phase_admission VALUES ('request','[]',1,1,'observation',NULL)`);
      } finally {
        db.close();
      }
      const update = {
        id: "restart",
        status: "pending",
        fromVersion: "1.0.0",
        targetVersion: "9.9.9",
        dbPath,
      } as const;
      const boot = path.join(root, "booted");
      for (const version of [update.fromVersion, update.targetVersion]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          // @effect-diagnostics-next-line preferSchemaOverJson:off - embeds a path in fake child source.
          `require("node:fs").writeFileSync(${JSON.stringify(boot)}, "booted");`,
          false,
        );
      }
      yield* Effect.promise(() => backupDatabaseOnce(root, update));
      const state = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: update.fromVersion,
        update,
      };
      const directory = path.join(root, "runtime", "db-backup", update.id);
      for (const attempt of ["trial", "interrupted restore"]) {
        yield* Effect.promise(() =>
          NodeAssert.rejects(new Launcher(root, state).run(), /unverified.*reader/),
        );
        assert.isFalse(yield* fs.exists(boot), attempt);
        assert.isTrue(yield* fs.exists(path.join(directory, ".restore-pending")));
        assert.isTrue(yield* fs.exists(directory + ".seal"));
      }
    }),
  );

  it.effect("clean startup refuses an unpatched same-version reader before serving", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const dir = path.join(root, "runtime", "versions", "1.0.0");
      const source = `require("node:fs").writeFileSync(require("node:path").join(__dirname, "served"), "yes");`;
      const run = () =>
        new Launcher(root, { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.0.0" }).run();
      yield* writeFakeRuntime(fs, path, dir, source, false);
      yield* Effect.promise(() => NodeAssert.rejects(run(), /unverified reader/));
      assert.isFalse(yield* fs.exists(path.join(dir, "served")));
      yield* writeFakeRuntime(fs, path, dir, source);
      yield* Effect.promise(() => NodeAssert.rejects(run(), /Active child exited unexpectedly/));
      assert.isTrue(yield* fs.exists(path.join(dir, "served")));
    }),
  );

  it.effect(
    "rejects handoff drift and commits a retry from the same active child",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const runtime = path.join(root, "runtime");
        yield* fs.makeDirectory(path.join(root, "userdata"));
        prepareDatabase(path.join(root, "userdata", "state.sqlite"));
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(runtime, "versions", "1.0.0"),
          `
const fs = require("node:fs");
const path = require("node:path");
const runtime = path.resolve(__dirname, "../..");
const target = path.join(runtime, "versions", "2.0.0", "t3");
const original = fs.readFileSync(target);
const request = () => process.send({type: "request-update", targetVersion: "2.0.0", dbPath: path.resolve(runtime, "../userdata/state.sqlite")});
const watcher = fs.watch(runtime, (_, name) => {
  if (name !== "service-state.json") return;
  watcher.close();
  fs.appendFileSync(target, "// changed");
});
process.on("message", message => {
  if (message.type !== "update-rejected") return;
  const state = JSON.parse(fs.readFileSync(path.join(runtime, "service-state.json"), "utf8"));
  if (state.update.status !== "failed" || state.update.reason !== "runtime-changed") process.exit(2);
  fs.writeFileSync(path.join(runtime,"rejection"), message.reason);
  fs.writeFileSync(target, original);
  request();
});
request();
`,
        );
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(runtime, "versions", "2.0.0"),
          `
if (process.env.CP_SERVICE_LAUNCHER_CONTEXT !== process.env.T3_SERVICE_LAUNCHER_CONTEXT) process.exit(3);
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
process.on("message", message => { if (message.type === "committed") process.exit(0); });
process.send({type:"prepared",updateId:context.update.id});
`,
        );
        const launcher = new Launcher(root, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        });
        yield* Effect.promise(() =>
          NodeAssert.rejects(launcher.run(), /Active child exited unexpectedly/),
        );
        assert.match(
          yield* fs.readFileString(path.join(runtime, "rejection")),
          /changed during handoff/,
        );
        const state = yield* Effect.promise(() =>
          readServiceState(path.join(runtime, "service-state.json")),
        );
        assert.equal(state.update?.status, "committed");
        assert.equal(state.activeVersion, "2.0.0");
      }),
    15_000,
  );

  for (const failure of [
    "replaced return bundle",
    "unsupported target reader",
    "foreign database",
  ]) {
    it.effect(`refuses handoff for ${failure} while the original child is still serving`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* fs.makeDirectory(path.join(root, "userdata"));
        const dbPath = path.join(
          root,
          failure === "foreign database" ? "other" : "userdata",
          "state.sqlite",
        );
        if (failure === "foreign database") yield* fs.makeDirectory(path.dirname(dbPath));
        prepareDatabase(dbPath);
        const db = new NodeSqlite.DatabaseSync(dbPath);
        try {
          db.exec(`CREATE TABLE projection_thread_activities(thread_id,kind,payload_json);
            INSERT INTO projection_thread_activities VALUES ('worker','provider.turn.start.failed','{"resultDelivery":"uncertain"}')`);
        } finally {
          db.close();
        }
        // @effect-diagnostics-next-line preferSchemaOverJson:off - embeds a path in fake child source.
        const encoded = JSON.stringify(dbPath);
        for (const version of ["1.0.0", "2.0.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update) process.exit(1);
if (${failure === "replaced return bundle"}) require("node:fs").appendFileSync(__filename, "// replaced");
process.on("message", message => {
  require("node:fs").writeFileSync(${encoded} + ".reply", message.type);
  process.exit(0);
});
process.send({ type: "request-update", targetVersion: "2.0.0", dbPath: ${encoded} });
`,
            version === "1.0.0" || failure !== "unsupported target reader",
          );
        }
        const launcher = new Launcher(root, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        });
        yield* Effect.promise(() =>
          NodeAssert.rejects(launcher.run(), /Active child exited unexpectedly/),
        );
        assert.equal(yield* fs.readFileString(dbPath + ".reply"), "update-rejected");
        assert.isFalse(yield* fs.exists(path.join(root, "runtime", "service-state.json")));
      }),
    );
  }

  it.effect(
    "a retained launcher restores B with its delivery, registry and admission receipts after C fails",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* fs.makeDirectory(path.join(root, "userdata"));
        const dbPath = path.join(root, "userdata", "state.sqlite");
        prepareDatabase(dbPath);
        // @effect-diagnostics-next-line preferSchemaOverJson:off - embeds a path in fake child source.
        const encoded = JSON.stringify(dbPath);
        for (const version of ["1.0.0", "2.0.0", "3.0.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            `
const { DatabaseSync } = require("node:sqlite");
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
const dbPath = ${encoded};
const path = require("node:path");
const registryFile = path.join(path.dirname(dbPath), "remote-agents.json");
const request = targetVersion => process.send({ type: "request-update", targetVersion, dbPath });
process.on("message", message => {
  if (message.type === "update-rejected") process.exit(2);
  if (message.type !== "committed") return;
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE agent_phase_admission(request_id,scope_json,attempt,sequence,observation_id,inspection_json); INSERT INTO agent_phase_admission VALUES ('request','[]',1,1,'observation',NULL)");
  db.exec("CREATE TABLE projection_thread_activities(thread_id,kind,payload_json); INSERT INTO projection_thread_activities VALUES ('worker','provider.turn.start.failed',json_object('resultDelivery','uncertain'))");
  db.close();
  require("node:fs").writeFileSync(registryFile, JSON.stringify({
    version: 1, agents: [{
      threadId: "manager", machineId: "office", machineLabel: "Office", peerProjectId: "peer",
      homeProjectId: "p", title: "Manager", creatorThreadId: "coord", runtimeMode: "auto",
      createdAt: "2026-12-16T00:00:00.000Z", state: "open", endedAt: null, inFlight: null,
      queuedSends: [], lastPhase: "idle", lastActivityAt: null, manager: true, resultReceipts: ["result"]
    }]
  }));
  request("3.0.0");
});
if (context.childVersion === "1.0.0") request("2.0.0");
else if (context.childVersion === "3.0.0") {
  require("node:fs").writeFileSync(dbPath + ".trial", context.childVersion);
  process.exit(1);
} else if (context.update.status === "pending") {
  process.send({ type: "prepared", updateId: context.update.id });
} else {
  const db = new DatabaseSync(dbPath);
  const row = db.prepare("SELECT observation_id, json_extract(payload_json,'$.resultDelivery') AS delivery FROM agent_phase_admission CROSS JOIN projection_thread_activities").get();
  const registry = JSON.parse(require("node:fs").readFileSync(registryFile, "utf8"));
  db.close();
  require("node:fs").writeFileSync(dbPath + ".returned", [row.observation_id, row.delivery, registry.agents[0].resultReceipts[0]].join(","));
  process.exit(0);
}
`,
          );
        }
        const launcher = new Launcher(root, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        });
        yield* Effect.promise(() =>
          NodeAssert.rejects(launcher.run(), /Active child exited unexpectedly/),
        );
        assert.equal(yield* fs.readFileString(dbPath + ".trial"), "3.0.0");
        assert.equal(
          yield* fs.readFileString(dbPath + ".returned"),
          "observation,uncertain,result",
        );
        const state = yield* Effect.promise(() =>
          readServiceState(path.join(root, "runtime", "service-state.json")),
        );
        assert.equal(state.activeVersion, "2.0.0");
        assert.equal(state.update?.status, "rolled-back");
      }),
    15_000,
  );

  it.effect("delivers acceptance before shutdown and commits after preparation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cp-service-launcher-flow-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      prepareDatabase(databasePath);
      // @effect-diagnostics-next-line preferSchemaOverJson:off - embeds a path in fake child source.
      const encodedDatabasePath = JSON.stringify(databasePath);
      const childSource = `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  process.send({ type: "prepared", updateId: context.update.id });
  process.on("message", (message) => {
    if (message.type === "committed") process.exit(0);
  });
} else if (context.update === undefined) {
  process.on("message", (message) => {
    if (message.type !== "update-accepted") process.exit(1);
    setImmediate(() => {
      require("node:fs").writeFileSync(${encodedDatabasePath} + ".complete", message.updateId);
    });
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${encodedDatabasePath} });
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );

      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      yield* Effect.promise(() =>
        launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        ),
      );

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.1.0");
      assert.equal(state.update?.status, "committed");
      assert.equal(yield* fs.readFileString(databasePath + ".complete"), state.update?.id);
    }),
  );

  it.effect("rolls back a trial that reports the wrong update ID", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cp-service-launcher-rollback-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      prepareDatabase(databasePath);
      // @effect-diagnostics-next-line preferSchemaOverJson:off - embeds a path in fake child source.
      const encodedDatabasePath = JSON.stringify(databasePath);
      const childSource = `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  process.send({ type: "prepared", updateId: "wrong-update" });
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${encodedDatabasePath} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );

      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      yield* Effect.promise(() =>
        launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        ),
      );

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.0.0");
      assert.equal(state.update?.status, "rolled-back");
      assert.equal(
        state.update?.status === "rolled-back" ? state.update.reason : undefined,
        "invalid-prepared",
      );
    }),
  );

  it.effect("restores the database when a migrating trial exits", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cp-service-launcher-db-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      prepareDatabase(databasePath);
      // @effect-diagnostics-next-line preferSchemaOverJson:off - embeds a path in fake child source.
      const encodedDatabasePath = JSON.stringify(databasePath);
      const childSource = `
const { DatabaseSync } = require("node:sqlite");
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  const db = new DatabaseSync(context.update.dbPath);
  db.exec("CREATE TABLE trial_only(id)");
  db.close();
  process.exit(1);
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${encodedDatabasePath} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );

      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      yield* Effect.promise(() =>
        launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        ),
      );

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.0.0");
      assert.equal(state.update?.status, "rolled-back");
      assert.isFalse(yield* fs.exists(`${databasePath}-wal`));
      assert.isFalse(yield* fs.exists(`${databasePath}-shm`));
      const db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
      try {
        assert.isUndefined(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='trial_only'").get());
        assert.isDefined(
          db
            .prepare("SELECT 1 FROM sqlite_schema WHERE name='orchestration_command_receipts'")
            .get(),
        );
      } finally {
        db.close();
      }
      const updateId = state.update?.id;
      assert.isDefined(updateId);
      assert.isFalse(yield* fs.exists(path.join(root, "runtime", "db-backup", updateId)));
    }),
  );
});
