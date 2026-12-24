import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

/** Runs effects that share a key one at a time. Keys are forgotten once unused. */
export const makeKeyedLease = () => {
  const leases = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();
  return <A, E, R>(key: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const lease = leases.get(key) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
      leases.set(key, lease);
      lease.users++;
      return lease.semaphore.withPermit(effect).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            lease.users--;
            if (lease.users === 0) leases.delete(key);
          }),
        ),
      );
    });
};

/** Coordinates checkout removal and startup across threads using the same resolved cwd. */
export const withWorkspaceLease = makeKeyedLease();
