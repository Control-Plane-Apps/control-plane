import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

/**
 * Whether this server is shutting down in the normal way. Set before anything is torn down,
 * so an interrupted call can tell a shutdown from a cancel.
 */
export class ServerShutdown extends Context.Reference<{ begun: boolean }>("cp/serverShutdown", {
  defaultValue: () => ({ begun: false }),
}) {}

/**
 * `Layer.launch` that sets `ServerShutdown` before it closes the layer. The layer runs in a
 * fiber of its own, because an interrupt during its build closes what is up at once.
 */
export const launchServer = <A, E, R>(layer: Layer.Layer<A, E, R>): Effect.Effect<never, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const shutdown = { begun: false };
      const running = yield* restore(Layer.launch(layer)).pipe(
        Effect.provideService(ServerShutdown, shutdown),
        Effect.forkChild,
      );
      return yield* restore(Fiber.join(running)).pipe(
        Effect.onExit(() => {
          shutdown.begun = true;
          return Fiber.interrupt(running);
        }),
      );
    }),
  );
