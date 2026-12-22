// @effect-diagnostics globalTimersInEffect:off - an Effect timer would measure its own queue too.
/**
 * Measures how late the server's main thread runs, all the time, and names the work
 * around each long stall. A coordinator machine that feels frozen is usually one
 * thread that is busy, which span durations alone cannot show: every request that
 * waited looks as slow as the work that made it wait.
 *
 * `agentMachines/linkLiveness.ts` has a similar sampler, but it adds thread pool lag
 * to one running total and cannot say when a stall happened or what caused it.
 *
 * @module mainThreadGauge
 */
import type { SpanActivity } from "@cp/shared/observability";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Tracer from "effect/Tracer";

export const STALL_MS = 250;
const TICK_MS = 50;
const SUMMARY_MS = 5 * 60 * 1_000;
const SPAN_PATH_DEPTH = 5;
const QUERY_TEXT_LENGTH = 160;

/** CPU time of this thread. Node 22 only has the figure for the whole process. */
const readCpuUsage = (): NodeJS.CpuUsage =>
  typeof process.threadCpuUsage === "function" ? process.threadCpuUsage() : process.cpuUsage();

const cpuMs = (usage: NodeJS.CpuUsage) => (usage.user + usage.system) / 1_000;

/** `outer > inner`, plus the statement for a SQL span. */
export function describeSpan(span: Tracer.AnySpan | undefined): string | null {
  if (span === undefined) return null;
  const names: Array<string> = [];
  let current: Tracer.AnySpan | undefined = span;
  while (current?._tag === "Span" && names.length < SPAN_PATH_DEPTH) {
    names.unshift(current.name);
    current = Option.getOrUndefined(current.parent);
  }
  const query = span._tag === "Span" ? span.attributes.get("db.query.text") : undefined;
  const text =
    typeof query === "string"
      ? `: ${query
          .slice(0, QUERY_TEXT_LENGTH * 2)
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, QUERY_TEXT_LENGTH)}`
      : "";
  return `${names.join(" > ")}${text}`;
}

export interface MainThreadStall {
  /** How long nothing else could run, to within about one tick. */
  readonly stallMs: number;
  /** CPU used meanwhile. Far below `stallMs` means the machine was busy or asleep, not this server. */
  readonly cpuMs: number;
  /** The last span to start or end before the stall. Usually the work that blocked. */
  readonly workBefore: string | null;
  /** The first span to start or end after it. Usually the same work finishing. */
  readonly workAfter: string | null;
}

const rounded = (value: number) => Math.round(value * 10) / 10;

const logStall = (stall: MainThreadStall) =>
  Effect.logWarning("server main thread stalled", stall).pipe(
    Effect.withSpan("mainThread.stall", { root: true, attributes: { ...stall } }),
  );

const logSummary = (summary: Record<string, number>) =>
  Effect.logInfo("server main thread delay", summary).pipe(
    Effect.withSpan("mainThread.summary", { root: true, attributes: summary }),
  );

/**
 * Starts the gauge for the current scope. It uses a plain timer rather than a fiber so
 * the reading does not include Effect's own queue, and so a tick costs microseconds.
 */
export const startMainThreadGauge = (
  activity: SpanActivity,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    let tickAt = performance.now();
    let tickCpu = readCpuUsage();
    let summaryAt = tickAt;
    let summaryCpuMs = cpuMs(tickCpu);
    let stalls = 0;
    let delays: Array<number> = [];

    const tick = () => {
      const now = performance.now();
      const cpu = readCpuUsage();
      const elapsedMs = now - tickAt;
      const silence = activity.take();
      const delayMs = Math.max(0, elapsedMs - TICK_MS);
      delays.push(delayMs);
      // A block that starts between ticks delays the next one by less than it lasted.
      // The span silence is closer, but only means a stall when the tick was late too.
      const stallMs = delayMs >= STALL_MS - TICK_MS ? Math.max(delayMs, silence.ms) : delayMs;
      if (stallMs >= STALL_MS) {
        stalls += 1;
        runFork(
          logStall({
            stallMs: rounded(stallMs),
            cpuMs: rounded(cpuMs(cpu) - cpuMs(tickCpu)),
            workBefore: describeSpan(silence.before),
            workAfter: describeSpan(silence.after),
          }),
        );
      }
      if (now - summaryAt >= SUMMARY_MS) {
        const sorted = delays.sort((left, right) => left - right);
        const at = (share: number) =>
          rounded(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0);
        runFork(
          logSummary({
            p50Ms: at(0.5),
            p95Ms: at(0.95),
            p99Ms: at(0.99),
            maxMs: at(1),
            stalls,
            busyPercent: rounded(((cpuMs(cpu) - summaryCpuMs) / (now - summaryAt)) * 100),
          }),
        );
        summaryAt = now;
        summaryCpuMs = cpuMs(cpu);
        stalls = 0;
        delays = [];
      }
      tickAt = now;
      tickCpu = cpu;
    };

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const timer = setInterval(tick, TICK_MS);
        timer.unref();
        return timer;
      }),
      (timer) => Effect.sync(() => clearInterval(timer)),
    );
  });
