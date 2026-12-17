import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vite-plus/test";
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
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

async function fixture(initial: string) {
  const base = mkdtempSync(join(tmpdir(), "phase-rollback-"));
  const dbPath = join(base, "state.sqlite");
  const update = {
    id: "test",
    status: "pending",
    fromVersion: "0.0.121",
    targetVersion: "0.0.122",
    dbPath,
  } as const;
  const directory = join(base, "runtime", "db-backup", update.id);
  const cleanup = () => rmSync(base, { recursive: true, force: true });
  try {
    execute(
      dbPath,
      `CREATE TABLE orchestration_command_receipts(
      command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status,error);
      ${initial}`,
    );
    await backupDatabaseOnce(base, update);
    return {
      update,
      directory,
      mutate: (sql: string) => execute(dbPath, sql),
      restore: () => restoreDatabaseBackup(base, update),
      retryBackup: () => backupDatabaseOnce(base, update),
      current: () => readFileSync(dbPath),
      snapshot: () => readFileSync(join(directory, "database")),
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

for (const [name, initial] of [
  ["legacy database", ""],
  ["empty table", table],
  ["inspection", inspected],
  ["tombstone", tombstone],
] as const) {
  it(`allows compatible phase recovery with ${name}`, async () => {
    const f = await fixture(initial);
    try {
      if (initial === inspected || initial === tombstone) {
        vi.spyOn(reader, "trustedServiceReader").mockResolvedValue(true);
      }
      const original = f.snapshot();
      const witness = await retainedEvidence(f.update);
      f.mutate("CREATE TABLE trial_only(value)");
      assert.notDeepEqual(f.current(), original);
      assert.equal(await retainedEvidence(f.update), witness);
      await f.retryBackup();
      await f.restore();
      assert.deepEqual(f.current(), original);
      await f.restore();
      assert.deepEqual(f.current(), original);
    } finally {
      f.cleanup();
    }
  });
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
  it(`preserves both databases on phase drift: ${name}`, async () => {
    const f = await fixture(initial);
    try {
      const original = f.snapshot();
      const witness = await retainedEvidence(f.update);
      f.mutate(change);
      const trial = f.current();
      assert.notEqual(await retainedEvidence(f.update), witness);
      await assert.rejects(verifyRollback(f.directory, f.update), /dispatch evidence changed/);
      await assert.rejects(f.retryBackup(), /dispatch evidence changed/);
      await assert.rejects(f.restore(), /dispatch evidence changed/);
      assert.deepEqual(f.current(), trial);
      assert.deepEqual(f.snapshot(), original);
    } finally {
      f.cleanup();
    }
  });
}

it("rejects a restore retry when both copies agree but the retained phase witness differs", async () => {
  const f = await fixture(inspected);
  try {
    f.mutate(invalidate);
    await assert.rejects(f.restore(), /dispatch evidence changed/);
    f.mutate(`DELETE FROM agent_phase_admission; ${inspection}; CREATE TABLE trial_only(value)`);
    vi.spyOn(reader, "trustedServiceReader").mockResolvedValue(true);
    await verifyRollback(f.directory, f.update);
    const trial = f.current();
    await assert.rejects(f.restore(), /retained evidence changed or missing/);
    assert.deepEqual(f.current(), trial);
  } finally {
    f.cleanup();
  }
});

it("rechecks phase evidence under the SQLite writer lock before replacement", async () => {
  const f = await fixture(inspected);
  try {
    const witness = await retainedEvidence(f.update);
    vi.spyOn(reader, "trustedServiceReader").mockResolvedValue(true);
    await verifyRollback(f.directory, f.update, undefined, witness);
    const db = new DatabaseSync(f.update.dbPath);
    try {
      db.exec(`BEGIN EXCLUSIVE; ${invalidate}`);
      await assert.rejects(
        verifyRollback(f.directory, f.update, undefined, witness, db),
        /retained evidence changed or missing/,
      );
    } finally {
      db.close();
    }
  } finally {
    f.cleanup();
  }
});

for (const [name, initial] of [
  ["inspection", inspected],
  ["tombstone", tombstone],
] as const) {
  it(`requires compatible trial and previous readers independently for a retained ${name}`, async () => {
    const f = await fixture(initial);
    try {
      f.mutate("CREATE TABLE trial_only(value)");
      const trial = f.current();
      const blocked = /phase admission reader/;
      await assert.rejects(f.retryBackup(), blocked);
      const trust = vi
        .spyOn(reader, "trustedServiceReader")
        .mockImplementation(async (_, version) => version === f.update.targetVersion);
      await f.retryBackup();
      await assert.rejects(f.restore(), blocked);
      assert.deepEqual(f.current(), trial);
      trust.mockImplementation(async (_, version) => version === f.update.fromVersion);
      await f.restore();
      assert.deepEqual(f.current(), f.snapshot());
    } finally {
      f.cleanup();
    }
  });
}

it("compares every request in key order without losing SQLite integer precision", async () => {
  const second = `INSERT INTO agent_phase_admission VALUES
    ('z', '["z"]', 1, 9007199254740992, 'last', NULL)`;
  const f = await fixture(`${inspected}; ${second}`);
  try {
    vi.spyOn(reader, "trustedServiceReader").mockResolvedValue(true);
    const witness = await retainedEvidence(f.update);
    f.mutate(`DELETE FROM agent_phase_admission; ${second}; ${inspection}`);
    await verifyRollback(f.directory, f.update, undefined, witness);
    f.mutate("UPDATE agent_phase_admission SET sequence = sequence + 1 WHERE request_id = 'z'");
    await assert.rejects(f.restore(), /dispatch evidence changed/);
  } finally {
    f.cleanup();
  }
});
