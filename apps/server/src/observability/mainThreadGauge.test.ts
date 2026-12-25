import { makeLocalFileTracer, SpanActivity, type TraceRecord } from "@cp/shared/observability";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";

import { startMainThreadGauge } from "./mainThreadGauge.ts";

const block = (ms: number) =>
  Effect.sync(() => {
    const until = performance.now() + ms;
    while (performance.now() < until) {
      // Hold the thread, as a long synchronous SQLite call would.
    }
  });

const withGauge = <A, E>(work: (records: Array<TraceRecord>) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const records: Array<TraceRecord> = [];
    const activity = new SpanActivity();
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
    return yield* startMainThreadGauge(activity).pipe(
      Effect.andThen(Effect.sleep(120)),
      Effect.andThen(work(records)),
      Effect.provideService(Tracer.Tracer, tracer),
    );
  });

const stallsIn = (records: ReadonlyArray<TraceRecord>) =>
  records.filter((record) => record.name === "mainThread.stall");

it.live("logs a stall with the span that held the thread, not the ones that waited", () =>
  withGauge((records) =>
    Effect.gen(function* () {
      const waiting = Effect.sleep(20).pipe(Effect.withSpan("waiting.request"));
      const blocker = Effect.sleep(5).pipe(
        Effect.andThen(
          block(400).pipe(
            Effect.withSpan("sql.execute", {
              attributes: { "db.query.text": "SELECT *\n  FROM  big_table" },
            }),
          ),
        ),
        Effect.withSpan("some.sweep"),
      );
      yield* Effect.all([waiting, blocker], { concurrency: "unbounded" });
      yield* Effect.sleep(120);

      const stalls = stallsIn(records);
      expect(stalls).toHaveLength(1);
      const attributes = stalls[0]!.attributes;
      const work = "some.sweep > sql.execute: SELECT * FROM big_table";
      expect(attributes).toMatchObject({ workBefore: work, workAfter: work });
      expect(attributes.stallMs).toBeGreaterThanOrEqual(395);
    }),
  ),
);

it.live("stays quiet while work only waits", () =>
  withGauge((records) =>
    Effect.gen(function* () {
      yield* Effect.sleep(600).pipe(Effect.withSpan("slow.request"));
      expect(stallsIn(records)).toHaveLength(0);
    }),
  ),
);
