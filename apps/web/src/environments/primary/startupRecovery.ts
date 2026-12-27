import {
  isPrimaryEnvironmentRequestError,
  isTransientBootstrapError,
  requestSessionState,
} from "./auth";

const RETRY_EVERY_MS = 2_000;

/** A crash in the app is not a lost server, even when it looks like a failed fetch. */
function isLostServer(error: unknown): boolean {
  return isPrimaryEnvironmentRequestError(error) && isTransientBootstrapError(error);
}

/**
 * After startup gave up on an unreachable server, asks that server every two
 * seconds and runs `onAnswer` once it answers. Any answer counts, including a
 * refusal, because loading again shows what the server said. Does nothing for
 * any other error. Returns the cancel function, which stops the asking.
 */
export function recoverWhenServerAnswers(error: unknown, onAnswer: () => void): () => void {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ask = async () => {
    try {
      await requestSessionState();
    } catch (failure) {
      if (isLostServer(failure)) {
        if (!cancelled) timer = setTimeout(ask, RETRY_EVERY_MS);
        return;
      }
    }
    if (!cancelled) onAnswer();
  };
  if (isLostServer(error)) timer = setTimeout(ask, RETRY_EVERY_MS);
  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}
