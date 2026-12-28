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
import type { SpanActivity, SpanSilence } from "@cp/shared/observability";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Tracer from "effect/Tracer";

export const STALL_MS = 250;
/** A stall people notice as the whole app hanging. Each one gets its own warning. */
export const FREEZE_MS = 2_000;
/** Shorter stalls are logged at most this often. The next one says how many were left out. */
const STALL_LOG_INTERVAL_MS = 10_000;
/** A pause that used less CPU than this share of its length was not this server's own work. */
const IDLE_CPU_SHARE = 0.05;
const LOAD_WINDOW_MS = 10_000;
const TICK_MS = 50;
const SUMMARY_MS = 5 * 60 * 1_000;
const SPAN_PATH_DEPTH = 5;
const QUERY_TEXT_LENGTH = 160;

/** CPU time of this thread. Node 22 only has the figure for the whole process. */
const readCpuMs = () => {
  const { user, system } =
    typeof process.threadCpuUsage === "function" ? process.threadCpuUsage() : process.cpuUsage();
  return (user + system) / 1_000;
};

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

let recentLoad = 0;

/**
 * The share of recent time, 0 to 1, that the main thread kept other work waiting. Mostly
 * the last ten seconds. Background work reads it to give way. There is one main thread
 * per process, so the gauge writes one number. Tests provide their own reading.
 */
export const MainThreadLoad = Context.Reference<() => number>(
  "t3/observability/mainThreadGauge/MainThreadLoad",
  { defaultValue: () => () => recentLoad },
);

/** Weighs a tick by its length, so one long stall counts as much as many short ones. */
export function nextLoad(load: number, elapsedMs: number, delayMs: number): number {
  if (elapsedMs <= 0) return load;
  const kept = Math.exp(-elapsedMs / LOAD_WINDOW_MS);
  return load * kept + (delayMs / elapsedMs) * (1 - kept);
}

export interface MainThreadStall {
  /** How long nothing else could run, to within about one tick. */
  readonly stallMs: number;
  /** CPU used meanwhile. Far below `stallMs` means a slow disk or a busy machine. */
  readonly cpuMs: number;
  /** The last span to start or end before the stall. Usually the work that blocked. */
  readonly workBefore: string | null;
  /** The first span to start or end after it. Usually the same work finishing. */
  readonly workAfter: string | null;
}

const rounded = (value: number) => Math.round(value * 10) / 10;

/** The outermost transaction a span belongs to, or else the statement it is. */
const databaseWork = (span: Tracer.AnySpan | undefined): Tracer.Span | undefined => {
  let work = span?._tag === "Span" && span.name === "sql.execute" ? span : undefined;
  let current = span;
  while (current?._tag === "Span") {
    if (current.name === "sql.transaction") work = current;
    current = Option.getOrUndefined(current.parent);
  }
  return work;
};

/**
 * Whether a long pause was the machine sleeping, or too starved to run this process. Both
 * use almost no CPU. So does SQLite waiting on a slow disk, but then the pause lies within
 * one statement or one transaction, because SQLite runs on this thread. BEGIN and COMMIT
 * have no span of their own, only the transaction's.
 */
export function wasMachinePaused(
  stallMs: number,
  usedCpuMs: number,
  silence: Pick<SpanSilence, "before" | "after">,
): boolean {
  if (stallMs < FREEZE_MS || usedCpuMs >= stallMs * IDLE_CPU_SHARE) return false;
  const { before, after } = silence;
  const work = databaseWork(before);
  if (work === undefined) return true;
  return after === undefined ? work.status._tag !== "Started" : databaseWork(after) !== work;
}

const likelyWork = ({ workBefore, workAfter }: MainThreadStall) =>
  workBefore === workAfter || workAfter === null
    ? (workBefore ?? "unknown work")
    : workBefore === null
      ? workAfter
      : `${workBefore}, or the work before ${workAfter}`;

const logStall = (stall: MainThreadStall, skipped: number) => {
  const fields = { ...stall, ...(skipped > 0 ? { skipped } : {}) };
  return (
    stall.stallMs > FREEZE_MS
      ? Effect.logWarning(
          `server froze for ${(stall.stallMs / 1_000).toFixed(1)} s, likely in ${likelyWork(stall)}`,
          fields,
        )
      : Effect.logWarning("server main thread stalled", fields)
  ).pipe(Effect.withSpan("mainThread.stall", { root: true, attributes: fields }));
};

const logMachinePause = (pauseMs: number, usedCpuMs: number) => {
  const fields = { pauseMs: rounded(pauseMs), cpuMs: rounded(usedCpuMs) };
  return Effect.logInfo("server was paused, the machine was asleep or overloaded", fields).pipe(
    Effect.withSpan("mainThread.machinePause", { root: true, attributes: fields }),
  );
};

const logSummary = (summary: Record<string, number>) =>
  Effect.logInfo("server main thread delay", summary).pipe(
    Effect.withSpan("mainThread.summary", { root: true, attributes: summary }),
  );

/** One reading of the gauge, to be called every `TICK_MS`. */
export function makeGaugeTick(input: {
  readonly activity: Pick<SpanActivity, "take">;
  readonly nowMs: () => number;
  readonly cpuMs: () => number;
  readonly log: (entry: Effect.Effect<void>) => void;
}): () => void {
  let tickAt = input.nowMs();
  let tickCpuMs = input.cpuMs();
  let summaryAt = tickAt;
  let summaryCpuMs = tickCpuMs;
  let stalls = 0;
  let stallLoggedAt = Number.NEGATIVE_INFINITY;
  let skipped = 0;
  let delays: Array<number> = [];

  return () => {
    const now = input.nowMs();
    const cpuMs = input.cpuMs();
    const elapsedMs = now - tickAt;
    const silence = input.activity.take();
    const delayMs = Math.max(0, elapsedMs - TICK_MS);
    const usedCpuMs = cpuMs - tickCpuMs;
    recentLoad = nextLoad(recentLoad, elapsedMs, delayMs);
    // A block that starts between ticks delays the next one by less than it lasted.
    // The span silence is closer, but only means a stall when the tick was late too.
    const stallMs = delayMs >= STALL_MS - TICK_MS ? Math.max(delayMs, silence.ms) : delayMs;
    if (wasMachinePaused(stallMs, usedCpuMs, silence)) {
      input.log(logMachinePause(stallMs, usedCpuMs));
    } else {
      delays.push(delayMs);
      if (stallMs >= STALL_MS) {
        stalls += 1;
        if (stallMs > FREEZE_MS || now - stallLoggedAt >= STALL_LOG_INTERVAL_MS) {
          const stall = {
            stallMs: rounded(stallMs),
            cpuMs: rounded(usedCpuMs),
            workBefore: describeSpan(silence.before),
            workAfter: describeSpan(silence.after),
          };
          input.log(logStall(stall, skipped));
          stallLoggedAt = now;
          skipped = 0;
        } else {
          skipped += 1;
        }
      }
    }
    if (now - summaryAt >= SUMMARY_MS) {
      const sorted = delays.sort((left, right) => left - right);
      const at = (share: number) =>
        rounded(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0);
      input.log(
        logSummary({
          p50Ms: at(0.5),
          p95Ms: at(0.95),
          p99Ms: at(0.99),
          maxMs: at(1),
          stalls,
          busyPercent: rounded(((cpuMs - summaryCpuMs) / (now - summaryAt)) * 100),
        }),
      );
      summaryAt = now;
      summaryCpuMs = cpuMs;
      stalls = 0;
      delays = [];
    }
    tickAt = now;
    tickCpuMs = cpuMs;
  };
}

/**
 * Starts the gauge for the current scope. It uses a plain timer rather than a fiber so
 * the reading does not include Effect's own queue, and so a tick costs microseconds.
 */
export const startMainThreadGauge = (
  activity: SpanActivity,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const tick = makeGaugeTick({
      activity,
      nowMs: () => performance.now(),
      cpuMs: readCpuMs,
      log: runFork,
    });
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const timer = setInterval(tick, TICK_MS);
        timer.unref();
        return timer;
      }),
      (timer) =>
        Effect.sync(() => {
          clearInterval(timer);
          recentLoad = 0;
        }),
    );
  });
