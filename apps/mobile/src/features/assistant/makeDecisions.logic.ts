// Fork-owned. Make decisions shows one open decision at a time; answering one
// brings up the next, and the deck closes after the last.

export interface DecisionDeckView<T> {
  /** The decision on screen, or null when none are left. */
  readonly current: T | null;
  /** 1-based place of the current decision in this session's run. */
  readonly position: number;
  readonly total: number;
}

/**
 * `answeredHere` counts decisions answered since the deck opened, so the
 * place reads "2 of 3" while the answered one waits on its coordinator.
 * Decisions already sent (by key) are skipped; so are ones passed over.
 */
export function decisionDeckView<T>(input: {
  readonly items: ReadonlyArray<T>;
  readonly keyOf: (item: T) => string;
  readonly done: ReadonlySet<string>;
  readonly answeredHere: number;
}): DecisionDeckView<T> {
  const remaining = input.items.filter((item) => !input.done.has(input.keyOf(item)));
  return {
    current: remaining[0] ?? null,
    position: input.answeredHere + 1,
    total: input.answeredHere + remaining.length,
  };
}
