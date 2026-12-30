// Preloaded into a server under measurement. Appends one JSON line per second
// about its main thread. Worker threads and forked children stay silent.
import * as NodeFS from "node:fs";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeWorkerThreads from "node:worker_threads";

const file = process.env.MESSAGE_DELIVERY_PROBE_FILE;
delete process.env.MESSAGE_DELIVERY_PROBE_FILE;
if (file && NodeWorkerThreads.isMainThread) {
  const RESOLUTION = 10;
  const delay = NodePerfHooks.monitorEventLoopDelay({ resolution: RESOLUTION });
  delay.enable();
  let cpu = process.cpuUsage();
  let loop = performance.eventLoopUtilization();
  let at = performance.now();
  const ms = (nanoseconds) => Math.max(0, nanoseconds / 1e6 - RESOLUTION);
  setInterval(() => {
    const now = performance.now();
    const used = process.cpuUsage(cpu);
    const busy = performance.eventLoopUtilization(loop);
    const line = {
      at: Date.now(),
      span: now - at,
      p50: ms(delay.percentile(50)),
      p99: ms(delay.percentile(99)),
      max: ms(delay.max),
      cpuMs: (used.user + used.system) / 1000,
      busyMs: busy.active,
      rssMb: process.memoryUsage.rss() / 1048576,
    };
    delay.reset();
    cpu = process.cpuUsage();
    loop = performance.eventLoopUtilization();
    at = now;
    NodeFS.appendFile(file, `${JSON.stringify(line)}\n`, () => {});
  }, 1000).unref();
}
