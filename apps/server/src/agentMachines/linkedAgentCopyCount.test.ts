import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";

import { makeCopyCounter } from "./linkedAgentCopyCount.ts";
import { makeRecord, TEST_NOW } from "./testFixtures.ts";

it.effect("counts the copies a server on the file would have made, one line an hour", () =>
  Effect.gen(function* () {
    const lines: unknown[] = [];
    const logger = Logger.make(({ message }) => {
      lines.push(message);
    });
    yield* Effect.gen(function* () {
      const counter = makeCopyCounter("would-write");
      const a = makeRecord();
      const titled = { ...a, title: "Secret title" };
      const stopped = { ...titled, stoppingAt: TEST_NOW };
      // The first save of a run, and one that can wait.
      yield* counter.onFileSave([a], [titled], 100);
      yield* TestClock.adjust("2 minutes");
      // The one that waited, and one that cannot.
      yield* counter.onFileSave([titled], [stopped], 200);
      assert.deepEqual(lines, []);
      yield* TestClock.adjust("1 hour");
      yield* counter.onFileSave([stopped], [{ ...stopped, title: "Other" }], 300);
      yield* counter.report;
    }).pipe(Effect.provide(Logger.layer([logger])));
    assert.lengthOf(lines, 1);
    const [text, found] = lines[0] as [string, Record<string, unknown>];
    assert.include(text, "copies");
    assert.deepInclude(found, {
      made: "would-write",
      copies: 3,
      bytes: 500,
      reasons: {
        start: { copies: 1, bytes: 100 },
        minute: { copies: 1, bytes: 200 },
        stop: { copies: 1, bytes: 200 },
      },
    });
    assert.notInclude(JSON.stringify(found), "Secret");
  }),
);

it.effect("counts one copy a minute after a quiet time, not one for every save", () =>
  Effect.gen(function* () {
    const lines: unknown[] = [];
    const logger = Logger.make(({ message }) => {
      lines.push(message);
    });
    yield* Effect.gen(function* () {
      const counter = makeCopyCounter("would-write");
      let agent = makeRecord();
      const save = (title: string) => {
        const before = agent;
        agent = { ...agent, title };
        return counter.onFileSave([before], [agent], 100);
      };
      yield* save("first");
      yield* save("waits");
      yield* TestClock.adjust("30 minutes");
      for (let second = 0; second < 25; second++) {
        yield* save(`${second}`);
        yield* TestClock.adjust("1 second");
      }
      yield* counter.report;
    }).pipe(Effect.provide(Logger.layer([logger])));
    const [, found] = lines[0] as [string, Record<string, unknown>];
    assert.deepInclude(found, {
      reasons: { start: { copies: 1, bytes: 100 }, minute: { copies: 1, bytes: 100 } },
    });
  }),
);
