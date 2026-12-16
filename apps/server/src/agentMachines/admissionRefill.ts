import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

export const MEMORY_SHORTAGE = "insufficient memory after pending demand";
export const CPU_SHORTAGE = "insufficient CPU after pending demand";
export const isCapacityShortage = (reason: string | null) =>
  reason === MEMORY_SHORTAGE || reason === CPU_SHORTAGE;

// A signal is a reason to re-evaluate, never a reservation. Capture it before
// the attempt so a release between refusal and parking cannot be missed.
export const makeAdmissionRefill = Effect.gen(function* () {
  let changed = yield* Deferred.make<void>();
  const notify = Effect.gen(function* () {
    const next = yield* Deferred.make<void>();
    const previous = changed;
    changed = next;
    yield* Deferred.succeed(previous, undefined);
  });
  const retry = <A, E, R>(
    attempt: Effect.Effect<A, E, R>,
    deferred: (error: E) => boolean,
  ): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      while (true) {
        const signal = changed;
        const result = yield* attempt.pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false, error }) as const,
            onSuccess: (value) => ({ ok: true, value }) as const,
          }),
        );
        if (result.ok) return result.value;
        if (!deferred(result.error)) return yield* Effect.fail(result.error);
        // A linked host or external publisher cannot signal this process.
        // Only a live, interruptible caller waits for the next publication.
        yield* Deferred.await(signal).pipe(Effect.timeoutOption("1 second"));
      }
    });
  return { notify, retry };
});
