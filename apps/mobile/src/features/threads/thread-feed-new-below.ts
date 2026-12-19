import type { ThreadFeedEntry } from "../../lib/threadActivity";

/** The newest message in the feed, the reference for "something new arrived below". */
export function latestFeedMessageId(feed: ReadonlyArray<ThreadFeedEntry>): string | null {
  for (let index = feed.length - 1; index >= 0; index -= 1) {
    const entry = feed[index];
    if (entry?.type === "message") return entry.id;
  }
  return null;
}

/**
 * The scroll-down caret's dot: only when a message newer than the last one seen at the end has
 * arrived while the reader is scrolled up. Growth of a message already on screen does not count.
 */
export function hasNewMessagesBelow(input: {
  readonly followingEnd: boolean;
  readonly latestMessageId: string | null;
  readonly seenMessageId: string | null;
}): boolean {
  return (
    !input.followingEnd &&
    input.latestMessageId !== null &&
    input.latestMessageId !== input.seenMessageId
  );
}
