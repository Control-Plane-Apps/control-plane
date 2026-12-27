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
ChildProcess.execFileSync("cp", ["--reflink=auto", `${dir}/lane.sqlite`, db]);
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
  await wait(4_000);
  const heavy = {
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
  for (const phase of ["warm", "cold"]) {
    await delay();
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
