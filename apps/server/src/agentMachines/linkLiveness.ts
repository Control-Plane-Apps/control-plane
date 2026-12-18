/**
 * Whether a linked machine is up, judged from consecutive peer calls rather
 * than the last one. A peer call times out on this machine's wall clock, so a
 * stalled local event loop (a long SQLite write, a sync spawn, a big decode)
 * makes a healthy peer look slow. After such a stall Node runs the expired
 * timeout timer before it reads the response that already arrived, so the
 * timeout is certain. Those timeouts say nothing about the peer.
 *
 * @module linkLiveness
 */
import * as Context from "effect/Context";

/** Consecutive real misses before a machine counts as down. */
export const MISSES_TO_DOWN = 3;
/** Consecutive answers before a down machine counts as up again. */
export const ANSWERS_TO_UP = 2;
/** Local event-loop stall during a timed-out call that makes the timeout inconclusive. */
export const LOCAL_STALL_INCONCLUSIVE_MS = 1_000;

export interface LinkLiveness {
  readonly down: boolean;
  readonly misses: number;
  readonly answers: number;
}

export const LINK_UP: LinkLiveness = { down: false, misses: 0, answers: 0 };

/**
 * `answered`: the peer replied. `missed`: no reply that is the peer's fault.
 * `inconclusive`: this machine was too stalled to tell; nothing changes.
 */
export type LinkObservation = "answered" | "missed" | "inconclusive";

export function observeLink(state: LinkLiveness, observation: LinkObservation): LinkLiveness {
  switch (observation) {
    case "inconclusive":
      return state;
    case "answered": {
      if (!state.down) return LINK_UP;
      const answers = state.answers + 1;
      return answers >= ANSWERS_TO_UP ? LINK_UP : { down: true, misses: 0, answers };
    }
    case "missed": {
      const misses = state.misses + 1;
      return { down: state.down || misses >= MISSES_TO_DOWN, misses, answers: 0 };
    }
  }
}

/** A failed call's observation: a timeout while this machine stalled is not the peer's miss. */
export function classifyMiss(kind: string, localStallMs: number): LinkObservation {
  return kind === "timeout" && localStallMs >= LOCAL_STALL_INCONCLUSIVE_MS
    ? "inconclusive"
    : "missed";
}

const SAMPLE_PERIOD_MS = 100;
let lastTickAt = 0;
let stalledMs = 0;
let sampler: ReturnType<typeof setInterval> | undefined;

/**
 * Total time this process's event loop has run late, in ms, since the first
 * call. Subtract two readings to get the stall during an operation. A tick
 * that is due now but has not run yet counts too, so a reading taken right
 * after a long block already includes it.
 */
export function localStallMs(): number {
  const now = performance.now();
  if (sampler === undefined) {
    lastTickAt = now;
    sampler = setInterval(() => {
      const at = performance.now();
      stalledMs += Math.max(0, at - lastTickAt - SAMPLE_PERIOD_MS);
      lastTickAt = at;
    }, SAMPLE_PERIOD_MS);
    sampler.unref?.();
  }
  return stalledMs + Math.max(0, now - lastTickAt - SAMPLE_PERIOD_MS);
}

/** The stall meter peer calls read; tests replace it to simulate a slow home. */
export const LocalStallMeter = Context.Reference<() => number>("t3/agentMachines/LocalStallMeter", {
  defaultValue: () => localStallMs,
});
