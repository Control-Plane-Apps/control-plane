// Experiment only. A real built server on the made-up database, with load from this process.
import * as ChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import { dropFileCache } from "../../integration/LargeDatabaseColdFile.integration.ts";
const [dir, mode, port, longId] = process.argv.slice(2) as [string, string, string, string];
const base = `${dir}/run-${mode}`,
  state = `${base}/userdata`,
  db = `${state}/state.sqlite`;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
NodeFS.rmSync(base, { recursive: true, force: true });
NodeFS.mkdirSync(`${base}/home`, { recursive: true });
NodeFS.mkdirSync(state, { recursive: true });
ChildProcess.execFileSync("cp", ["--reflink=auto", process.env.SEED ?? `${dir}/lane.sqlite`, db]);
NodeFS.copyFileSync(`${dir}/base/userdata/remote-agents.json`, `${state}/remote-agents.json`);
const env = {
  PATH: `${process.execPath.replace(/\/node$/, "")}:/usr/bin:/bin`,
  HOME: `${base}/home`,
  T3CODE_TELEMETRY_ENABLED: "false",
  CPLANE_TELEMETRY_ENABLED: "false",
  CP_TELEMETRY_ENABLED: "false",
  T3CODE_DB_RETENTION_ENABLED: "false",
  CP_READ_WORKERS: mode,
  DELAY_FILE: `${base}/delay.json`,
};
const token = ChildProcess.execFileSync(
  process.execPath,
  ["dist/bin.mjs", "auth", "session", "issue", "--base-dir", base, "--token-only"],
  { env, encoding: "utf8" },
)
  .trim()
  .split("\n")
  .at(-1)!;
const log = NodeFS.openSync(`${base}/server.log`, "w");
const server = ChildProcess.spawn(
  process.execPath,
  [
    ...(process.env.PROF ? ["--cpu-prof", `--cpu-prof-dir=${dir}/prof-${mode}`] : []),
    "--import",
    `${import.meta.dirname}/delay.mjs`,
    "dist/bin.mjs",
    "serve",
    "--base-dir",
    base,
    "--port",
    port,
    "--host",
    "127.0.0.1",
    "--no-browser",
  ],
  { env, stdio: ["ignore", log, log] },
);
let exited = false;
server.on("exit", () => {
  exited = true;
});
const url = `http://127.0.0.1:${port}`,
  headers = { authorization: `Bearer ${token}` };
const get = async (path: string) => {
  const at = performance.now();
  const r = await fetch(url + path, { headers, signal: AbortSignal.timeout(20_000) });
  const body = await r.arrayBuffer();
  if (!r.ok) throw new Error(`${path} ${r.status} ${Buffer.from(body).toString().slice(0, 200)}`);
  return performance.now() - at;
};
const pct = (xs: number[]) => {
  const s = xs.toSorted((a, b) => a - b);
  const f = (q: number) => +(s[Math.min(s.length - 1, Math.floor(s.length * q))] ?? 0).toFixed(0);
  return { n: s.length, p50: f(0.5), p95: f(0.95), max: f(1) };
};
const main = async () => {
  for (let i = 0; ; i++) {
    if (exited || i > 100) throw new Error("server did not start");
    try {
      await (
        await fetch(url + "/.well-known/t3/environment", { signal: AbortSignal.timeout(1_500) })
      ).text();
      break;
    } catch {
      await wait(100);
    }
  }
  console.error(mode, "up");
  const cpuNow = () => {
    const f = NodeFS.readFileSync(`/proc/${server.pid}/stat`, "utf8").split(") ")[1]!.split(" ");
    return (Number(f[11]) + Number(f[12])) * 10;
  };
  // Work right after a start is its own case. SETTLE seconds: wait for quiet, at most this long.
  const settle = Number(process.env.SETTLE ?? 0),
    use: number[] = [];
  await wait(4_000);
  for (let i = 0, was = cpuNow(); i < settle / 5; i++) {
    await wait(5_000);
    const is = cpuNow();
    use.push(Math.round((is - was) / 50));
    was = is;
    if (use.length > 1 && use.slice(-2).every((x) => x < 25)) break;
  }
  if (settle) console.log(mode, "CPU % per 5 s before measuring", use.join(" "));
  const heavy: Record<string, string> = process.env.QUIET
    ? {}
    : {
        shell: "/api/orchestration/shell",
        "command read model": "/api/orchestration/snapshot",
        "long thread": `/api/orchestration/threads/${longId}`,
      };
  for (const [k, path] of Object.entries(heavy)) console.error(k, Math.round(await get(path)));
  const delay = async () => {
    NodeFS.rmSync(env.DELAY_FILE, { force: true });
    console.error("delay");
    process.kill(server.pid!, "SIGUSR2");
    while (!exited && !NodeFS.existsSync(env.DELAY_FILE)) await wait(20);
    await wait(20);
    return JSON.parse(NodeFS.readFileSync(env.DELAY_FILE, "utf8"));
  };
  for (const phase of (process.env.PHASES ?? "warm,cold").split(",")) {
    const before = await delay(),
      from = performance.now();
    const light: number[] = [],
      times: Record<string, number[]> = {};
    let stop = false;
    const ping = (async () => {
      while (!stop) {
        const at = performance.now();
        light.push(await get("/.well-known/t3/environment"));
        await wait(Math.max(1, 15 - (performance.now() - at)));
      }
    })();
    const loads = Object.entries(heavy).map(async ([name, path], i) => {
      times[name] = [];
      await wait(i * 70);
      while (!stop) {
        times[name]!.push(await get(path));
        await wait(250);
      }
    });
    const cold =
      phase === "cold"
        ? (async () => {
            while (!stop) {
              dropFileCache(db, NodeOS.platform());
              await wait(400);
            }
          })()
        : undefined;
    await wait(10_000);
    stop = true;
    await Promise.all([ping, ...loads, cold]);
    const d = await delay();
    console.log(
      JSON.stringify({
        mode,
        phase,
        light: pct(light),
        "main delay": { p50: d.p50, p95: d.p95, p99: d.p99, max: d.max },
        "CPU % of one core": Math.round(
          (d.cpu.user + d.cpu.system - before.cpu.user - before.cpu.system) /
            10 /
            (performance.now() - from),
        ),
        rssMB: d.rss,
        ...Object.fromEntries(Object.entries(times).map(([k, v]) => [k, pct(v)])),
      }),
    );
  }
};
for (const s of ["SIGTERM", "SIGINT"] as const)
  process.on(s, () => {
    if (!exited) server.kill("SIGKILL");
    process.exit(1);
  });
try {
  await main();
} catch (e) {
  console.log(mode, String(e), NodeFS.readFileSync(`${base}/server.log`, "utf8").slice(-1500));
}
const at = performance.now();
if (!exited) {
  server.kill("SIGTERM");
  while (!exited && performance.now() - at < 15_000) await wait(10);
  if (!exited) server.kill("SIGKILL");
}
console.log(mode, "stopped in ms", Math.round(performance.now() - at));
