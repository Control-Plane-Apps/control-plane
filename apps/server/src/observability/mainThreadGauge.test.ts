import { makeLocalFileTracer, SpanActivity, type TraceRecord } from "@cp/shared/observability";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Tracer from "effect/Tracer";

import { makeGaugeTick, nextLoad } from "./mainThreadGauge.ts";

/** The gauge on a hand-driven clock, with real spans and what it logged. */
const makeHarness = Effect.gen(function* () {
  let nowMs = 0;
  let cpuMs = 0;
  const activity = new SpanActivity(() => nowMs);
  const records: Array<TraceRecord> = [];
  const messages: Array<unknown> = [];
  const tracer = yield* makeLocalFileTracer({
    filePath: "unused",
    maxBytes: 1,
    maxFiles: 1,
    batchWindowMs: 1_000,
    activity,
    sink: {
      filePath: "unused",
      push: (record) => void records.push(record),
      flush: Effect.void,
      close: () => Effect.void,
    },
  });
  const logs: Array<Effect.Effect<void>> = [];
  const observed = <A>(effect: Effect.Effect<A>) =>
    effect.pipe(
      Effect.provideService(Tracer.Tracer, tracer),
      Effect.provide(Logger.layer([Logger.make(({ message }) => void messages.push(message))])),
    );
  const tick = makeGaugeTick({
    activity,
    nowMs: () => nowMs,
    cpuMs: () => cpuMs,
    log: (entry) => void logs.push(entry),
  });
  const lateTick = observed(
    Effect.suspend(() => {
      tick();
      return Effect.all(logs.splice(0), { discard: true });
    }),
  );
  const pass = (ms: number, cpu: number) => {
    nowMs += ms;
    cpuMs += cpu;
  };
  /** Statements hold the thread one after another, then the late tick. */
  const block = (lengths: ReadonlyArray<number>, cpu: number) =>
    observed(
      Effect.forEach(lengths, (ms) =>
        Effect.sync(() => pass(ms, cpu / lengths.length)).pipe(
          Effect.withSpan("sql.execute", {
            attributes: { "db.query.text": "SELECT *\n  FROM  big_table" },
          }),
        ),
      ).pipe(Effect.withSpan("some.sweep")),
    ).pipe(Effect.andThen(lateTick));
  /** A transaction whose BEGIN, statement and COMMIT take this long, then the late tick. */
  const transaction = (begin: number, statement: number, commit: number) =>
    observed(
      Effect.sync(() => pass(begin, 1)).pipe(
        Effect.andThen(Effect.sync(() => pass(statement, 1)).pipe(Effect.withSpan("sql.execute"))),
        Effect.andThen(Effect.sync(() => pass(commit, 1))),
        Effect.withSpan("sql.transaction"),
        Effect.withSpan("some.sweep"),
      ),
    ).pipe(Effect.andThen(lateTick));
  return {
    messages,
    transaction,
    named: (name: string) => records.filter((record) => record.name === name),
    /** An idle main thread. */
    idle: (ms: number) =>
      Effect.sync(() => pass(50, 0.1)).pipe(
        Effect.andThen(lateTick),
        Effect.repeat({ times: ms / 50 - 1 }),
      ),
    /** Time passes with nothing running, then the late tick. */
    pause: (ms: number, cpu: number) =>
      Effect.sync(() => pass(ms, cpu)).pipe(Effect.andThen(lateTick)),
    statement: (ms: number, cpu: number) => block([ms], cpu),
    block,
  };
});

const work = "some.sweep > sql.execute: SELECT * FROM big_table";

it.effect("names the statement that held the thread", () =>
  Effect.gen(function* () {
    const gauge = yield* makeHarness;
    yield* gauge.idle(500);
    yield* gauge.statement(400, 390);
    const [stall, ...more] = gauge.named("mainThread.stall");
    expect(more).toEqual([]);
    expect(stall?.attributes).toMatchObject({ stallMs: 400, workBefore: work, workAfter: work });
  }),
);

it.effect("warns about every freeze, and only counts shorter stalls that come too often", () =>
  Effect.gen(function* () {
    const gauge = yield* makeHarness;
    for (let count = 0; count < 5; count += 1) yield* gauge.statement(400, 390);
    expect(gauge.named("mainThread.stall")).toHaveLength(1);
    // Waiting on a slow disk uses little CPU and is still a freeze.
    yield* gauge.statement(3_250, 20);
    expect(gauge.messages.at(-1)).toEqual([
      `server froze for 3.3 s, likely in ${work}`,
      expect.objectContaining({ stallMs: 3_250, skipped: 4 }),
    ]);
    yield* gauge.statement(2_100, 2_000);
    expect(gauge.named("mainThread.stall")).toHaveLength(3);
  }),
);

it.effect("reports one freeze once, with its whole length", () =>
  Effect.gen(function* () {
    const gauge = yield* makeHarness;
    yield* gauge.idle(500);
    // Two statements in one go. No timer runs between them, so people see one freeze.
    yield* gauge.block([1_400, 1_600], 2_900);
    yield* gauge.idle(20_000);
    const stalls = gauge.named("mainThread.stall");
    expect(stalls).toHaveLength(1);
    expect(stalls[0]?.attributes["stallMs"]).toBeGreaterThanOrEqual(2_950);
    expect(stalls[0]?.attributes["stallMs"]).toBeLessThanOrEqual(3_000);
    expect(gauge.messages).toHaveLength(1);
  }),
);

it.effect("does not report machine sleep as a freeze", () =>
  Effect.gen(function* () {
    const gauge = yield* makeHarness;
    yield* gauge.statement(10, 10);
    yield* gauge.pause(8 * 60 * 60 * 1_000, 40);
    expect(gauge.named("mainThread.stall")).toEqual([]);
    expect(gauge.named("mainThread.machinePause")).toHaveLength(1);
    // The night does not count towards the usual delay either.
    expect(gauge.named("mainThread.summary")[0]?.attributes).toMatchObject({ stalls: 0 });
    // The same pause spent computing is this server's own.
    yield* gauge.pause(4_000, 3_900);
    expect(gauge.named("mainThread.stall")).toHaveLength(1);
  }),
);

it.effect.each([
  { part: "BEGIN", begin: 3_000, statement: 1, commit: 1 },
  { part: "a statement", begin: 1, statement: 3_000, commit: 1 },
  { part: "COMMIT", begin: 1, statement: 1, commit: 3_000 },
])("a slow disk during $part is a freeze, not machine sleep", ({ begin, statement, commit }) =>
  Effect.gen(function* () {
    const gauge = yield* makeHarness;
    yield* gauge.idle(500);
    yield* gauge.transaction(begin, statement, commit);
    expect(gauge.named("mainThread.machinePause")).toEqual([]);
    expect(gauge.named("mainThread.stall")).toHaveLength(1);
    expect(gauge.messages).toHaveLength(1);
    // Sleep right after a finished transaction is still sleep.
    yield* gauge.pause(60_000, 1);
    expect(gauge.named("mainThread.machinePause")).toHaveLength(1);
  }),
);

it("reads as busy after a freeze and calms down within half a minute", () => {
  let load = nextLoad(0, 3_000, 2_950);
  expect(load).toBeGreaterThan(0.2);
  for (let ms = 0; ms < 30_000; ms += 50) load = nextLoad(load, 50, 0);
  expect(load).toBeLessThan(0.05);
});
