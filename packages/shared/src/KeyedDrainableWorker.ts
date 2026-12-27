/**
 * KeyedDrainableWorker - A `DrainableWorker` with an independent queue per key.
 *
 * Items with the same key run one at a time in enqueue order. Items with
 * different keys never wait for each other, so work that hangs or ends its own
 * effect only affects its key. `drain` covers every key.
 *
 * @module KeyedDrainableWorker
 */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as TxRef from "effect/TxRef";

import type { DrainableWorker } from "./DrainableWorker.ts";

/**
 * Create a worker that processes each key's items in order in the current scope.
 *
 * An item that fails, dies or interrupts itself is logged and its key moves on
 * to the next item. Closing the scope interrupts every key.
 */
export const makeKeyedDrainableWorker = <A, K, E, R>(options: {
  readonly key: (item: A) => K;
  readonly process: (item: A) => Effect.Effect<void, E, R>;
}): Effect.Effect<DrainableWorker<A>, never, Scope.Scope | R> =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<R>();
    const outstanding = yield* TxRef.make(0);
    // A key is present exactly while a fiber owns its queue.
    const queues = new Map<K, Array<A>>();

    const run = (key: K, queue: Array<A>) =>
      Effect.gen(function* () {
        while (queue.length > 0) {
          yield* options.process(queue.shift()!).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("keyed worker item did not complete", {
                cause: Cause.pretty(cause),
              }),
            ),
            Effect.ensuring(TxRef.update(outstanding, (n) => n - 1)),
          );
        }
        // Same synchronous step as the length check, so no enqueue can be missed.
        queues.delete(key);
      }).pipe(
        // The first enqueue of a key must not lend its span to later items.
        Effect.updateContext<never, R>(() => context),
      );

    const enqueue: DrainableWorker<A>["enqueue"] = (item) =>
      TxRef.update(outstanding, (n) => n + 1).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const key = options.key(item);
            const active = queues.get(key);
            if (active) {
              active.push(item);
              return Effect.void;
            }
            const queue = [item];
            queues.set(key, queue);
            return run(key, queue).pipe(Effect.forkIn(scope), Effect.asVoid);
          }),
        ),
        Effect.uninterruptible,
      );

    const drain: DrainableWorker<A>["drain"] = TxRef.get(outstanding).pipe(
      Effect.tap((n) => (n > 0 ? Effect.txRetry : Effect.void)),
      Effect.tx,
    );

    return { enqueue, drain } satisfies DrainableWorker<A>;
  });
