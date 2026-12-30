import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import { launchServer, ServerShutdown } from "./serverShutdown.ts";

for (const phase of ["while it starts", "once it is up"] as const)
  it.effect(`a shutdown ${phase} is known before any part of the server closes`, () =>
    Effect.gen(function* () {
      const up = yield* Deferred.make<void>();
      const seen: string[] = [];
      const layer = Layer.effectDiscard(
        Effect.gen(function* () {
          const shutdown = yield* ServerShutdown;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => seen.push(`closed: ${shutdown.begun}`)),
          );
          // As a request that is running when the server stops.
          yield* Effect.forkScoped(
            Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => seen.push(`interrupted: ${shutdown.begun}`)),
              ),
            ),
            { startImmediately: true },
          );
          yield* Deferred.succeed(up, undefined);
          if (phase === "while it starts") return yield* Effect.never;
        }),
      );
      const running = yield* Effect.forkChild(launchServer(layer));
      yield* Deferred.await(up);
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      expect(seen).toEqual([]);
      yield* Fiber.interrupt(running);
      expect(seen).toEqual(["interrupted: true", "closed: true"]);
    }),
  );

it.effect("a server that cannot start fails with its own error", () =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(
      launchServer(Layer.effectDiscard(Effect.fail("port in use" as const))),
    );
    expect(exit).toEqual(Exit.fail("port in use"));
  }),
);
