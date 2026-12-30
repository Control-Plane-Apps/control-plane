// @effect-diagnostics nodeBuiltinImport:off - hashes and removes temporary fixture files.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { HostProcessPlatform } from "@cp/shared/hostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { OrchestrationEventStoreLive } from "../src/persistence/Layers/OrchestrationEventStore.ts";
import { makeSqlitePersistenceLive } from "../src/persistence/Layers/Sqlite.ts";
import { OrchestrationEventStore } from "../src/persistence/Services/OrchestrationEventStore.ts";
import {
  dropFileCache,
  type FileCacheDrop,
  judgeColdness,
  residentBytes,
} from "./LargeDatabaseColdFile.integration.ts";
import {
  FAILED_DELIVERIES,
  generateFixture,
  RETRIED_DELIVERIES,
} from "./LargeDatabaseFixture.integration.ts";
import {
  measureStalls,
  stallFailures,
  type StallReport,
} from "./LargeDatabaseStalls.integration.ts";

const temporaryDirectory = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-large-db-"))),
  (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
);

const hashRows = (file: string) => {
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    const hash = NodeCrypto.createHash("sha256");
    for (const table of [
      "orchestration_events",
      "orchestration_command_receipts",
      "projection_thread_messages",
      "projection_thread_activities",
      "projection_turns",
      "projection_threads",
      "provider_session_runtime",
    ]) {
      for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).iterate()) {
        hash.update(JSON.stringify(row));
      }
    }
    return hash.digest("hex");
  } finally {
    db.close();
  }
};

it.live("writes the same rows for the same seed, with the long thread's failed deliveries", () =>
  Effect.gen(function* () {
    const directory = yield* temporaryDirectory;
    const first = NodePath.join(directory, "first.sqlite");
    const second = NodePath.join(directory, "second.sqlite");
    const other = NodePath.join(directory, "other.sqlite");
    const manifest = yield* generateFixture(first, "small", 1);
    expect(yield* generateFixture(second, "small", 1)).toEqual(manifest);
    yield* generateFixture(other, "small", 2);
    expect(hashRows(second)).toBe(hashRows(first));
    expect(hashRows(other)).not.toBe(hashRows(first));

    const db = new NodeSqlite.DatabaseSync(first, { readOnly: true });
    const failed = db
      .prepare(`WITH failed AS (
          SELECT DISTINCT json_extract(payload_json, '$.requestId') AS id
          FROM projection_thread_activities
          WHERE thread_id = ? AND kind = 'provider.turn.start.failed'
        )
        SELECT
          (SELECT COUNT(*) FROM failed
            JOIN orchestration_command_receipts ON command_id = 'cp-start:' || id) AS started,
          (SELECT COUNT(*) FROM failed
            JOIN orchestration_command_receipts ON command_id = 'cp-retry:' || id) AS retried,
          (SELECT COUNT(*) FROM failed
            JOIN projection_turns ON pending_message_id = id) AS turns`)
      .get(manifest.longThreadId);
    db.close();
    expect({ ...failed }).toEqual({
      started: FAILED_DELIVERIES,
      retried: RETRIED_DELIVERIES,
      turns: 0,
    });
  }).pipe(Effect.scoped),
);

it.live("answers every delivery case correctly and drains old history", () =>
  Effect.gen(function* () {
    const directory = yield* temporaryDirectory;
    const file = NodePath.join(directory, "state.sqlite");
    const manifest = yield* generateFixture(file, "small", 1);
    const report = yield* measureStalls(file, directory, manifest, {
      limits: { statementMs: 250, stallMs: 500, emptySweepRestMs: 300_000 },
      warmRuns: 0,
      maxSweeps: 200,
      maxSweepSeconds: 100,
      pacedSweeps: 3,
    });
    expect(report.wrongResults).toEqual([]);
    expect(report.sweeps.exhausted).toBe(true);
    expect(report.firstDelete?.deletedRows).toBeGreaterThan(0);
    expect(report.firstDelete?.checkpointMs).toBeGreaterThan(0);
    expect(report.firstDelete?.commitMs).toBeGreaterThan(0);
    expect(report.firstDelete?.protectedRowsAfter).toEqual(report.firstDelete?.protectedRows);
    expect(Object.values(report.firstDelete?.protectedRows ?? {}).every((n) => n > 0)).toBe(true);
    // Nothing is left to delete, so the server's own loop rests for its full interval.
    expect(report.pace.map(({ deletedRows }) => deletedRows)).toEqual([0, 0, 0]);
    expect(report.pace.every(({ restMs }) => restMs >= 300_000)).toBe(true);
    // Whether the file can be cold depends on the machine. The answer must fit what was read.
    const { coldness, run: coldRun } = report.coldStart;
    if ((yield* HostProcessPlatform) !== "linux") expect(coldness.kind).toBe("not a cold run");
    if (coldness.kind === "cold") expect(coldRun.readBytes).toBeGreaterThan(0);
    // Timing is judged only by the release check. This proves that time is recorded at all.
    expect(
      stallFailures(report, { statementMs: 0, stallMs: 0, emptySweepRestMs: 3_600_000 }),
    ).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^hasHeldDelivery long thread: one statement/),
        expect.stringMatching(/^a retention sweep that deleted nothing ran again after 300 s/),
      ]),
    );
  }).pipe(Effect.scoped),
);

const limits = { statementMs: 250, stallMs: 500, emptySweepRestMs: 300_000 };
const passing: StallReport = {
  startup: { ms: 1, slowestStatementMs: 1 },
  coldStart: {
    name: "lookup, cold",
    coldness: { kind: "cold" },
    run: { statementMs: 250, stallMs: 500, readBytes: 1 },
  },
  operations: [],
  statements: [],
  sweeps: { count: 1, exhausted: true, deletedEvents: 1 },
  firstDelete: null,
  pace: [{ deletedRows: 0, restMs: 300_000 }],
  wrongResults: [],
};
const failuresWith = (coldStart: Partial<StallReport["coldStart"]>) =>
  stallFailures({ ...passing, coldStart: { ...passing.coldStart, ...coldStart } }, limits);

it.live("writes events a real server can read back", () =>
  Effect.gen(function* () {
    const directory = yield* temporaryDirectory;
    const file = NodePath.join(directory, "state.sqlite");
    const manifest = yield* generateFixture(file, "small", 1);
    const events = yield* OrchestrationEventStore.pipe(
      Effect.flatMap((store) => Stream.runCount(store.readAll())),
      Effect.provide(
        OrchestrationEventStoreLive.pipe(
          Layer.provide(makeSqlitePersistenceLive(file)),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
    expect(events).toBe(manifest.counts.orchestration_events);
  }),
);

it("holds a cold startup lookup to the same limits", () => {
  expect(failuresWith({})).toEqual([]);
  expect(failuresWith({ run: { statementMs: 564, stallMs: 565, readBytes: 1 } })).toEqual([
    "lookup, cold: one statement took 564 ms (limit 250)",
    "lookup, cold: main thread blocked 565 ms (limit 500)",
  ]);
});

const expectNotCold = (drop: FileCacheDrop, readBytes: number | null) => {
  const coldness = judgeColdness(drop, readBytes);
  expect(coldness.kind).toBe("not a cold run");
  expect(failuresWith({ coldness })).toEqual([
    expect.stringMatching(/^lookup, cold: NOT A COLD RUN, so not measured \(.+\)$/),
  ]);
};

it("never passes a startup lookup that was not cold", () => {
  const dropped = { kind: "dropped", residentBytes: 0 } as const;
  expect(judgeColdness(dropped, 4_096)).toEqual({ kind: "cold" });
  expectNotCold(dropped, 0);
  expectNotCold(dropped, null);
  // One page left, and all the lookup needs left of a 3.6 GB file. Another file's read hides neither.
  expectNotCold({ ...dropped, residentBytes: 4_096 }, 4_096);
  expectNotCold({ ...dropped, residentBytes: 21 * 1024 ** 2 }, 4_096);
  expectNotCold({ kind: "failed", reason: "no dd" }, 4_096);
});

it("never passes where one file cannot be dropped", () => {
  const drop = dropFileCache("/nowhere", "darwin");
  expect(drop).toEqual({
    kind: "failed",
    reason: expect.stringContaining("a fresh copy of the file is not cold by itself"),
  });
  expectNotCold(drop, 4_096);
  expectNotCold(dropFileCache("/nowhere", "linux"), 4_096);
});

// Files here live only in memory, so dropping one leaves all of it there.
const MEMORY_DIRECTORY = "/dev/shm";
it.live.skipIf(!NodeFS.existsSync(MEMORY_DIRECTORY))(
  "never passes a file that stays in memory",
  () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(MEMORY_DIRECTORY, "cp-large-db-"))),
        (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
      );
      const file = NodePath.join(directory, "warm");
      NodeFS.writeFileSync(file, Buffer.alloc(1024 ** 2, 1));
      expect(residentBytes(file)).toBe(1024 ** 2);
      const drop = dropFileCache(file, "linux");
      expect(drop).toEqual({ kind: "dropped", residentBytes: 1024 ** 2 });
      expectNotCold(drop, 4_096);
    }).pipe(Effect.scoped),
);
