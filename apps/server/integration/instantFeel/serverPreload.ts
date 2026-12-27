// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - runs before the server, outside Effect.
/**
 * Loaded with `--import` before the server under test, so the server itself stays unchanged.
 *
 * It starts the clock at the fixture's present, because retention would delete rows that look a
 * week old. It also reports every late tick of the main thread on file descriptor 3, and once a
 * second how busy the process was. The server's
 * own gauge names the work around a stall, but logs short stalls at most every ten seconds.
 */
import * as NodeFS from "node:fs";

const REPORT_FD = 3;
const TICK_MS = 10;
/** Shorter delays are counted by request latency alone. */
const REPORTED_MS = 50;

const RealDate = Date;
const startMs = Number(process.env.INSTANT_FEEL_NOW_MS);
const offsetMs = startMs - RealDate.now();
const now = () => RealDate.now() + offsetMs;
globalThis.Date = new Proxy(RealDate, {
  construct: (target, values, newTarget) =>
    Reflect.construct(target, values.length === 0 ? [now()] : values, newTarget),
  apply: () => new RealDate(now()).toString(),
  get: (target, key) => (key === "now" ? now : Reflect.get(target, key)),
});

if (process.env.INSTANT_FEEL_PROBE === "1") {
  // The same clock as the CPU profiler's timestamps.
  const microseconds = () => Number(process.hrtime.bigint() / 1_000n);
  NodeFS.writeSync(REPORT_FD, `${JSON.stringify({ offsetMs })}\n`);
  let last = microseconds();
  let cpu = process.cpuUsage();
  setInterval(() => {
    const at = microseconds();
    const lateMs = (at - last) / 1_000 - TICK_MS;
    last = at;
    const used = process.cpuUsage(cpu);
    cpu = process.cpuUsage();
    if (lateMs < REPORTED_MS) return;
    NodeFS.writeSync(
      REPORT_FD,
      `${JSON.stringify({ lateMs, cpuMs: (used.user + used.system) / 1_000, endUs: at, endMs: now() })}\n`,
    );
  }, TICK_MS).unref();
  setInterval(() => {
    const { active, idle } = performance.eventLoopUtilization();
    const { user, system } = process.cpuUsage();
    const usage = { atMs: now(), activeMs: active, idleMs: idle, cpuMs: (user + system) / 1_000 };
    const peakRssMb = Math.round(process.resourceUsage().maxRSS / 1_024);
    NodeFS.writeSync(REPORT_FD, `${JSON.stringify({ usage: { ...usage, peakRssMb } })}\n`);
  }, 1_000).unref();
}
