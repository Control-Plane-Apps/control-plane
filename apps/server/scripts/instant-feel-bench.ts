#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsoleInEffect:off globalConsole:off globalDate:off globalTimers:off preferSchemaOverJson:off - runs processes and prints a report for a person.
/**
 * Measures how fast a real server answers on the data of a busy coordinator machine.
 * See docs/operations/development.md.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { HostProcessPlatform } from "@cp/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import { instantFeelFixture } from "../integration/InstantFeelFixture.integration.ts";
import { prepareLoad } from "../integration/instantFeel/load.ts";
import { startProfile } from "../integration/instantFeel/profile.ts";
import {
  describeStalls,
  judge,
  latencyByType,
  readSpans,
  REQUEST_LIMIT_MS,
  spread,
  STALL_LIMIT_MS,
} from "../integration/instantFeel/report.ts";
import { startServer } from "../integration/instantFeel/server.ts";
import {
  FIXTURE_SHAPES,
  type FixtureSize,
} from "../integration/LargeDatabaseFixture.integration.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    dir: { type: "string" },
    size: { type: "string", default: "coordinator" },
    seed: { type: "string", default: "1" },
    server: {
      type: "string",
      default: NodeURL.fileURLToPath(new URL("../dist/bin.mjs", import.meta.url)),
    },
    runs: { type: "string", default: "1" },
    seconds: { type: "string", default: "45" },
    cache: { type: "string", default: "warm" },
    profile: { type: "boolean", default: false },
    output: { type: "string" },
    "generate-only": { type: "boolean", default: false },
  },
});
const isSize = (value: string): value is FixtureSize => Object.hasOwn(FIXTURE_SHAPES, value);
const isPositive = (value: number) => Number.isInteger(value) && value > 0;
const { size, cache } = values;
const [seed, runs, seconds] = [Number(values.seed), Number(values.runs), Number(values.seconds)];
if (
  values.dir === undefined ||
  !isSize(size) ||
  ![seed, runs, seconds].every(isPositive) ||
  (cache !== "warm" && cache !== "cold")
) {
  throw new Error(
    "Usage: node instant-feel-bench.ts --dir DIRECTORY [--generate-only] [--server DIST/BIN.MJS]\n" +
      "  [--runs 1] [--seconds 45] [--cache warm|cold] [--profile] [--output RESULT.json]",
  );
}
const directory = NodePath.resolve(values.dir);
const entry = NodePath.resolve(values.server);

const fixture = await Effect.runPromise(
  instantFeelFixture(directory, size, seed).pipe(
    Effect.provide(Layer.succeed(Logger.CurrentLoggers, new Set())),
  ),
);
if (values["generate-only"]) {
  console.log("Database:", fixture.database);
  console.log("Linked agents:", fixture.registry);
  console.log("Shape:", fixture.manifest.counts);
  process.exit(0);
}

// Ends the server and the stand-ins too: they never outlive this process.
process.once("SIGINT", () => process.exit(130));
process.once("SIGTERM", () => process.exit(143));

const SETTLE_TIMEOUT_MS = 180_000;

/** Background work whose pace says whether the load was like a real machine's. */
const SERVER_WORK = new Set(["RemoteAgentBridge.pollMachine", "PullRequestSyncReactor.sweep"]);

function readTrace(home: string) {
  const logs = NodePath.join(home, "userdata", "logs");
  return NodeFS.readdirSync(logs)
    .filter((file) => file.startsWith("server.trace.ndjson"))
    .flatMap((file) =>
      readSpans(NodeFS.readFileSync(NodePath.join(logs, file), "utf8").split("\n")),
    );
}

/** CPU time of all processors so far. */
const processorTime = () => {
  const times = NodeOS.cpus().map((processor) => processor.times);
  const idle = times.reduce((total, time) => total + time.idle, 0);
  return {
    idle,
    all: times.reduce((total, t) => total + t.user + t.nice + t.sys + t.irq + t.idle, 0),
  };
};

const platform = await Effect.runPromise(HostProcessPlatform);

/**
 * After a start the server first refreshes every Project, and polls linked machines only then.
 * Waits for that, so the measured time is ordinary running.
 */
async function waitForPolling(home: string) {
  const deadline = performance.now() + SETTLE_TIMEOUT_MS;
  while (performance.now() < deadline) {
    const polls = readTrace(home).filter((span) => span.name === "RemoteAgentBridge.pollMachine");
    if (polls.length >= fixture.manifest.machines.length) return true;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  return false;
}

async function measure() {
  const home = NodeFS.mkdtempSync(NodePath.join(directory, "run-"));
  const removeHome = () => NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  process.once("exit", removeHome);
  const server = await startServer({
    fixture,
    home,
    entry,
    profile: values.profile,
    cache: cache as "cold" | "warm",
    platform,
  });
  try {
    const load = await prepareLoad(server, fixture.manifest);
    if (!(await waitForPolling(home))) {
      throw new Error(`Linked machines were not polled within ${SETTLE_TIMEOUT_MS} ms`);
    }
    const settledMs = server.startupMs + performance.now() - server.readyAt;
    const stopProfile =
      values.profile && server.inspectorUrl !== null
        ? await startProfile(server.inspectorUrl)
        : null;
    // The server's clock is the fixture's, so its own answers say when the run was.
    const startMs = server.now();
    const before = processorTime();
    const { samples, clientDelayMs } = await load.run(seconds * 1_000);
    const endMs = server.now();
    const after = processorTime();
    const idleShare = (after.idle - before.idle) / (after.all - before.all);
    const profile = (await stopProfile?.()) ?? null;
    load.close();
    await server.stop();

    const client = latencyByType(samples.filter((sample) => sample.isClient));
    const spans = readTrace(home);
    const stalls = describeStalls({
      ticks: server.lateTicks,
      startMs,
      endMs,
      spans,
      profile,
    });
    if (profile !== null && values.output !== undefined) {
      NodeFS.writeFileSync(`${values.output}.cpuprofile`, JSON.stringify(profile.raw));
    }
    return {
      startupMs: Math.round(server.startupMs),
      settledMs: Math.round(settledMs),
      machineBusyPercent: Math.round((1 - idleShare) * 100),
      clientDelayMs: Math.round(clientDelayMs),
      client,
      background: latencyByType(samples.filter((sample) => !sample.isClient)),
      serverWork: latencyByType(
        spans
          .filter((span) => SERVER_WORK.has(span.name) && span.startMs >= startMs)
          .map((span) => ({
            type: span.name,
            isClient: false,
            ms: span.endMs - span.startMs,
            error: null,
          })),
      ),
      stalls,
      startupStallsMs: server.lateTicks
        .filter((tick) => tick.endMs < startMs && tick.lateMs > STALL_LIMIT_MS)
        .map((tick) => Math.round(tick.lateMs)),
      errors: [
        ...new Set(
          samples.flatMap(({ type, error }) => (error === null ? [] : [`${type}: ${error}`])),
        ),
      ].slice(0, 10),
      verdicts: judge(client, stalls),
    };
  } finally {
    await server.stop();
    process.off("exit", removeHome);
    removeHome();
  }
}

const results: Array<Awaited<ReturnType<typeof measure>>> = [];
for (let run = 1; run <= runs; run += 1) {
  const result = await measure();
  results.push(result);
  console.log(
    `\nRun ${run} of ${runs}: first answer after ${result.startupMs} ms, polling after ${result.settledMs} ms, machine ${result.machineBusyPercent}% busy, this client at most ${result.clientDelayMs} ms late`,
  );
  console.table({ ...result.client, ...result.background, ...result.serverWork });
  for (const error of result.errors) console.log("  failed:", error);
  for (const stall of result.stalls) {
    console.log(`  stall of ${stall.ms} ms (CPU ${stall.cpuMs} ms), ${stall.atSeconds} s in`);
    for (const { name, count, ms } of stall.spans)
      console.log(`    ${count} x, ${ms} ms in all: ${name}`);
    for (const { work, percent } of stall.cpu) console.log(`    CPU ${percent}%: ${work}`);
  }
}

const across = (pick: (result: (typeof results)[number]) => number) => spread(results.map(pick));
const summary = {
  p95: Object.fromEntries(
    Object.keys(results[0]!.client).map((type) => [
      type,
      across((result) => result.client[type]?.p95 ?? 0),
    ]),
  ),
  stalls: across((result) => result.stalls.length),
  longestStallMs: across((result) => result.verdicts.stalls.longestMs),
  startupMs: across((result) => result.startupMs),
  settledMs: across((result) => result.settledMs),
  longestStartupStallMs: across((result) => Math.max(0, ...result.startupStallsMs)),
};
const pass = {
  requests: results.every((result) => result.verdicts.requests.pass),
  stalls: results.every((result) => result.verdicts.stalls.pass),
};
if (values.output !== undefined) {
  NodeFS.writeFileSync(
    values.output,
    `${JSON.stringify({ server: entry, size, seed, seconds, cache, profiled: values.profile, pass, summary, results }, null, 2)}\n`,
  );
}
console.log(`\np95 in ms across ${runs} run(s), database ${cache} at the start`);
console.table(summary.p95);
console.log(
  `${pass.requests ? "PASS" : "FAIL"}  95% of every client request under ${REQUEST_LIMIT_MS} ms`,
);
console.log(
  `${pass.stalls ? "PASS" : "FAIL"}  no main thread stall over ${STALL_LIMIT_MS} ms: ${summary.stalls.min} to ${summary.stalls.max} per run, longest ${summary.longestStallMs.max} ms`,
);
console.log(
  `Not judged: ${summary.startupMs.median} ms to the first answer after a start, ${summary.settledMs.median} ms until linked machines are polled, longest stall until then ${summary.longestStartupStallMs.max} ms`,
);
process.exitCode = pass.requests && pass.stalls ? 0 : 1;
