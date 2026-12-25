import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

export interface SweepStart {
  /** How long after start the first sweep runs, and the slot every later sweep keeps to. */
  readonly offset?: Duration.Input;
}

/**
 * When each periodic sweep runs within its minute. They all read every thread, so
 * running them together makes requests wait behind the whole set. Branch discovery
 * goes first because the other two act on the links it saves.
 */
export const SWEEP_OFFSETS = {
  threadPullRequests: "0 seconds",
  databaseRetention: "10 seconds",
  pullRequestSync: "20 seconds",
  threadSettlement: "40 seconds",
} as const satisfies Record<string, Duration.Input>;

/**
 * Wait until the next slot, `anchorMs + n * intervalMs`. Missed slots are skipped, and a
 * sweep that ends close to its next slot takes the one after, so a slow machine always
 * gets at least half an interval of rest.
 */
export function nextSlotDelayMs(nowMs: number, anchorMs: number, intervalMs: number): number {
  const sinceSlot = (((nowMs - anchorMs) % intervalMs) + intervalMs) % intervalMs;
  const wait = intervalMs - sinceSlot;
  return wait < intervalMs / 2 ? wait + intervalMs : wait;
}

/**
 * Run `sweep` after `offset` and then once per interval on fixed slots. Waiting a fixed
 * time after each sweep instead would let the sweeps drift back into each other.
 */
export const repeatOnSlots = <E, R>(
  sweep: Effect.Effect<void, E, R>,
  options: SweepStart & { readonly interval: Duration.Input },
): Effect.Effect<never, E, R> =>
  Effect.gen(function* () {
    const intervalMs = Duration.toMillis(options.interval);
    const offsetMs = Duration.toMillis(options.offset ?? 0);
    const anchorMs = (yield* Clock.currentTimeMillis) + offsetMs;
    if (offsetMs > 0) yield* Effect.sleep(offsetMs);
    for (;;) {
      yield* sweep;
      yield* Effect.sleep(nextSlotDelayMs(yield* Clock.currentTimeMillis, anchorMs, intervalMs));
    }
  });
