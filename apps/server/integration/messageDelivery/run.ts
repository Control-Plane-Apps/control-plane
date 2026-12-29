// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalConsole:off preferSchemaOverJson:off - A command line tool.
/**
 * Runs the message delivery failure scenarios. See README.md.
 *
 *   node apps/server/integration/messageDelivery/run.ts --build <worktree or commit>
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import type { FixtureSize } from "../LargeDatabaseFixture.integration.ts";
import { measureLoad } from "./load.ts";
import {
  appendRecord,
  brokeOnlyTimeLimit,
  caseKey,
  isBad,
  openRecord,
  readRecords,
  type RecordLine,
} from "./roundRecord.ts";
import { assertAnalyticsOff, createRunRoot, sandboxEnv } from "./sandbox.ts";
import { RELEASES, SCENARIOS, gradeReport, type Report, type Scenario } from "./scenarios.ts";
import type { Grade } from "./verdict.ts";
import { World } from "./world.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    build: { type: "string" },
    only: { type: "string", default: "" },
    repeat: { type: "string", default: "1" },
    concurrency: { type: "string", default: "8" },
    deadline: { type: "string", default: "420" },
    "dead-machine-limit": { type: "string", default: "60" },
    out: { type: "string" },
    load: { type: "boolean", default: false },
    database: { type: "string", default: "mini" },
    list: { type: "boolean", default: false },
    all: { type: "boolean", default: false },
    keep: { type: "boolean", default: false },
    record: { type: "string" },
    done: { type: "string", multiple: true, default: [] },
    order: { type: "string", multiple: true, default: [] },
    "stop-file": { type: "string" },
  },
});

const REPO = NodePath.resolve(import.meta.dirname, "../../../..");
const git = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

/**
 * A path is used as it is. A commit or tag gets a worktree of its own. A worktree made by
 * anyone else is never taken, since it can change or disappear during the run.
 */
function checkout(ref: string): string {
  if (NodeFS.existsSync(NodePath.join(ref, "apps/server/src/bin.ts")))
    return NodeFS.realpathSync(ref);
  const commit = RELEASES[ref] ?? ref;
  try {
    git(REPO, "cat-file", "-e", `${commit}^{commit}`);
  } catch {
    git(REPO, "fetch", "--quiet", "origin", commit);
  }
  const sha = git(REPO, "rev-parse", "--verify", `${commit}^{commit}`);
  const main = NodePath.dirname(
    git(REPO, "rev-parse", "--path-format=absolute", "--git-common-dir"),
  );
  const path = NodePath.join(main, ".worktrees", `delivery-build-${sha.slice(0, 12)}`);
  if (!NodeFS.existsSync(path)) git(REPO, "worktree", "add", "--detach", path, sha);
  if (git(path, "rev-parse", "HEAD") !== sha || git(path, "status", "--porcelain") !== "")
    throw new Error(`${path} is not a clean checkout of ${sha}.`);
  // Written last, so an install that was cut off is done again.
  const installed = git(
    path,
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "delivery-installed",
  );
  if (!NodeFS.existsSync(installed)) {
    NodeChildProcess.execFileSync("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], {
      cwd: path,
      stdio: "inherit",
    });
    NodeFS.writeFileSync(installed, "");
  }
  return path;
}

/**
 * Packets as on a real network. With loopback's own size a slow link would carry a large answer
 * in one round trip.
 */
const PACKET_BYTES = 1500;

/**
 * Runs this same command in its own network and process namespace: only
 * loopback exists, no process outside can be signalled, and everything inside
 * dies with it. Resolves the checkouts first, since installing needs a network.
 */
function isolate(builds: Record<string, string>): never {
  const { error, status } = NodeChildProcess.spawnSync(
    "unshare",
    [
      "--user",
      "--map-current-user",
      "--keep-caps",
      "--net",
      "--pid",
      "--fork",
      "--kill-child",
      "sh",
      "-c",
      `ip link set lo mtu ${PACKET_BYTES} up && exec "$@"`,
      "sh",
      process.execPath,
      ...process.argv.slice(1),
    ],
    {
      stdio: "inherit",
      env: { ...process.env, MESSAGE_DELIVERY_BUILDS: JSON.stringify(builds) },
    },
  );
  if (error) throw new Error("Needs Linux with unshare, to isolate the servers.", { cause: error });
  process.exit(status ?? 1);
}

/** How busy the machine was. A failure on a full machine has to be repeated on a quiet one. */
function machineLoad() {
  const available = /^MemAvailable:\s+(\d+)/m.exec(NodeFS.readFileSync("/proc/meminfo", "utf8"));
  return {
    load: Math.round(NodeOS.loadavg()[0]! * 10) / 10,
    cores: NodeOS.cpus().length,
    availableGb: Math.round((Number(available?.[1]) / 1024 ** 2) * 10) / 10,
  };
}
type MachineLoad = ReturnType<typeof machineLoad>;
const describeLoad = ({ load, cores, availableGb }: MachineLoad) =>
  `load ${load} on ${cores} cores, ${availableGb} GB available`;

interface Row {
  readonly id: string;
  readonly result: Grade | "ERROR";
  readonly seconds: number;
  readonly machine: { readonly before: MachineLoad; readonly after: MachineLoad };
  readonly report?: Report;
  readonly error?: string;
}

/** The part of a long report that says what happened. `results.json` has all of it. */
const brief = (text: string) => {
  const start = text.search(/^(A queued message|\d+ queued messages|Unknown delivery: )/m);
  const part = text.slice(Math.max(0, start));
  return part.length > 400 ? `${part.slice(0, 400)}...` : part;
};

const describe = (row: Row) =>
  row.error ??
  [
    ...(row.report?.messages.map(
      ({ outcome, seconds, notices, blockedBy }) =>
        outcome +
        (seconds === null ? "" : ` after ${seconds}s`) +
        (notices.length
          ? ` [${notices.map((n) => `${n.meaning}: ${brief(n.text)}`).join(" | ")}]`
          : "") +
        (blockedBy ? ` [blocked: ${blockedBy}]` : ""),
    ) ?? []),
    ...(row.report?.problems ?? []),
    ...(row.report?.limits ?? []),
    ...(row.report?.documented ?? []),
  ].join("; ");

async function runScenario(
  scenario: Scenario,
  root: string,
  builds: Record<string, string>,
): Promise<Row> {
  const started = performance.now();
  const before = machineLoad();
  const measured = () => ({ seconds: seconds(), machine: { before, after: machineLoad() } });
  const seconds = () => Math.round((performance.now() - started) / 1000);
  let world: World | undefined;
  try {
    world = await World.open({
      root: createRunRoot(NodePath.join(root, scenario.id.replaceAll("/", "_"))),
      homeBuild: builds[scenario.home]!,
      peerBuild: builds[scenario.peer]!,
      peerThreads: scenario.peerThreads,
      agents: { worker: scenario.worker, manager: scenario.manager },
      namesModel: scenario.namesModel,
    });
    const report = await scenario.run({
      world,
      deadlineMs: Number(values.deadline) * 1000,
      deadMachineMs: Number(values["dead-machine-limit"]) * 1000,
      oldPeer: scenario.home !== "build" || scenario.peer !== "build",
      build: builds.build!,
      earlier: scenario.earlier && builds[scenario.earlier],
    });
    return {
      id: scenario.id,
      result: gradeReport(report, scenario),
      ...measured(),
      report,
    };
  } catch (error) {
    return { id: scenario.id, result: "ERROR", ...measured(), error: String(error) };
  } finally {
    await world?.close();
  }
}

const chosen = SCENARIOS.filter(
  ({ id, extra }) => (values.all || !extra) && new RegExp(values.only).test(id),
);
if (values.list) {
  for (const { id } of chosen) console.log(id);
  process.exit(0);
}
const inherited = process.env.MESSAGE_DELIVERY_BUILDS;
if (!inherited) {
  isolate({
    build: checkout(values.build ?? REPO),
    ...(values.load
      ? {}
      : Object.fromEntries(
          [
            ...new Set(
              chosen.flatMap(({ home, peer, earlier }) => [home, peer, earlier ?? "build"]),
            ),
          ]
            .filter((version) => version !== "build")
            .map((version) => [version, checkout(version)]),
        )),
  });
}
const builds = JSON.parse(inherited) as Record<string, string>;
const head = git(builds.build!, "rev-parse", "HEAD");
const out = NodePath.resolve(
  values.out ??
    NodePath.join(
      NodeOS.homedir(),
      ".cache/message-delivery",
      `${head.slice(0, 10)}-${new Date().toISOString().replaceAll(/[:.]/g, "-")}`,
    ),
);
const root = createRunRoot(out);
console.log(`Build under test: ${head}\nOutput: ${out}\nMachine: ${describeLoad(machineLoad())}`);

const proof = createRunRoot(NodePath.join(out, "analytics-proof"));
for (const [version, path] of Object.entries(builds))
  console.log(`${version} (${path}): ${assertAnalyticsOff(path, sandboxEnv(proof))}`);

if (values.load) {
  const numbers = await measureLoad(root, builds.build!, values.database as FixtureSize);
  NodeFS.writeFileSync(NodePath.join(out, "load.json"), JSON.stringify({ head, numbers }, null, 2));
  console.table(numbers);
  process.exit(0);
}

const sameBuild = (version: string) => git(builds[version]!, "rev-parse", "HEAD") === head;
const wanted = chosen.filter(
  ({ id, home, peer }) =>
    // Two copies of the build under test are not a mixed pair.
    !(id.startsWith("6-mixed") && sameBuild(home) && sameBuild(peer)),
);
const repeat = Number(values.repeat);
const everything = Array.from({ length: repeat }, (_, round) =>
  wanted.map((scenario) => ({
    ...scenario,
    id: repeat > 1 ? `${scenario.id}#${round + 1}` : scenario.id,
    case: scenario.id,
    repeat: round + 1,
  })),
).flat();
const total = everything.length;
const rows: Array<Row> = [];

const roundKey = {
  build: head,
  harness: git(REPO, "rev-parse", "HEAD"),
  deadline: Number(values.deadline),
  deadMachineLimit: Number(values["dead-machine-limit"]),
};
const recorded = [...(values.record ? [values.record] : []), ...values.done];
if (recorded.length)
  for (const path of [REPO, ...Object.values(builds)])
    if (git(path, "status", "--porcelain") !== "")
      throw new Error(`No record without a commit to name: ${path} has uncommitted changes.`);
if (values.record) openRecord(values.record);
const earlier = readRecords<Row>(recorded, roundKey);
const versions = Object.fromEntries(
  Object.entries(builds)
    .filter(([version]) => version !== "build")
    .map(([version, path]) => [version, git(path, "rev-parse", "HEAD")]),
);
const perHost = new Map<string, { earlier: number; now: number }>();
const countHost = (host: string, when: "earlier" | "now") => {
  const counts = perHost.get(host) ?? { earlier: 0, now: 0 };
  counts[when] += 1;
  perHost.set(host, counts);
};
const queue = everything.filter((item) => {
  const line = earlier.finished.get(caseKey(item));
  if (!line) return true;
  rows.push({ ...line.row, id: item.id });
  countHost(line.host, "earlier");
  if (isBad(line.row))
    console.log(
      `Earlier ${line.verdict}, not run again: ${item.id} (${line.host}, ${line.endedAt}) ${describe(line.row)}`,
    );
  return false;
});
if (recorded.length)
  console.log(
    `Harness ${roundKey.harness}. ${rows.length} of ${total} cases finished earlier, ${queue.length} to run. Left out of the records: ${earlier.otherRound} lines of another build, harness or limit, ${earlier.unreadable} unreadable.`,
  );
if (earlier.doubled.length) console.log(`Recorded more than once: ${earlier.doubled.join(", ")}`);
const place = (id: string) => {
  const index = values.order.findIndex((pattern) => new RegExp(pattern).test(id));
  return index < 0 ? values.order.length : index;
};
queue.sort((a, b) => place(a.id) - place(b.id));

// A request to stop reaches the servers too. As the first process of its namespace this one would
// ignore it, see them die, and record a failure that never was. Its own end takes all others along.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
  process.once(signal, () => process.exit(130));

const stopFile = values["stop-file"];
const stopped = () => stopFile !== undefined && NodeFS.existsSync(stopFile);
await Promise.all(
  Array.from({ length: Math.min(Number(values.concurrency), queue.length) }, async () => {
    while (!stopped()) {
      const next = queue.shift();
      if (!next) break;
      const startedAt = new Date().toISOString();
      const row = await runScenario(next, root, builds);
      rows.push(row);
      const onlyTimeLimit = brokeOnlyTimeLimit(row);
      const line: RecordLine<Row> = {
        ...roundKey,
        case: next.case,
        repeat: next.repeat,
        versions,
        host: NodeOS.hostname(),
        startedAt,
        endedAt: new Date().toISOString(),
        verdict: row.result,
        onlyTimeLimit,
        row,
      };
      countHost(line.host, "now");
      if (values.record) appendRecord(values.record, line);
      if (stopFile && isBad(row) && !onlyTimeLimit)
        NodeFS.appendFileSync(
          stopFile,
          `${row.result} ${row.id} ${NodePath.join(root, row.id.replaceAll("/", "_"))}\n`,
        );
      console.log(
        `${String(rows.length).padStart(3)}/${total} ${row.result.padEnd(11)} ${row.id} (${row.seconds}s) ${row.result === "pass" ? row.report?.messages.map(({ outcome }) => outcome).join("; ") : `${describe(row)}; ${describeLoad(row.machine.after)}`}`,
      );
      if (row.result === "pass" && !values.keep)
        NodeFS.rmSync(NodePath.join(root, row.id.replaceAll("/", "_")), { recursive: true });
    }
  }),
);
rows.sort((a, b) => a.id.localeCompare(b.id));
const table = [
  "| Scenario | Result | What happened |",
  "| --- | --- | --- |",
  ...rows.map(
    (row) => `| ${row.id} | ${row.result} | ${describe(row).replaceAll(/\s*[\n|]\s*/g, " ")} |`,
  ),
].join("\n");
NodeFS.writeFileSync(NodePath.join(out, "results.md"), `Build ${head}\n\n${table}\n`);
NodeFS.writeFileSync(NodePath.join(out, "results.json"), JSON.stringify({ head, rows }, null, 2));
const count = (result: Row["result"]) => rows.filter((row) => row.result === result).length;
console.log(
  `${count("pass")} passed, ${count("unconfirmed")} unconfirmed (old peer), ${count("documented behaviour")} documented behaviour, ${count("accepted old-version limit")} accepted old-version limit, ${count("known limit")} known limit, ${count("FAIL")} failed, ${count("ERROR")} did not run. ${out}/results.md`,
);
if (recorded.length)
  for (const [host, counts] of perHost)
    console.log(`${host}: ${counts.earlier} finished earlier, ${counts.now} in this run.`);
if (queue.length) console.log(`Stopped: ${queue.length} of ${total} cases were not started.`);
process.exit(count("FAIL") + count("ERROR") > 0 ? 1 : queue.length ? 3 : 0);
