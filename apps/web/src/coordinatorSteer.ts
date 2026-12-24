import type { OrchestrationLatestTurn, OrchestrationThreadActivity } from "@cp/contracts";

import type { QueuedComposerMessage } from "./queuedMessageStore";

/**
 * Whether a message goes straight into a coordinator's running turn instead of
 * waiting in the composer queue. Agent results waiting on the turn start the
 * moment it ends, ahead of anything still queued here. Claude reads a message
 * sent into the turn at its next step.
 *
 * Only plain text goes in, so an unread message can always be put back. A
 * changed model or mode waits, because applying it restarts the session.
 */
export function sendsIntoCoordinatorTurn(input: {
  coordinator: boolean;
  running: boolean;
  providerName: string | null | undefined;
  queuedCount: number;
  blockedByRequest: boolean;
  plainText: boolean;
  answersStatus: boolean;
  settingsChanged: boolean;
}) {
  return (
    input.coordinator &&
    input.running &&
    input.providerName === "claudeAgent" &&
    input.queuedCount === 0 &&
    !input.blockedByRequest &&
    input.plainText &&
    !input.answersStatus &&
    !input.settingsChanged
  );
}

// Messages sent into a running turn that Claude may not have read yet. In
// memory only, like the queue they would otherwise have waited in.
const unreadByThreadKey = new Map<string, QueuedComposerMessage[]>();

export function trackSteer(threadKey: string, message: QueuedComposerMessage) {
  unreadByThreadKey.set(threadKey, [...(unreadByThreadKey.get(threadKey) ?? []), message]);
}

export function forgetSteer(threadKey: string, id: string) {
  const rest = (unreadByThreadKey.get(threadKey) ?? []).filter((message) => message.id !== id);
  if (rest.length > 0) unreadByThreadKey.set(threadKey, rest);
  else unreadByThreadKey.delete(threadKey);
}

export interface SteeredThread {
  readonly latestTurn: Pick<OrchestrationLatestTurn, "turnId" | "state" | "requestedAt"> | null;
  readonly activities: readonly Pick<
    OrchestrationThreadActivity,
    "kind" | "turnId" | "createdAt" | "payload"
  >[];
  readonly messages: readonly {
    readonly id: string;
    readonly role: string;
    readonly text: string;
    readonly turnId?: string | null | undefined;
    readonly createdAt: string;
  }[];
}

// A tool that ends just as the message arrives may hand back its result without it.
const HANDOVER_MS = 500;

/**
 * What became of a message sent into a turn. Claude does not report reading
 * it, so "read" needs the turn to have written something after a tool that
 * ended with the message already waiting. Null means it is still open.
 */
export function steerOutcome(thread: SteeredThread, id: string): "read" | "unread" | null {
  const accepted = thread.activities.find(
    ({ kind, payload }) =>
      kind === "provider.user-steer.accepted" &&
      (payload as { requestId?: unknown } | null)?.requestId === id,
  );
  if (!accepted) {
    // The turn can end while the message is on its way. It then starts the next one.
    const sent = thread.messages.find((message) => message.id === id);
    return sent &&
      thread.latestTurn &&
      Date.parse(thread.latestTurn.requestedAt) >= Date.parse(sent.createdAt)
      ? "read"
      : null;
  }
  const { turnId } = accepted;
  const waitingSince = Date.parse(accepted.createdAt) + HANDOVER_MS;
  const boundary = Math.min(
    ...thread.activities
      .filter((activity) => {
        const payload = activity.payload as Record<string, unknown> | null;
        return (
          activity.kind === "tool.completed" &&
          activity.turnId === turnId &&
          !payload?.agentId &&
          !payload?.parentToolUseId
        );
      })
      .map((activity) => Date.parse(activity.createdAt))
      .filter((endedAt) => endedAt >= waitingSince),
  );
  if (
    thread.messages.some(
      (message) =>
        message.role === "assistant" &&
        message.turnId === turnId &&
        message.text.trim().length > 0 &&
        Date.parse(message.createdAt) > boundary,
    )
  )
    return "read";
  if (!thread.latestTurn) return null;
  // A newer turn hides how this one ended, for example when the thread was not
  // open. Offer the text back rather than lose it.
  if (thread.latestTurn.turnId !== turnId) return "unread";
  switch (thread.latestTurn.state) {
    case "interrupted":
    case "error":
      return "unread";
    case "completed":
      // Claude takes up a message still waiting then as its next turn.
      return "read";
    default:
      return null;
  }
}

/**
 * Removes and returns the messages Claude may not have read, oldest first.
 * `stopping` counts open ones too, since Stop ends the session under them.
 */
export function takeUnreadSteers(threadKey: string, thread: SteeredThread, stopping = false) {
  const unread: QueuedComposerMessage[] = [];
  for (const message of unreadByThreadKey.get(threadKey) ?? []) {
    const outcome = steerOutcome(thread, message.id) ?? (stopping ? "unread" : null);
    if (outcome === null) continue;
    forgetSteer(threadKey, message.id);
    if (outcome === "unread") unread.push(message);
  }
  return unread;
}
