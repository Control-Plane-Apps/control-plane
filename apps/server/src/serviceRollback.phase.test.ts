import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";
import { it } from "@effect/vitest";
import { afterEach, vi } from "vite-plus/test";
import * as reader from "./serviceReader.ts";

import { backupDatabaseOnce, restoreDatabaseBackup } from "./serviceLauncher.ts";
import { retainedEvidence, verifyRollback } from "./serviceRollback.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const table = `CREATE TABLE agent_phase_admission (
  request_id TEXT PRIMARY KEY, scope_json TEXT NOT NULL, attempt INTEGER NOT NULL,
  sequence INTEGER NOT NULL, observation_id TEXT NOT NULL, inspection_json TEXT
) STRICT`;

const inspection = `INSERT INTO agent_phase_admission VALUES
  ('r', '["r","office","p","peer","m","a","phase","d","w"]', 1, 1, 'obs1',
   '{"observationId":"obs1","sequence":1,"claims":[]}')`;
const inspected = `${table}; ${inspection}`;
const invalidate = "UPDATE agent_phase_admission SET inspection_json = NULL";
const tombstone = `${inspected}; ${invalidate}`;
const supersede = `UPDATE agent_phase_admission SET sequence = 2, observation_id = 'obs2',
  inspection_json = '{"observationId":"obs2","sequence":2,"claims":[]}'`;

function execute(path: string, sql: string) {
  const db = new NodeSqlite.DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

const fixture = Effect.fnUntraced(function* (initial: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "phase-rollback-" });
  const dbPath = path.join(base, "state.sqlite");
  const update = {
    id: "test",
    status: "pending",
    fromVersion: "0.0.121",
    targetVersion: "0.0.122",
    dbPath,
  } as const;
  const directory = path.join(base, "runtime", "db-backup", update.id);
  execute(
    dbPath,
    `CREATE TABLE orchestration_command_receipts(
      command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status,error);
      ${initial}`,
  );
  yield* Effect.promise(() => backupDatabaseOnce(base, update));
  return {
    update,
    directory,
    mutate: (sql: string) => execute(dbPath, sql),
    restore: () => restoreDatabaseBackup(base, update),
    retryBackup: () => backupDatabaseOnce(base, update),
    current: () => fs.readFile(dbPath),
    snapshot: () => fs.readFile(path.join(directory, "database")),
  };
});

for (const [name, initial] of [
  ["legacy database", ""],
  ["empty table", table],
  ["inspection", inspected],
  ["tombstone", tombstone],
] as const) {
  it.live(`allows compatible phase recovery with ${name}`, () =>
    Effect.gen(function* () {
      const f = yield* fixture(initial);
      if (initial === inspected || initial === tombstone) {
        vi.spyOn(reader, "trustedServiceReader").mockResolvedValue(true);
      }
      const original = yield* f.snapshot();
      const witness = yield* Effect.promise(() => retainedEvidence(f.update));
      f.mutate("CREATE TABLE trial_only(value)");
      NodeAssert.notDeepEqual(yield* f.current(), original);
      NodeAssert.equal(yield* Effect.promise(() => retainedEvidence(f.update)), witness);
      yield* Effect.promise(() => f.retryBackup());
      yield* Effect.promise(() => f.restore());
      NodeAssert.deepEqual(yield* f.current(), original);
      yield* Effect.promise(() => f.restore());
      NodeAssert.deepEqual(yield* f.current(), original);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}

for (const [name, initial, change] of [
  ["empty table created", "", table],
  ["empty table dropped", table, "DROP TABLE agent_phase_admission"],
  ["first inspection", "", inspected],
  ["first tombstone", "", tombstone],
  ["insert into empty table", table, inspection],
  ["inspection superseded", inspected, supersede],
  ["inspection invalidated", inspected, invalidate],
  ["tombstone superseded", tombstone, supersede],
  ["tombstone deleted", tombstone, "DELETE FROM agent_phase_admission"],
  ["table lost", inspected, "DROP TABLE agent_phase_admission"],
  ["request", inspected, "UPDATE agent_phase_admission SET request_id = 'other'"],
  ["scope", inspected, "UPDATE agent_phase_admission SET scope_json = '[]'"],
  ["attempt", inspected, "UPDATE agent_phase_admission SET attempt = 2"],
  ["sequence", inspected, "UPDATE agent_phase_admission SET sequence = 2"],
  ["observation", inspected, "UPDATE agent_phase_admission SET observation_id = 'obs2'"],
  ["inspection payload", inspected, "UPDATE agent_phase_admission SET inspection_json = '{}'"],
] as const) {
  it.live(`preserves both databases on phase drift: ${name}`, () =>
    Effect.gen(function* () {
      const f = yield* fixture(initial);
      const original = yield* f.snapshot();
      const witness = yield* Effect.promise(() => retainedEvidence(f.update));
      f.mutate(change);
      const trial = yield* f.current();
      NodeAssert.notEqual(yield* Effect.promise(() => retainedEvidence(f.update)), witness);
      yield* Effect.promise(() =>
        NodeAssert.rejects(verifyRollback(f.directory, f.update), /dispatch evidence changed/),
      );
      yield* Effect.promise(() => NodeAssert.rejects(f.retryBackup(), /dispatch evidence changed/));
      yield* Effect.promise(() => NodeAssert.rejects(f.restore(), /dispatch evidence changed/));
      NodeAssert.deepEqual(yield* f.current(), trial);
      NodeAssert.deepEqual(yield* f.snapshot(), original);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}

it.live(
  "rejects a restore retry when both copies agree but the retained phase witness differs",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture(inspected);
      f.mutate(invalidate);
      yield* Effect.promise(() => NodeAssert.rejects(f.restore(), /dispatch evidence changed/));
      f.mutate(`DELETE FROM agent_phase_admission; ${inspection}; CREATE TABLE trial_only(value)`);
      vi.spyOn(reader, "trustedServiceReader").mockResolvedValue(true);
      yield* Effect.promise(() => verifyRollback(f.directory, f.update));
      const trial = yield* f.current();
      yield* Effect.promise(() =>
        NodeAssert.rejects(f.restore(), /retained evidence changed or missing/),
      );
      NodeAssert.deepEqual(yield* f.current(), trial);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const acquireWriter = Effect.fnUntraced(function* (dbPath: string) {
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
    (connection) => Effect.sync(() => connection.close()),
  );
  db.exec("BEGIN EXCLUSIVE");
  return db;
});

it.live("releases the SQLite writer lock when a yielded effect fails", () =>
  Effect.gen(function* () {
    const f = yield* fixture(inspected);
    const closed = yield* Effect.gen(function* () {
      const db = yield* acquireWriter(f.update.dbPath);
      return yield* Effect.fail(db);
    }).pipe(Effect.scoped, Effect.flip);
    NodeAssert.equal(closed.isOpen, false);
    f.mutate("BEGIN EXCLUSIVE; ROLLBACK");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("rechecks phase evidence under the SQLite writer lock before replacement", () =>
  Effect.gen(function* () {
    const f = yield* fixture(inspected);
    const witness = yield* Effect.promise(() => retainedEvidence(f.update));
    vi.spyOn(reader, "trustedServiceReader").mockResolvedValue(true);
    yield* Effect.promise(() => verifyRollback(f.directory, f.update, undefined, witness));
    const db = yield* acquireWriter(f.update.dbPath);
    db.exec(invalidate);
    yield* Effect.promise(() =>
      NodeAssert.rejects(
        verifyRollback(f.directory, f.update, undefined, witness, db),
        /retained evidence changed or missing/,
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

for (const [name, initial] of [
  ["inspection", inspected],
  ["tombstone", tombstone],
] as const) {
  it.live(
    `requires compatible trial and previous readers independently for a retained ${name}`,
    () =>
      Effect.gen(function* () {
        const f = yield* fixture(initial);
        f.mutate("CREATE TABLE trial_only(value)");
        const trial = yield* f.current();
        const blocked = /phase admission reader/;
        yield* Effect.promise(() => NodeAssert.rejects(f.retryBackup(), blocked));
        const trust = vi
          .spyOn(reader, "trustedServiceReader")
          .mockImplementation(async (_, version) => version === f.update.targetVersion);
        yield* Effect.promise(() => f.retryBackup());
        yield* Effect.promise(() => NodeAssert.rejects(f.restore(), blocked));
        NodeAssert.deepEqual(yield* f.current(), trial);
        trust.mockImplementation(async (_, version) => version === f.update.fromVersion);
        yield* Effect.promise(() => f.restore());
        NodeAssert.deepEqual(yield* f.current(), yield* f.snapshot());
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}

it.live("compares every request in key order without losing SQLite integer precision", () =>
  Effect.gen(function* () {
    const second = `INSERT INTO agent_phase_admission VALUES
    ('z', '["z"]', 1, 9007199254740992, 'last', NULL)`;
    const f = yield* fixture(`${inspected}; ${second}`);
    vi.spyOn(reader, "trustedServiceReader").mockResolvedValue(true);
    const witness = yield* Effect.promise(() => retainedEvidence(f.update));
    f.mutate(`DELETE FROM agent_phase_admission; ${second}; ${inspection}`);
    yield* Effect.promise(() => verifyRollback(f.directory, f.update, undefined, witness));
    f.mutate("UPDATE agent_phase_admission SET sequence = sequence + 1 WHERE request_id = 'z'");
    yield* Effect.promise(() => NodeAssert.rejects(f.restore(), /dispatch evidence changed/));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
