// Experiment only. Private memory added per worker, idle and after 30 shell-sized reads each.
import * as NodeFS from "node:fs";
import { Slot } from "../../src/persistence/ReadWorkers.ts";
import * as Effect from "effect/Effect";
const [file, transport] = process.argv.slice(2) as [string, "thread" | "process"];
const priv = (pid: number | string) => { const t = NodeFS.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"); return [...t.matchAll(/^Private_(?:Clean|Dirty):\s+(\d+)/gm)].reduce((n, m) => n + Number(m[1]), 0) / 1024; };
const N = 4; const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
globalThis.gc!(); await wait(100); const base = priv("self");
const slots: Slot[] = [];
const cpu = process.cpuUsage(); const at = performance.now();
await Promise.all(Array.from({ length: N }, () => new Promise<void>((ready) => { slots.push(new Slot({ filename: file, transport, size: N, maxQueue: 1, timeoutMs: 60_000 }, () => ready(), () => {})); })));
const startup = performance.now() - at; void cpu;
await wait(200); globalThis.gc!();
const used = () => transport === "process" ? slots.reduce((n, s) => n + priv(s.pid!), 0) / N : (priv("self") - base) / N;
const idle = used();
for (let i = 0; i < 30; i++) await Promise.all(slots.map((s) => Effect.runPromise(s.request({ sql: "SELECT activity_id, thread_id, kind, payload_json FROM projection_thread_activities LIMIT 4000", params: [] }, 60_000, () => {}))));
globalThis.gc!(); await wait(300);
console.log(transport, { startupMs: Math.round(startup), idleMB: +idle.toFixed(1), afterReadsMB: +used().toFixed(1) });
process.exit(0);
