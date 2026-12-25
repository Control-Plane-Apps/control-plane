#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsoleInEffect:off - prints a report for a person.
/**
 * Release check: fails when a delivery read or a retention sweep would freeze the server on a
 * database as large as a long-lived install. See docs/operations/development.md.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import {
  FIXTURE_SHAPES,
  generateFixture,
  readFixtureManifest,
  type FixtureSize,
} from "../integration/LargeDatabaseFixture.integration.ts";
import { measureStalls, stallFailures } from "../integration/LargeDatabaseStalls.integration.ts";
import { DEFAULT_DATABASE_RETENTION_POLICY } from "../src/persistence/DatabaseRetentionPolicy.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    dir: { type: "string" },
    size: { type: "string", default: "mini" },
    seed: { type: "string", default: "1" },
    "statement-ms": { type: "string", default: "250" },
    "stall-ms": { type: "string", default: "500" },
    "sweep-seconds": { type: "string", default: "600" },
    "generate-only": { type: "boolean", default: false },
  },
});
const isSize = (value: string): value is FixtureSize => Object.hasOwn(FIXTURE_SHAPES, value);
const number = (name: "seed" | "statement-ms" | "stall-ms" | "sweep-seconds") => {
  const value = Number(values[name]);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`--${name} needs a whole number`);
  return value;
};
const { size } = values;
if (values.dir === undefined || !isSize(size)) {
  throw new Error(
    `Usage: node large-database-check.ts --dir DIRECTORY [--size ${Object.keys(FIXTURE_SHAPES).join("|")}]`,
  );
}
const directory = NodePath.resolve(values.dir);
const seed = number("seed");
const limits = {
  statementMs: number("statement-ms"),
  stallMs: number("stall-ms"),
  emptySweepRestMs: DEFAULT_DATABASE_RETENTION_POLICY.sweepIntervalMs,
};
const maxSweepSeconds = number("sweep-seconds");
const ms = (value: number) => value.toFixed(value < 10 ? 1 : 0);
const seconds = (since: number) => ((performance.now() - since) / 1_000).toFixed(1);

const main = Effect.gen(function* () {
  NodeFS.mkdirSync(directory, { recursive: true });
  const fixture = NodePath.join(directory, `${size}-seed-${seed}.sqlite`);
  let manifest = readFixtureManifest(fixture, size, seed);
  if (manifest === null) {
    const started = performance.now();
    manifest = yield* generateFixture(fixture, size, seed);
    console.log(`Generated ${fixture} in ${seconds(started)} s`);
  }
  console.log("Shape:", manifest.counts);
  if (values["generate-only"]) return;

  const work = NodeFS.mkdtempSync(NodePath.join(directory, "run-"));
  const started = performance.now();
  try {
    const copy = NodePath.join(work, "state.sqlite");
    // Instant where the filesystem shares blocks between copies.
    NodeFS.copyFileSync(fixture, copy, NodeFS.constants.COPYFILE_FICLONE);
    const report = yield* measureStalls(copy, work, manifest, {
      limits,
      warmRuns: 3,
      maxSweeps: 1_000,
      maxSweepSeconds,
      pacedSweeps: 12,
    });

    console.log(
      `\nOpened in ${ms(report.startup.ms)} ms including migrations` +
        ` (slowest statement ${ms(report.startup.slowestStatementMs)} ms, not judged)`,
    );
    const { coldness, name: coldName, run: coldRun } = report.coldStart;
    console.log(
      `\n${coldName}: ${coldness.kind.toUpperCase()}` +
        (coldness.kind === "cold" ? "" : ` (${coldness.reason})`) +
        (coldRun === null
          ? ""
          : `, statement ${ms(coldRun.statementMs)} ms, stall ${ms(coldRun.stallMs)} ms, ` +
            (coldRun.readBytes === null
              ? "bytes read not known"
              : `${(coldRun.readBytes / 1024 ** 2).toFixed(1)} MB read from the disk`)),
    );
    console.log("\nSlowest operations");
    console.table(
      report.operations
        .toSorted((a, b) => b.stallMs - a.stallMs)
        .slice(0, 12)
        .map((row) => ({
          operation: row.name,
          "statement ms": ms(row.statementMs),
          "stall ms": ms(row.stallMs),
          runs: row.runs,
        })),
    );
    console.log("Slowest statements, every run included");
    console.table(
      report.statements.slice(0, 15).map((row) => ({
        operation: row.operation,
        "max ms": ms(row.maxMs),
        "of which cpu": ms(row.maxCpuMs),
        "total ms": ms(row.totalMs),
        calls: row.calls,
        sql: row.sql.slice(0, 90),
      })),
    );
    const { sweeps } = report;
    console.log(
      `Retention: ${sweeps.count} sweeps deleted ${sweeps.deletedEvents} events, backlog ` +
        (sweeps.exhausted ? "drained" : "NOT drained in time"),
    );
    const first = report.firstDelete;
    if (first !== null) {
      console.log(
        `First deleting sweep (number ${first.sweep}): ${first.deletedRows} rows,` +
          ` longest statement ${ms(first.statementMs)} ms, longest stall ${ms(first.stallMs)} ms,` +
          ` checkpoint ${first.checkpointMs === null ? "none" : `${ms(first.checkpointMs)} ms`},` +
          ` slowest commit ${ms(first.commitMs)} ms`,
      );
      console.log(`  slowest: ${first.slowestSql.slice(0, 120)}`);
      console.log("  protected rows before:", first.protectedRows);
      console.log("  protected rows after: ", first.protectedRowsAfter);
    }
    console.log(
      "Rest after each background sweep:",
      report.pace
        .map((rest) => `${rest.deletedRows} rows, ${Math.round(rest.restMs / 1_000)} s`)
        .join("; ") || "not measured",
    );
    const failures = stallFailures(report, limits);
    const load = NodeOS.loadavg()[0] ?? 0;
    const cpus = NodeOS.availableParallelism();
    console.log(`Machine load ${load.toFixed(1)} on ${cpus} CPUs`);
    if (load > cpus)
      console.log("The machine is busy, so times are inflated. Run again when quiet.");
    console.log(
      `Finished in ${seconds(started)} s, peak memory ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`,
    );
    if (failures.length === 0) {
      console.log(
        `PASS: statements <= ${limits.statementMs} ms, stalls <= ${limits.stallMs} ms` +
          (coldness.kind === "cold" ? "" : `, but ${coldName} was SKIPPED and is not covered`),
      );
    } else {
      console.log(`FAIL\n${failures.map((failure) => `  ${failure}`).join("\n")}`);
      process.exitCode = 1;
    }
  } finally {
    NodeFS.rmSync(work, { recursive: true, force: true });
  }
});

await Effect.runPromise(main.pipe(Effect.provide(Layer.succeed(Logger.CurrentLoggers, new Set()))));
