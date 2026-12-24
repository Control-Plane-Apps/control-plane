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
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../src/config.ts";
import { makeAgentPushQueries } from "../src/orchestration/agentPushes.ts";
import {
  DatabaseRetention,
  DatabaseRetentionLive,
  type DatabaseRetentionSweepResult,
  nextSweepBatchRows,
} from "../src/persistence/DatabaseRetention.ts";
import { DEFAULT_DATABASE_RETENTION_POLICY } from "../src/persistence/DatabaseRetentionPolicy.ts";
import { makeSqlitePersistenceLive } from "../src/persistence/Layers/Sqlite.ts";
import {
  DELIVERY_CASES,
  FIXTURE_NOW_MS,
  type FixtureManifest,
} from "./LargeDatabaseFixture.integration.ts";

export interface StallLimits {
  readonly statementMs: number;
  readonly stallMs: number;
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

export interface StallReport {
  /** Opening the database and running any migration newer than the fixture. Not judged. */
  readonly startup: { readonly ms: number; readonly slowestStatementMs: number };
  readonly operations: ReadonlyArray<OperationReport>;
  readonly statements: ReadonlyArray<StatementReport>;
  readonly sweeps: {
    readonly count: number;
    readonly exhausted: boolean;
    readonly deletedEvents: number;
  };
  /** Wrong answers. A query that got fast by answering differently is not a fix. */
  readonly wrongResults: ReadonlyArray<string>;
}

const shortSql = (sql: string) =>
  sql
    .replace(/--[^\n]*/g, "")
    .replace(/\?(\s*,\s*\?)+/g, "?...")
    .replace(/\s+/g, " ")
    .trim();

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

  const nextTurn = Effect.callback<void>((resume) => {
    setImmediate(() => resume(Effect.void));
  });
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
  return { measure, restore };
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

export interface StallOptions {
  readonly limits: StallLimits;
  /** Timed repeats of each delivery read after the first. */
  readonly warmRuns: number;
  /** Stop sweeping after this many, or this long, even if a backlog is left. */
  readonly maxSweeps: number;
  readonly maxSweepSeconds: number;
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
  const file = NodeFS.openSync(database, "r");
  const buffer = Buffer.allocUnsafe(8 * 1024 * 1024);
  while (NodeFS.readSync(file, buffer) > 0);
  NodeFS.closeSync(file);

  const probe = yield* Effect.acquireRelease(Effect.sync(makeProbe), (held) =>
    Effect.sync(held.restore),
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
      // Every sweep would freeze like this one. Fail now rather than minutes from now.
      if (run.stallMs > 10 * options.limits.stallMs) break;
    }
    // A sweep changes the database, so none can be repeated. The worst one counts.
    if (sweepRuns.length > 0) {
      const worst = (key: "statementMs" | "stallMs") =>
        sweepRuns.reduce((max, run) => (run[key] > max[key] ? run : max));
      reportOperation("retention sweep, slowest statement", [worst("statementMs")]);
      reportOperation("retention sweep, longest stall", [worst("stallMs")]);
    }
    if (deletedEvents === 0) wrongResults.push("retention sweeps deleted no old events");
    return { count: sweepRuns.length, exhausted: last?.exhausted ?? false, deletedEvents };
  });

  const sweeps = yield* measured.pipe(
    Effect.provide(opened.value),
    Effect.provideServiceEffect(Clock.Clock, fixtureClock),
  );
  return {
    startup,
    operations,
    statements: [...statements.values()].toSorted((a, b) => b.maxMs - a.maxMs),
    sweeps,
    wrongResults,
  } satisfies StallReport;
}, Effect.scoped);

/** Every reason the report fails its limits. Empty means the check passed. */
export function stallFailures(report: StallReport, limits: StallLimits): ReadonlyArray<string> {
  return [
    ...report.wrongResults.map((wrong) => `wrong result: ${wrong}`),
    ...(report.sweeps.exhausted
      ? []
      : ["retention sweeps left a backlog, so not every sweep statement was measured"]),
    ...report.operations.flatMap(({ name, statementMs, stallMs }) => [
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
