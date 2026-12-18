import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

export const MEMORY_SHORTAGE = "insufficient memory after pending demand";
export const CPU_SHORTAGE = "insufficient CPU after pending demand";
export const isCapacityShortage = (reason: string | null) =>
  reason === MEMORY_SHORTAGE || reason === CPU_SHORTAGE;

// The owner publishes unsafe on pressure and that decision can expire before
// its replacement arrives. Local releases cannot refresh either observation.
export const needsPublication = (reason: string | null) =>
  reason === "capacity controller: unsafe" || reason === "stale capacity decision";

export function capacityWake(reason: string | null): true | "publication" | undefined {
  if (isCapacityShortage(reason)) return true;
  if (needsPublication(reason)) return "publication";
  return undefined;
}

// A signal is a reason to re-evaluate, never a reservation. Capture it before
// the attempt so a release between refusal and parking cannot be missed.
export const makeCapacityPublications = Effect.gen(function* () {
  let changed = yield* Deferred.make<void>();
  let publication = yield* Deferred.make<void>();
  const listeners = new Set<Effect.Effect<void>>();
  const subscribe = (wake: Effect.Effect<void>) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        listeners.add(wake);
      }),
      () =>
        Effect.sync(() => {
          listeners.delete(wake);
        }),
    );
  const notify = Effect.gen(function* () {
    const next = yield* Deferred.make<void>();
    const previous = changed;
    changed = next;
    yield* Deferred.succeed(previous, undefined);
    // Listeners only enqueue a pass. Never run discovery on the dispatch fiber.
    yield* Effect.forEach([...listeners], (wake) => wake, { discard: true });
  });
  const published = Effect.gen(function* () {
    const next = yield* Deferred.make<void>();
    const previous = publication;
    publication = next;
    yield* Deferred.succeed(previous, undefined);
    yield* notify;
  });
  return { published, notify, subscribe, capture: () => ({ changed, publication }) };
});

export const CapacityPublications = Context.Reference<
  Effect.Success<typeof makeCapacityPublications> | undefined
>("t3/agentMachines/CapacityPublications", { defaultValue: () => undefined });

export const makeAdmissionRefill = Effect.gen(function* () {
  const { notify, subscribe, capture } =
    (yield* CapacityPublications) ?? (yield* makeCapacityPublications);
  const retry = <A, E, R>(
    attempt: Effect.Effect<A, E, R>,
    deferred: (error: E) => boolean | "publication",
  ): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      // Bound parking to one controller refresh window. Never time out or
      // interrupt a dispatch that may already have committed.
      const deadline = (yield* Clock.currentTimeNanos) + 6_000_000_000n;
      while (true) {
        const { changed, publication } = capture();
        const result = yield* attempt.pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false, error }) as const,
            onSuccess: (value) => ({ ok: true, value }) as const,
          }),
        );
        if (result.ok) return result.value;
        const wait = deferred(result.error);
        if (!wait) return yield* Effect.fail(result.error);
        // A linked host or external publisher cannot signal this process.
        // Only a live, interruptible caller waits for the next publication.
        const left = deadline - (yield* Clock.currentTimeNanos);
        if (left <= 0n) return yield* Effect.fail(result.error);
        const delay = Math.min(1000, Math.ceil(Number(left) / 1e6));
        yield* Deferred.await(wait === "publication" ? publication : changed).pipe(
          Effect.timeoutOption(delay),
        );
        if ((yield* Clock.currentTimeNanos) >= deadline) return yield* Effect.fail(result.error);
      }
    });
  const signals: { subscribe?: typeof subscribe } = { subscribe };
  return { notify, retry, ...signals };
});
