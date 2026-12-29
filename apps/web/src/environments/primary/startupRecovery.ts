import {
  askSessionState,
  isPrimaryEnvironmentRequestError,
  isTransientBootstrapError,
  lateStartupRefusalReporter,
} from "./auth";

const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 5_000;
const MOST_RESTARTS = 3;

/** Automatic restarts since this page loaded. Never reset, so they cannot loop. */
let restarts = 0;

/** A crash in the app is not a lost server, even when it looks like a failed fetch. */
function isLostServer(error: unknown): boolean {
  return isPrimaryEnvironmentRequestError(error) && isTransientBootstrapError(error);
}

/**
 * After startup gave up on an unreachable server, asks that server again, up to
 * five seconds apart, and runs `onAnswer` once it answers. A request that stays
 * silent is repeated beside the open one, see `askAgainWhenSilent`. Any answer
 * counts, including a refusal, because loading again shows what the server said.
 * Does nothing for any other error, or once it restarted startup three times.
 * The error page keeps its buttons. Returns the cancel function, which stops the
 * asking.
 */
export function recoverWhenServerAnswers(error: unknown, onAnswer: () => void): () => void {
  const cancel = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wait = FIRST_WAIT_MS;
  const askLater = () => {
    timer = setTimeout(ask, wait);
    wait = Math.min(wait * 2, LONGEST_WAIT_MS);
  };
  const ask = async () => {
    try {
      await askSessionState({
        onLateRefusal: lateStartupRefusalReporter(),
        signal: cancel.signal,
      });
    } catch (failure) {
      if (isLostServer(failure)) {
        if (!cancel.signal.aborted) askLater();
        return;
      }
    }
    if (cancel.signal.aborted) return;
    restarts += 1;
    onAnswer();
  };
  if (isLostServer(error) && restarts < MOST_RESTARTS) askLater();
  return () => {
    cancel.abort();
    clearTimeout(timer);
  };
}

export function __resetStartupRecoveryForTests(): void {
  restarts = 0;
}
