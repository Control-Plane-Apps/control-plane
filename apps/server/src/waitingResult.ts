// The standalone launcher loads this too, so it imports nothing.

/**
 * A worker's result that waits for its manager and was never sent to it. It is
 * saved with its full text and can wait indefinitely, so it holds up no update.
 * One that may have reached a manager that is now closed only needs its
 * machine's answer, which can also come after an update.
 */
export const isWaitingResult = (
  threadId: string,
  send: { readonly messageId?: unknown; readonly baselineTurnId?: unknown },
  state?: unknown,
) =>
  typeof send.messageId === "string" &&
  send.messageId.startsWith(`cp-remote-send:${threadId}:result:`) &&
  (send.baselineTurnId === undefined || state === "settled" || state === "lost");
