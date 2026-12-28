/** How long a request may stay silent before the same question is asked again. */
const NO_ANSWER_MS = 10_000;
const LONGEST_REPEAT_MS = 60_000;
const REPEAT_STEP_MS = 2_000;
/** How long a request that is no longer needed may still be answered. */
const LEFTOVER_MS = 5_000;

export interface AskOptions {
  /** Gives the request up after this long. Unset means wait for as long as it takes. */
  readonly limitMs?: number;
  readonly signal: AbortSignal;
}

/**
 * Asks a server something, and asks again when no answer comes. The first
 * request stays open, so its answer counts however late it is. Repeats go out
 * one at a time beside it, because a browser opens only a few connections to
 * one server. Each repeat may take longer than the one before, so a server
 * that is only slow still gets to answer.
 *
 * Silence never fails the question. It fails only with a refusal, or with the
 * first request's own error once nothing is open any more. A request left open
 * after that ends a few seconds later, to give its connection back.
 */
export function askAgainWhenSilent<T>(question: {
  /** Sends one request. */
  readonly ask: (options: AskOptions) => Promise<T>;
  /** Whether the server said no, as an answer or as an error. */
  readonly isRefusal: (outcome: PromiseSettledResult<T>) => boolean;
  /** A request still open after the question was accepted or cancelled was refused. */
  readonly onLateRefusal?: () => void;
  /** Cancels the question, so nothing more is sent. */
  readonly signal?: AbortSignal;
}): Promise<T> {
  return new Promise((resolve, reject) => {
    // `settled` still listens for a late refusal. After `refused` there is nothing to add.
    let state: "asking" | "settled" | "refused" = "asking";
    let open = 0;
    let limitMs = NO_ANSWER_MS;
    let firstError: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const requests = new AbortController();

    const finish = (as: "settled" | "refused") => {
      state = as;
      clearTimeout(timer);
      if (open > 0) setTimeout(() => requests.abort(), LEFTOVER_MS);
    };
    const receive = (outcome: PromiseSettledResult<T>, isFirst: boolean) => {
      open -= 1;
      const refused = question.isRefusal(outcome);
      if (state !== "asking") {
        if (state === "settled" && refused) question.onLateRefusal?.();
        return;
      }
      if (outcome.status === "fulfilled") {
        finish(refused ? "refused" : "settled");
        resolve(outcome.value);
        return;
      }
      if (isFirst) firstError = outcome.reason;
      if (refused || open === 0) {
        finish(refused ? "refused" : "settled");
        reject(refused ? outcome.reason : firstError);
        return;
      }
      if (!isFirst) timer = setTimeout(repeat, REPEAT_STEP_MS);
    };
    const send = (limit?: { readonly limitMs: number }) => {
      open += 1;
      question.ask({ ...limit, signal: requests.signal }).then(
        (value) => receive({ status: "fulfilled", value }, limit === undefined),
        (reason: unknown) => receive({ status: "rejected", reason }, limit === undefined),
      );
    };
    const repeat = () => {
      send({ limitMs });
      limitMs = Math.min(limitMs * 2, LONGEST_REPEAT_MS);
    };

    question.signal?.addEventListener("abort", () => {
      if (state !== "asking") return;
      finish("settled");
      reject(question.signal?.reason);
    });
    send();
    timer = setTimeout(repeat, NO_ANSWER_MS);
  });
}
