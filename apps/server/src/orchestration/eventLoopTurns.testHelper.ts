import * as Effect from "effect/Effect";

/**
 * Counts work per turn of the event loop. Each turn is a chance for a waiting request to
 * be answered, so `most()` is how much of the counted work a request can wait behind.
 */
export const makeTurnCounter = Effect.acquireRelease(
  Effect.sync(() => {
    let thisTurn = 0;
    let most = 0;
    const nextTurn = () => {
      thisTurn = 0;
      immediate = setImmediate(nextTurn);
    };
    let immediate = setImmediate(nextTurn);
    return {
      count: Effect.sync(() => {
        thisTurn += 1;
        most = Math.max(most, thisTurn);
      }),
      most: () => most,
      stop: () => clearImmediate(immediate),
    };
  }),
  (counter) => Effect.sync(counter.stop),
);

/** The sweeps work on eight groups at a time, and a turn can hold the end of one batch too. */
export const MAX_PER_TURN = 16;
