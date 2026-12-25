// @effect-diagnostics nodeBuiltinImport:off - times the real node:sqlite driver under the client.
/**
 * Runs the server's delivery reads and retention sweeps on a large database and measures how
 * long they hold the main thread. Every statement goes through the exported service functions
 * and the production SQLite client. No server starts.
 */
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { MessageId, ProjectId, ThreadId } from "@cp/contracts";
import { HostProcessPlatform } from "@cp/shared/hostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../src/config.ts";
import {
  AGENT_DELIVERY_RETRY_PREFIX,
  AGENT_DELIVERY_START_PREFIX,
  AGENT_PUSH_MESSAGE_PREFIX,
  REGISTRY_RETRY_PREFIX,
} from "../src/orchestration/agentProtocol.ts";
import { makeAgentPushQueries } from "../src/orchestration/agentPushes.ts";
import {
  DatabaseRetention,
  DatabaseRetentionLive,
  type DatabaseRetentionSweepResult,
  nextSweepBatchRows,
} from "../src/persistence/DatabaseRetention.ts";
import {
  computeRetentionCutoffIso,
  DEFAULT_DATABASE_RETENTION_POLICY,
} from "../src/persistence/DatabaseRetentionPolicy.ts";
import { makeSqlitePersistenceLive } from "../src/persistence/Layers/Sqlite.ts";
import {
  type Coldness,
  diskBytesRead,
  dropFileCache,
  judgeColdness,
} from "./LargeDatabaseColdFile.integration.ts";
import {
  DELIVERY_CASES,
  FIXTURE_NOW_MS,
  type FixtureManifest,
} from "./LargeDatabaseFixture.integration.ts";

export interface StallLimits {
  readonly statementMs: number;
  readonly stallMs: number;
  /** Shortest rest allowed after a background sweep that deleted nothing. */
  readonly emptySweepRestMs: number;
}

interface StatementRun {
  readonly sql: string;
  readonly ms: number;
  /** CPU part of `ms`. The rest is disk, or other work on the machine. */
  readonly cpuMs: number;
}

interface Measurement<A> {
  readonly value: A;
  readonly statements: ReadonlyArray<StatementRun>;
  readonly statementMs: number;
  readonly stallMs: number;
}

export interface OperationReport {
  readonly name: string;
  readonly runs: number;
  /** Slowest statement and longest stall of the fastest run: noise only ever adds time. */
  readonly statementMs: number;
  readonly stallMs: number;
  readonly slowestSql: string;
}

export interface StatementReport {
  readonly operation: string;
  readonly sql: string;
  readonly calls: number;
  readonly maxMs: number;
  /** CPU time of the slowest call. */
  readonly maxCpuMs: number;
  readonly totalMs: number;
}

/** Counts of the rows retention must never delete, by kind. */
type ProtectedRows = Readonly<Record<string, number>>;

export interface SweepRest {
  readonly deletedRows: number;
  readonly restMs: number;
}

/** The lookup a server runs once at startup, when its database is least likely to be in memory. */
export interface ColdStartReport {
  readonly name: string;
  readonly coldness: Coldness;
  /** Null when the file could not be dropped, so there was no such run. */
  readonly run: {
    readonly statementMs: number;
    readonly stallMs: number;
    /** Read from the disk, read-ahead included. Null where the system does not say. */
    readonly readBytes: number | null;
  } | null;
}

export interface StallReport {
  /** Opening the database and running any migration newer than the fixture. Not judged. */
  readonly startup: { readonly ms: number; readonly slowestStatementMs: number };
  readonly coldStart: ColdStartReport;
  readonly operations: ReadonlyArray<OperationReport>;
  readonly statements: ReadonlyArray<StatementReport>;
  readonly sweeps: {
    readonly count: number;
    readonly exhausted: boolean;
    readonly deletedEvents: number;
  };
  /** The first sweep that deleted rows, on its own. Null when none did. */
  readonly firstDelete: {
    /** Which sweep it was, counted from 1. */
    readonly sweep: number;
    readonly deletedRows: number;
    readonly statementMs: number;
    readonly slowestSql: string;
    readonly stallMs: number;
    /** The checkpoint that ended the sweep, or null when it ran none. */
    readonly checkpointMs: number | null;
    /** Its slowest commit. SQLite also checkpoints by itself inside one, leaving less for the last. */
    readonly commitMs: number;
    /** Rows retention must keep, before the first sweep and after this one. */
    readonly protectedRows: ProtectedRows;
    readonly protectedRowsAfter: ProtectedRows;
  } | null;
  /** How long the server's own retention loop rested after each sweep it ran. */
  readonly pace: ReadonlyArray<SweepRest>;
  /** Wrong answers. A query that got fast by answering differently is not a fix. */
  readonly wrongResults: ReadonlyArray<string>;
}

const shortSql = (sql: string) =>
  sql
    .replace(/--[^\n]*/g, "")
    .replace(/\?(\s*,\s*\?)+/g, "?...")
    .replace(/\s+/g, " ")
    .trim();

const nextTurn = Effect.callback<void>((resume) => {
  setImmediate(() => resume(Effect.void));
});

/** Times every call into SQLite, and how long the event loop goes without a turn. */
function makeProbe() {
  let statements: Array<StatementRun> = [];
  let longestGap = 0;
  let lastTurn = 0;
  let watching = false;
  const turn = () => {
    const now = performance.now();
    longestGap = Math.max(longestGap, now - lastTurn);
    lastTurn = now;
    if (watching) setImmediate(turn);
  };

  const prototype = NodeSqlite.StatementSync.prototype;
  const original = { all: prototype.all, run: prototype.run };
  const timed = <Args extends Array<never>, Result>(
    method: (this: NodeSqlite.StatementSync, ...args: Args) => Result,
  ) =>
    function (this: NodeSqlite.StatementSync, ...args: Args): Result {
      const cpu = process.threadCpuUsage();
      const started = performance.now();
      try {
        return method.apply(this, args);
      } finally {
        const ms = performance.now() - started;
        const used = process.threadCpuUsage(cpu);
        statements.push({ sql: this.sourceSQL, ms, cpuMs: (used.user + used.system) / 1_000 });
      }
    };
  prototype.all = timed(original.all as never) as never;
  prototype.run = timed(original.run as never) as never;

  const measure = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      yield* nextTurn;
      statements = [];
      longestGap = 0;
      lastTurn = performance.now();
      watching = true;
      setImmediate(turn);
      const value = yield* work;
      watching = false;
      // Let the pending turn record the time since the last one.
      yield* nextTurn;
      return {
        value,
        statements,
        statementMs: statements.reduce((max, run) => Math.max(max, run.ms), 0),
        stallMs: longestGap,
      } satisfies Measurement<A>;
    });
  const restore = () => {
    prototype.all = original.all;
    prototype.run = original.run;
  };
  /** Statements since the last `measure` began. */
  const statementCount = () => statements.length;
  return { measure, restore, statementCount };
}

/** The real clock, moved so that now is the fixture's present. */
const fixtureClock = Effect.map(Clock.Clock, (clock): Clock.Clock => {
  const shift = FIXTURE_NOW_MS - clock.currentTimeMillisUnsafe();
  const millis = () => clock.currentTimeMillisUnsafe() + shift;
  const nanos = () => clock.currentTimeNanosUnsafe() + BigInt(shift) * 1_000_000n;
  return {
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    sleep: (duration) => clock.sleep(duration),
  };
});

/** A sweep pauses for milliseconds between batches. Anything this long is a rest between sweeps. */
const BETWEEN_SWEEPS_MS = 1_000;

/**
 * Reports each rest between sweeps instead of waiting for it, then goes back to `startMs`.
 * Every sweep so sees the same moment, and no row turns old while the pace is watched.
 */
function restlessClock(clock: Clock.Clock, startMs: number, onRest: (ms: number) => void) {
  let shift = startMs - clock.currentTimeMillisUnsafe();
  const millis = () => clock.currentTimeMillisUnsafe() + shift;
  const nanos = () => clock.currentTimeNanosUnsafe() + BigInt(shift) * 1_000_000n;
  return {
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    sleep: (duration) =>
      Effect.suspend(() => {
        const ms = Duration.toMillis(duration);
        if (ms < BETWEEN_SWEEPS_MS) return clock.sleep(duration);
        onRest(ms);
        shift = startMs - clock.currentTimeMillisUnsafe();
        return nextTurn;
      }),
  } satisfies Clock.Clock;
}

/** Every table retention deletes history from. */
const HISTORY_TABLES = [
  "orchestration_events",
  "orchestration_command_receipts",
  "projection_thread_messages",
  "projection_thread_activities",
  "projection_turns",
  "projection_threads",
] as const;

/** Receipts of these kinds stop a delivery from starting twice, so they outlive their thread. */
const KEPT_RECEIPTS = [
  AGENT_PUSH_MESSAGE_PREFIX,
  AGENT_DELIVERY_START_PREFIX,
  AGENT_DELIVERY_RETRY_PREFIX,
  REGISTRY_RETRY_PREFIX,
];
const KEPT_RECEIPT_THREAD = "large-database-check";

/** Adds old receipts for a thread that is gone. Nothing but their own kind protects them. */
function addKeptReceipts(database: string) {
  const db = new NodeSqlite.DatabaseSync(database);
  const insert = db.prepare(`INSERT INTO orchestration_command_receipts
    (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
    VALUES (?, 'thread', ?, '2026-01-01T00:00:00.000Z', 0, 'accepted')`);
  for (const prefix of KEPT_RECEIPTS) insert.run(`${prefix}kept`, KEPT_RECEIPT_THREAD);
  db.close();
}

/** Counts rows over a connection of its own, so the counting is never measured. */
const makeRowCounts = (database: string) => {
  const db = new NodeSqlite.DatabaseSync(database, { readOnly: true });
  const count = (sql: string, ...params: Array<string>) =>
    Number(db.prepare(`SELECT COUNT(*) AS rows ${sql}`).get(...params)?.rows);
  const keptThreads = "SELECT thread_id FROM projection_threads WHERE deleted_at IS NULL";
  const cutoff = computeRetentionCutoffIso(
    DEFAULT_DATABASE_RETENTION_POLICY.retentionDays,
    // An hour of margin, because the clock runs on while the sweeps do.
    DateTime.makeUnsafe(FIXTURE_NOW_MS + 3_600_000),
  );
  return {
    close: () => db.close(),
    history: () => HISTORY_TABLES.reduce((sum, table) => sum + count(`FROM ${table}`), 0),
    /** Recent rows of threads that are not deleted, those threads, and the kept receipts. */
    protected: (): ProtectedRows => ({
      "recent events": count(
        `FROM orchestration_events WHERE aggregate_kind = 'thread' AND occurred_at >= ?
          AND stream_id IN (${keptThreads})`,
        cutoff,
      ),
      "recent messages": count(
        `FROM projection_thread_messages WHERE created_at >= ? AND thread_id IN (${keptThreads})`,
        cutoff,
      ),
      "recent activities": count(
        `FROM projection_thread_activities WHERE created_at >= ? AND thread_id IN (${keptThreads})`,
        cutoff,
      ),
      "delivery receipts": count(
        "FROM orchestration_command_receipts WHERE aggregate_id = ?",
        KEPT_RECEIPT_THREAD,
      ),
      threads: count("FROM projection_threads WHERE deleted_at IS NULL"),
    }),
  };
};

export interface StallOptions {
  readonly limits: StallLimits;
  /** Timed repeats of each delivery read after the first. */
  readonly warmRuns: number;
  /** Stop sweeping after this many, or this long, even if a backlog is left. */
  readonly maxSweeps: number;
  readonly maxSweepSeconds: number;
  /** Rests between sweeps to watch in the server's own retention loop. */
  readonly pacedSweeps: number;
}

/**
 * Measures `database`, which must be a disposable copy: the sweeps delete rows from it.
 * `workDirectory` stands in for the server's home, so no real install is ever read.
 */
export const measureStalls = Effect.fn("measureStalls")(function* (
  database: string,
  workDirectory: string,
  manifest: FixtureManifest,
  options: StallOptions,
) {
  // Fill the file cache, so the first query is not charged for the disk.
  const fillFileCache = () => {
    const file = NodeFS.openSync(database, "r");
    const buffer = Buffer.allocUnsafe(8 * 1024 * 1024);
    while (NodeFS.readSync(file, buffer) > 0);
    NodeFS.closeSync(file);
  };
  fillFileCache();

  addKeptReceipts(database);

  const probe = yield* Effect.acquireRelease(Effect.sync(makeProbe), (held) =>
    Effect.sync(held.restore),
  );
  const rows = yield* Effect.acquireRelease(
    Effect.sync(() => makeRowCounts(database)),
    (held) => Effect.sync(held.close),
  );
  const config = Layer.effect(
    ServerConfig,
    Effect.map(ServerConfig, (base) => ({ ...base, dbPath: database })),
  ).pipe(Layer.provide(ServerConfig.layerTest(workDirectory, workDirectory)));
  const startedAt = performance.now();
  const opened = yield* probe.measure(
    Layer.build(
      DatabaseRetentionLive.pipe(
        Layer.provideMerge(makeSqlitePersistenceLive(database)),
        Layer.provideMerge(config),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );
  const startup = { ms: performance.now() - startedAt, slowestStatementMs: opened.statementMs };

  const operations: Array<OperationReport> = [];
  const statements = new Map<string, StatementReport>();
  const wrongResults: Array<string> = [];

  const recordStatements = (operation: string, runs: ReadonlyArray<StatementRun>) => {
    for (const run of runs) {
      const sql = shortSql(run.sql);
      const key = `${operation}\n${sql}`;
      const seen = statements.get(key);
      statements.set(key, {
        operation,
        sql,
        calls: (seen?.calls ?? 0) + 1,
        maxMs: Math.max(seen?.maxMs ?? 0, run.ms),
        maxCpuMs: seen !== undefined && seen.maxMs >= run.ms ? seen.maxCpuMs : run.cpuMs,
        totalMs: (seen?.totalMs ?? 0) + run.ms,
      });
    }
  };
  const reportOperation = (name: string, runs: ReadonlyArray<Measurement<unknown>>) => {
    const fastest = runs.reduce((best, run) => (run.stallMs < best.stallMs ? run : best));
    const slowest = fastest.statements.reduce<StatementRun>(
      (worst, run) => (run.ms > worst.ms ? run : worst),
      { sql: "", ms: 0, cpuMs: 0 },
    );
    operations.push({
      name,
      runs: runs.length,
      statementMs: fastest.statementMs,
      stallMs: fastest.stallMs,
      slowestSql: shortSql(slowest.sql),
    });
  };

  const measured = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const queries = makeAgentPushQueries(sql);
    const longThread = ThreadId.make(manifest.longThreadId);

    // First, as at a real startup. The other reads get the file back in memory after it.
    const coldStart = yield* Effect.gen(function* () {
      const name = "listProjectsWithHeldDeliveries, cold";
      const [checkpoint] = yield* sql<{ readonly busy: number }>`
        PRAGMA wal_checkpoint(TRUNCATE)
      `;
      // SQLite's own copies of pages would hide reads as well.
      yield* sql`PRAGMA shrink_memory`;
      const drop =
        checkpoint?.busy === 0
          ? dropFileCache(database, yield* HostProcessPlatform)
          : ({ kind: "failed", reason: "the write-ahead log could not be emptied" } as const);
      if (drop.kind === "unsupported") {
        return { name, coldness: judgeColdness(drop, null), run: null };
      }
      const before = diskBytesRead();
      const run = yield* probe.measure(queries.listProjectsWithHeldDeliveries());
      const after = diskBytesRead();
      const readBytes = before === null || after === null ? null : after - before;
      recordStatements(name, run.statements);
      fillFileCache();
      return {
        name,
        coldness: judgeColdness(drop, readBytes),
        run: { statementMs: run.statementMs, stallMs: run.stallMs, readBytes },
      };
    });

    /** One timed read, repeated unless it is already far past the limit. */
    const read = Effect.fnUntraced(function* <A, E, R>(
      name: string,
      work: Effect.Effect<A, E, R>,
      check: (value: A) => string | null,
    ) {
      const runs: Array<Measurement<A>> = [];
      for (let i = 0; i <= options.warmRuns; i += 1) {
        const run = yield* probe.measure(work);
        recordStatements(name, run.statements);
        const wrong = i === 0 ? check(run.value) : null;
        if (wrong !== null) wrongResults.push(`${name}: ${wrong}`);
        runs.push(run);
        if (run.stallMs > 10 * options.limits.stallMs) break;
      }
      // The first run also prepares the statement, so it counts only when it is all there is.
      reportOperation(name, runs.length > 1 ? runs.slice(1) : runs);
    });
    const expectIds = (expected: ReadonlyArray<string>) => (actual: ReadonlyArray<string>) => {
      const missing = expected.filter((id) => !actual.includes(id));
      const extra = actual.filter((id) => !expected.includes(id));
      return missing.length + extra.length === 0
        ? null
        : `missing [${missing.join(", ")}], unexpected [${extra.join(", ")}]`;
    };

    const listed = manifest.cases.filter((entry) => DELIVERY_CASES[entry.name] === "listed");
    const messageIds = (rows: ReadonlyArray<{ readonly messageId: string }>) =>
      rows.map((row) => row.messageId);
    for (const [index, projectId] of manifest.projectIds.entries()) {
      yield* read(
        `listDeliveries project ${index}`,
        queries.listDeliveries(ProjectId.make(projectId)),
        (rows) =>
          expectIds(projectId === manifest.caseProjectId ? messageIds(listed) : [])(
            messageIds(rows),
          ),
      );
      yield* read(
        `listOwedResults project ${index}`,
        queries.listOwedResults(ProjectId.make(projectId)),
        (rows) =>
          expectIds(projectId === manifest.caseProjectId ? [manifest.owed.requestId] : [])(
            rows.map((row) => row.requestId),
          ),
      );
      yield* read(
        `listOwedContinuations project ${index}`,
        queries.listOwedContinuations(ProjectId.make(projectId)),
        (rows) => expectIds([])(rows.map((row) => row.requestId)),
      );
      yield* read(
        `listSettledRequests project ${index}`,
        queries.listSettledRequests(ProjectId.make(projectId)),
        () => null,
      );
    }
    yield* read(
      "listProjectsWithHeldDeliveries",
      queries.listProjectsWithHeldDeliveries(),
      expectIds([manifest.caseProjectId]),
    );
    yield* read("hasHeldDelivery long thread", queries.hasHeldDelivery(longThread), (held) =>
      held ? "expected nothing held" : null,
    );
    yield* read(
      "listWaitingResults long thread",
      queries.listWaitingResults(longThread, Number.MAX_SAFE_INTEGER),
      (rows) => expectIds([])(messageIds(rows)),
    );
    for (const entry of manifest.cases) {
      const threadId = ThreadId.make(entry.threadId);
      const expected = DELIVERY_CASES[entry.name] === "listed";
      yield* read(`hasHeldDelivery ${entry.name}`, queries.hasHeldDelivery(threadId), (held) =>
        held === expected ? null : `expected ${expected}`,
      );
    }
    const caseNamed = (name: keyof typeof DELIVERY_CASES) => {
      const { threadId, messageId } = manifest.cases.find((entry) => entry.name === name)!;
      return [ThreadId.make(threadId), MessageId.make(messageId)] as const;
    };
    const isTrue = (value: boolean) => (value ? null : "expected true");
    const [heldThread, heldMessage] = caseNamed("held");
    yield* read(
      "canStartResultBatch held",
      queries.canStartResultBatch(heldThread, [heldMessage], false),
      isTrue,
    );
    const [failedThread, failedMessage] = caseNamed("failed-once");
    yield* read(
      "canStartResultBatch retry",
      queries.canStartResultBatch(failedThread, [failedMessage], true),
      isTrue,
    );
    yield* read(
      "canStartManagedSend",
      queries.canStartManagedSend(...caseNamed("managed-v2")),
      isTrue,
    );
    yield* read(
      "readAgentResult",
      queries.readAgentResult({
        agentThreadId: ThreadId.make(manifest.owed.threadId),
        requestId: MessageId.make(manifest.owed.requestId),
      }),
      (result) => (result?.outcome.kind === "finished" ? null : "expected a finished result"),
    );

    // The same loop as DatabaseRetention.start, without its waits between sweeps.
    const retention = yield* DatabaseRetention;
    const sweepRuns: Array<Measurement<DatabaseRetentionSweepResult>> = [];
    let last: DatabaseRetentionSweepResult | null = null;
    let deletedEvents = 0;
    let firstDelete: StallReport["firstDelete"] = null;
    let frozen = false;
    const protectedBefore = rows.protected();
    const checkProtected = (when: string) => {
      const after = rows.protected();
      for (const [kind, before] of Object.entries(protectedBefore)) {
        if (after[kind] !== before) {
          wrongResults.push(`${when}: ${kind} went from ${before} to ${after[kind]}`);
        }
      }
      return after;
    };
    const sweepingSince = performance.now();
    while (
      last?.exhausted !== true &&
      sweepRuns.length < options.maxSweeps &&
      performance.now() - sweepingSince < options.maxSweepSeconds * 1_000
    ) {
      const batchRows = nextSweepBatchRows(DEFAULT_DATABASE_RETENTION_POLICY, last);
      const run = yield* probe.measure(retention.runSweep({ policyOverride: { batchRows } }));
      last = run.value;
      if (last.skippedReason !== null) {
        wrongResults.push(`retention sweep skipped: ${last.skippedReason}`);
        break;
      }
      deletedEvents += last.deletedRows.orchestrationEvents;
      recordStatements("retention sweep", run.statements);
      sweepRuns.push(run);
      const deletedRows = Object.values(last.deletedRows).reduce((sum, count) => sum + count, 0);
      if (firstDelete === null && deletedRows > 0) {
        const slowest = run.statements.reduce((worst, next) => (next.ms > worst.ms ? next : worst));
        firstDelete = {
          sweep: sweepRuns.length,
          deletedRows,
          statementMs: run.statementMs,
          slowestSql: shortSql(slowest.sql),
          stallMs: run.stallMs,
          checkpointMs:
            run.statements.findLast(({ sql }) => sql.startsWith("PRAGMA wal_checkpoint"))?.ms ??
            null,
          commitMs: run.statements.reduce(
            (max, { sql, ms }) => (sql === "COMMIT" ? Math.max(max, ms) : max),
            0,
          ),
          protectedRows: protectedBefore,
          protectedRowsAfter: checkProtected("first deleting sweep"),
        };
      }
      // Every sweep would freeze like this one. Fail now rather than minutes from now.
      frozen = run.stallMs > 10 * options.limits.stallMs;
      if (frozen) break;
    }
    checkProtected("all sweeps");
    // A sweep changes the database, so none can be repeated. The worst one counts.
    if (sweepRuns.length > 0) {
      const worst = (key: "statementMs" | "stallMs") =>
        sweepRuns.reduce((max, run) => (run[key] > max[key] ? run : max));
      reportOperation("retention sweep, slowest statement", [worst("statementMs")]);
      reportOperation("retention sweep, longest stall", [worst("stallMs")]);
    }
    if (deletedEvents === 0) wrongResults.push("retention sweeps deleted no old events");

    // The server's own retention loop, without waiting for its rests. A sweep is the statements
    // between two long rests, so this holds however the loop decides when to run again.
    const pace: Array<SweepRest> = [];
    const watchPace = Effect.gen(function* () {
      const done = yield* Deferred.make<void>();
      let restMs = 0;
      let deletedRows: number | null = null;
      let history = rows.history();
      let seen = probe.statementCount();
      const clock = restlessClock(yield* Clock.Clock, FIXTURE_NOW_MS, (ms) => {
        if (probe.statementCount() > seen) {
          // A sweep just ended, so the rest before it is complete.
          if (deletedRows !== null) pace.push({ deletedRows, restMs });
          if (pace.length >= options.pacedSweeps) Deferred.doneUnsafe(done, Effect.void);
          const left = rows.history();
          deletedRows = history - left;
          history = left;
          restMs = 0;
          seen = probe.statementCount();
        }
        restMs += ms;
      });
      yield* retention.start.pipe(Effect.provideService(Clock.Clock, clock));
      yield* Deferred.await(done);
    }).pipe(Effect.scoped);
    // A loop that freezes at every sweep already failed, and would take minutes to watch.
    if (!frozen) yield* probe.measure(watchPace);

    return {
      coldStart,
      sweeps: { count: sweepRuns.length, exhausted: last?.exhausted ?? false, deletedEvents },
      firstDelete,
      pace,
    };
  });

  const retained = yield* measured.pipe(
    Effect.provide(opened.value),
    Effect.provideServiceEffect(Clock.Clock, fixtureClock),
  );
  return {
    startup,
    operations,
    statements: [...statements.values()].toSorted((a, b) => b.maxMs - a.maxMs),
    ...retained,
    wrongResults,
  } satisfies StallReport;
}, Effect.scoped);

/** Every reason the report fails its limits. Empty means the check passed. */
export function stallFailures(report: StallReport, limits: StallLimits): ReadonlyArray<string> {
  const { coldStart } = report;
  return [
    ...report.wrongResults.map((wrong) => `wrong result: ${wrong}`),
    ...(report.sweeps.exhausted
      ? []
      : ["retention sweeps left a backlog, so not every sweep statement was measured"]),
    ...report.pace
      .filter(({ deletedRows, restMs }) => deletedRows === 0 && restMs < limits.emptySweepRestMs)
      .slice(0, 1)
      .map(
        ({ restMs }) =>
          `a retention sweep that deleted nothing ran again after ${Math.round(restMs / 1_000)} s` +
          ` (limit ${limits.emptySweepRestMs / 1_000})`,
      ),
    ...(report.pace.some(({ deletedRows }) => deletedRows === 0)
      ? []
      : ["no retention sweep was seen deleting nothing, so its rest was not measured"]),
    // A warm run says nothing about a cold one, so it must not count as one.
    ...(coldStart.coldness.kind === "not cold"
      ? [`${coldStart.name}: not cold, so not measured (${coldStart.coldness.reason})`]
      : []),
    ...[
      ...(coldStart.run === null ? [] : [{ name: coldStart.name, ...coldStart.run }]),
      ...report.operations,
    ].flatMap(({ name, statementMs, stallMs }) => [
      ...(statementMs > limits.statementMs
        ? [
            `${name}: one statement took ${Math.round(statementMs)} ms (limit ${limits.statementMs})`,
          ]
        : []),
      ...(stallMs > limits.stallMs
        ? [`${name}: main thread blocked ${Math.round(stallMs)} ms (limit ${limits.stallMs})`]
        : []),
    ]),
  ];
}
