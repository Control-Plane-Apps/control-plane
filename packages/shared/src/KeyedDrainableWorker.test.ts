import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { describe, expect } from "vite-plus/test";

import { makeKeyedDrainableWorker } from "./KeyedDrainableWorker.ts";

describe("makeKeyedDrainableWorker", () => {
  it.live("keeps each key in order while other keys proceed, and drains all of them", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const processed: string[] = [];
        const release = yield* Deferred.make<void>();
        const otherDone = yield* Deferred.make<void>();
        const worker = yield* makeKeyedDrainableWorker({
          key: (item: string) => item[0]!,
          process: (item) =>
            Effect.gen(function* () {
              if (item === "a1") yield* Deferred.await(release);
              processed.push(item);
              if (item === "b1") yield* Deferred.succeed(otherDone, undefined);
            }),
        });

        for (const item of ["a1", "a2", "b1", "a3"]) yield* worker.enqueue(item);
        yield* Deferred.await(otherDone);
        const drained = yield* Effect.forkChild(worker.drain);
        yield* Effect.yieldNow;
        expect(processed).toEqual(["b1"]);
        expect(drained.pollUnsafe()).toBeUndefined();

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(drained);
        expect(processed).toEqual(["b1", "a1", "a2", "a3"]);

        // An idle key starts again.
        yield* worker.enqueue("a4");
        yield* worker.drain;
        expect(processed.at(-1)).toBe("a4");
      }),
    ),
  );

  it.live("moves on after an item fails, dies or interrupts itself", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const processed: string[] = [];
        const outcomes: Record<string, Effect.Effect<void, string>> = {
          fail: Effect.fail("no"),
          die: Effect.die("no"),
          interrupt: Effect.interrupt,
        };
        const worker = yield* makeKeyedDrainableWorker({
          key: () => "same",
          process: (item: string) => outcomes[item] ?? Effect.sync(() => void processed.push(item)),
        });
        for (const item of ["fail", "die", "interrupt", "next"]) yield* worker.enqueue(item);
        yield* worker.drain;
        expect(processed).toEqual(["next"]);
      }),
    ),
  );
});
