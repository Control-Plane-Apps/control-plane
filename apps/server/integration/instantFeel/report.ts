/** Turns the samples of a run into numbers and verdicts, and names the work inside each stall. */
import type { CpuProfile } from "./profile.ts";

export const REQUEST_LIMIT_MS = 100;
export const STALL_LIMIT_MS = 250;

export interface Sample {
  readonly type: string;
  /** Whether a person's app waits for it. Only those are judged. */
  readonly isClient: boolean;
  readonly ms: number;
  readonly error: string | null;
}

/** One late tick of the server's main thread, from serverPreload.ts. */
export interface LateTick {
  readonly lateMs: number;
  /** CPU time of the whole process meanwhile. Far less than `lateMs` means a busy machine. */
  readonly cpuMs: number;
  /** On the clock of the CPU profile. */
  readonly endUs: number;
  /** On the server's clock, as in its trace. */
  readonly endMs: number;
}

export interface Latency {
  readonly count: number;
  readonly failed: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
}

export interface TraceSpan {
  readonly name: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly sql: string | null;
}

export interface Stall {
  readonly ms: number;
  readonly cpuMs: number;
  /** Seconds into the measured time. */
  readonly atSeconds: number;
  /** Statements and spans that ran wholly inside it, the longest in total first. */
  readonly spans: ReadonlyArray<{
    readonly name: string;
    readonly count: number;
    readonly ms: number;
  }>;
  /** Where the CPU was, from the profile. Empty without one. */
  readonly cpu: ReadonlyArray<{ readonly work: string; readonly percent: number }>;
}

/** Reads what a run needs from the server's trace files. */
export function readSpans(lines: Iterable<string>): ReadonlyArray<TraceSpan> {
  const spans: Array<TraceSpan> = [];
  for (const line of lines) {
    // The last line of a file that is still being written may be cut off.
    if (!line.endsWith("}")) continue;
    const record = JSON.parse(line) as {
      name: string;
      startTimeUnixNano: string;
      durationMs: number;
      attributes: Record<string, unknown>;
    };
    const startMs = Number(record.startTimeUnixNano) / 1e6;
    const sql = record.attributes["db.query.text"];
    spans.push({
      name: record.name,
      startMs,
      endMs: startMs + record.durationMs,
      sql: typeof sql === "string" ? sql.replace(/\s+/g, " ").trim().slice(0, 160) : null,
    });
  }
  return spans;
}

/** How one number varied between runs. */
export const spread = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((a, b) => a - b);
  return {
    min: percentile(sorted, 0),
    median: percentile(sorted, 0.5),
    max: percentile(sorted, 1),
  };
};

const rounded = (value: number) => Math.round(value * 10) / 10;

/** The nearest-rank percentile of sorted values. */
export const percentile = (sorted: ReadonlyArray<number>, share: number): number =>
  sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)] ?? 0;

/** A failed request counts with the time it took to fail, and is counted on its own as well. */
export function latency(samples: ReadonlyArray<Sample>): Latency {
  const sorted = samples.map((sample) => sample.ms).sort((a, b) => a - b);
  return {
    count: sorted.length,
    failed: samples.filter((sample) => sample.error !== null).length,
    p50: rounded(percentile(sorted, 0.5)),
    p95: rounded(percentile(sorted, 0.95)),
    p99: rounded(percentile(sorted, 0.99)),
    max: rounded(percentile(sorted, 1)),
  };
}

export const latencyByType = (samples: ReadonlyArray<Sample>): Record<string, Latency> =>
  Object.fromEntries(
    [...Map.groupBy(samples, (sample) => sample.type)]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([type, group]) => [type, latency(group)]),
  );

/** The time each kind of work had the CPU in a part of the profile, named by its stack. */
export function cpuWork(profile: CpuProfile, startUs: number, endUs: number, most = 6) {
  const totals = new Map<string, number>();
  let total = 0;
  for (const sample of profile.samplesBetween(startUs, endUs)) {
    totals.set(sample.work, (totals.get(sample.work) ?? 0) + sample.us);
    total += sample.us;
  }
  return [...totals]
    .sort(([, a], [, b]) => b - a)
    .slice(0, most)
    .map(([work, us]) => ({ work, percent: Math.round((us / total) * 100) }));
}

export function describeStalls(input: {
  readonly ticks: ReadonlyArray<LateTick>;
  readonly startMs: number;
  readonly endMs: number;
  readonly spans: ReadonlyArray<TraceSpan>;
  readonly profile: CpuProfile | null;
}): ReadonlyArray<Stall> {
  return input.ticks
    .filter((tick) => tick.endMs >= input.startMs && tick.endMs - tick.lateMs <= input.endMs)
    .filter((tick) => tick.lateMs > STALL_LIMIT_MS)
    .map((tick) => {
      const startMs = tick.endMs - tick.lateMs;
      // A span that began before or ended after the stall was mostly waiting for it to pass.
      const inside = Map.groupBy(
        input.spans.filter((span) => span.startMs >= startMs && span.endMs <= tick.endMs),
        (span) => (span.sql === null ? span.name : `${span.name}: ${span.sql}`),
      );
      return {
        ms: rounded(tick.lateMs),
        cpuMs: rounded(tick.cpuMs),
        atSeconds: rounded((startMs - input.startMs) / 1_000),
        spans: [...inside]
          .map(([name, spans]) => ({
            name,
            count: spans.length,
            ms: rounded(spans.reduce((total, span) => total + span.endMs - span.startMs, 0)),
          }))
          .sort((a, b) => b.ms - a.ms)
          .slice(0, 6),
        cpu:
          input.profile === null
            ? []
            : cpuWork(input.profile, tick.endUs - tick.lateMs * 1_000, tick.endUs),
      };
    });
}

export interface Verdicts {
  readonly requests: { readonly pass: boolean; readonly slow: ReadonlyArray<string> };
  readonly stalls: { readonly pass: boolean; readonly count: number; readonly longestMs: number };
}

/**
 * The two targets. Every kind of client request must meet the first by itself: the many small
 * ones would otherwise hide a slow one. A failed request fails it too.
 */
export function judge(
  clientRequests: Readonly<Record<string, Latency>>,
  stalls: ReadonlyArray<Pick<Stall, "ms">>,
): Verdicts {
  const slow = Object.entries(clientRequests)
    .filter(([, value]) => value.p95 >= REQUEST_LIMIT_MS || value.failed > 0)
    .map(([type]) => type);
  return {
    requests: { pass: Object.keys(clientRequests).length > 0 && slow.length === 0, slow },
    stalls: {
      pass: stalls.length === 0,
      count: stalls.length,
      longestMs: Math.max(0, ...stalls.map((stall) => stall.ms)),
    },
  };
}
