// The standalone launcher loads this too, so it imports nothing.

/**
 * A worker's result that waits for its manager and was never sent to it. It is
 * saved with its full text and can wait indefinitely, so it holds up no update.
 */
export const isWaitingResult = (
  threadId: string,
  send: { readonly messageId?: unknown; readonly baselineTurnId?: unknown },
) =>
  typeof send.messageId === "string" &&
  send.messageId.startsWith(`cp-remote-send:${threadId}:result:`) &&
  send.baselineTurnId === undefined;
