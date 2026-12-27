// Experiment only. Preloaded into the server: writes its event loop delay once per phase change.
import { monitorEventLoopDelay } from "node:perf_hooks";
import { writeFileSync } from "node:fs";
let h = monitorEventLoopDelay({ resolution: 5 }); h.enable();
process.on("SIGUSR2", () => { const f = (n) => +(n / 1e6 - 5).toFixed(1); writeFileSync(process.env.DELAY_FILE, JSON.stringify({ p50: f(h.percentile(50)), p95: f(h.percentile(95)), p99: f(h.percentile(99)), max: f(h.max), cpu: process.cpuUsage(), rss: Math.round(process.memoryUsage().rss / 1048576) })); h.reset(); });
