import { fetchSessionState, isTransientBootstrapError } from "./auth";

/**
 * After startup gave up on an unreachable server, waits for that server to
 * answer again and then runs `onAnswer` once. Any answer counts, including a
 * refusal, because loading again shows what the server said. Does nothing for
 * an error that another attempt would not change. Returns the cancel function.
 */
export function recoverWhenServerAnswers(error: unknown, onAnswer: () => void): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  const wait = async () => {
    while (!signal.aborted) {
      try {
        // Retries on its own for a while, so this loop never spins.
        await fetchSessionState();
      } catch (failure) {
        if (isTransientBootstrapError(failure)) continue;
      }
      if (!signal.aborted) onAnswer();
      return;
    }
  };
  if (isTransientBootstrapError(error)) void wait();
  return () => controller.abort();
}
