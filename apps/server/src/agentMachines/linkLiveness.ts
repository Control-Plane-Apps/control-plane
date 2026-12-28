/**
 * Whether a linked machine is up, judged from consecutive peer calls rather
 * than the last one. A peer call times out on this machine's wall clock, so a
 * stalled local event loop (a long SQLite write, a sync spawn, a big decode)
 * makes a healthy peer look slow. After such a stall Node runs the expired
 * timeout timer before it reads the response that already arrived, so the
 * timeout is certain. Those timeouts say nothing about the peer. The same
 * holds when libuv's thread pool is saturated: the loop stays responsive, but
 * DNS lookups, file reads and the token read queue behind the busy threads.
 *
 * @module linkLiveness
 */
// @effect-diagnostics nodeBuiltinImport:off - probes libuv's thread pool directly.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as NodeFS from "node:fs";

/** Consecutive real misses before a machine counts as down. */
export const MISSES_TO_DOWN = 3;
/** Consecutive answers before a down machine counts as up again. */
export const ANSWERS_TO_UP = 2;
/** Local stall during a timed-out call that makes the timeout inconclusive. */
export const LOCAL_STALL_INCONCLUSIVE_MS = 1_000;
/** The same where a poll waits twice as long, so a home that lags a little still notices silence. */
export const POLL_STALL_INCONCLUSIVE_MS = 2_000;
/**
 * Concurrent calls fail together in one network blip. Misses closer than this
 * to the last counted miss are the same event, so three misses span real time.
 */
export const MISS_SPACING_MS = 2_000;

export interface LinkLiveness {
  readonly down: boolean;
  readonly misses: number;
  readonly answers: number;
  /** When the last counted miss happened, in epoch milliseconds. */
  readonly lastMissAtMs?: number;
}

export const LINK_UP: LinkLiveness = { down: false, misses: 0, answers: 0 };

/**
 * `answered`: the peer replied. `missed`: no reply that is the peer's fault.
 * `inconclusive`: this machine was too stalled to tell; nothing changes.
 */
export type LinkObservation = "answered" | "missed" | "inconclusive";

export function observeLink(
  state: LinkLiveness,
  observation: LinkObservation,
  nowMs: number,
): LinkLiveness {
  switch (observation) {
    case "inconclusive":
      return state;
    case "answered": {
      if (!state.down) return LINK_UP;
      const answers = state.answers + 1;
      return answers >= ANSWERS_TO_UP ? LINK_UP : { down: true, misses: 0, answers };
    }
    case "missed": {
      if (state.lastMissAtMs !== undefined && nowMs - state.lastMissAtMs < MISS_SPACING_MS)
        return state;
      const misses = state.misses + 1;
      return {
        down: state.down || misses >= MISSES_TO_DOWN,
        misses,
        answers: 0,
        lastMissAtMs: nowMs,
      };
    }
  }
}

/** A failed call's observation: a timeout while this machine stalled is not the peer's miss. */
export function classifyMiss(
  kind: string,
  localStallMs: number,
  inconclusiveMs = LOCAL_STALL_INCONCLUSIVE_MS,
): LinkObservation {
  return kind === "timeout" && localStallMs >= inconclusiveMs ? "inconclusive" : "missed";
}

const SAMPLE_PERIOD_MS = 100;
/** A thread pool probe slower than this is lag; a free pool answers in well under 1 ms. */
const POOL_PROBE_BASELINE_MS = 50;

/**
 * Starts measuring how late this process runs, for as long as the current scope
 * is open, and returns the reader: total time, in ms since the start, that event
 * loop ticks fired late plus thread pool probes waited. Subtract two readings to
 * get the stall during an operation. A tick due now and a probe still waiting
 * count too, so a reading taken right after a stall includes it.
 *
 * Both samplers sleep on the real clock even under a test clock: they measure
 * this host, not virtual time. Closing the scope interrupts them.
 */
export const startLocalStallMeter: Effect.Effect<() => number, never, Scope.Scope> = Effect.gen(
  function* () {
    let lastTickAt = performance.now();
    let stalledMs = 0;
    let poolLagMs = 0;
    let poolProbeStartedAt: number | undefined;

    const sampleLoop = Effect.sleep(SAMPLE_PERIOD_MS).pipe(
      Effect.andThen(
        Effect.sync(() => {
          const at = performance.now();
          stalledMs += Math.max(0, at - lastTickAt - SAMPLE_PERIOD_MS);
          lastTickAt = at;
        }),
      ),
      Effect.forever,
    );

    // One fs.stat at a time through the thread pool; its wait beyond the baseline is lag.
    const probeLoop = Effect.gen(function* () {
      const startedAt = performance.now();
      poolProbeStartedAt = startedAt;
      yield* Effect.callback<void>((resume) => {
        NodeFS.stat("/", () => resume(Effect.void));
      });
      poolLagMs += Math.max(0, performance.now() - startedAt - POOL_PROBE_BASELINE_MS);
      poolProbeStartedAt = undefined;
      yield* Effect.sleep(SAMPLE_PERIOD_MS);
    }).pipe(Effect.forever);

    const onRealClock = Effect.provideService(Clock.Clock, Clock.Clock.defaultValue());
    yield* Effect.forkScoped(onRealClock(sampleLoop));
    yield* Effect.forkScoped(onRealClock(probeLoop));

    return () => {
      const now = performance.now();
      const pending = poolProbeStartedAt === undefined ? 0 : now - poolProbeStartedAt;
      return (
        stalledMs +
        Math.max(0, now - lastTickAt - SAMPLE_PERIOD_MS) +
        poolLagMs +
        Math.max(0, pending - POOL_PROBE_BASELINE_MS)
      );
    };
  },
);

/**
 * The stall meter peer calls read. Unset, the reader starts its own meter for
 * its lifetime; tests set it to simulate a slow home.
 */
export const LocalStallMeter = Context.Reference<(() => number) | undefined>(
  "cp/agentMachines/LocalStallMeter",
  { defaultValue: () => undefined },
);
