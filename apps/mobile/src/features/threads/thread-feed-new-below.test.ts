import { describe, expect, it } from "vite-plus/test";

import type { ThreadFeedEntry } from "../../lib/threadActivity";
import { hasNewMessagesBelow, latestFeedMessageId } from "./thread-feed-new-below";

const message = (id: string) => ({ type: "message", id }) as unknown as ThreadFeedEntry;
const group = (id: string) => ({ type: "activity-group", id }) as unknown as ThreadFeedEntry;

describe("latestFeedMessageId", () => {
  it("skips trailing work rows to the newest message", () => {
    expect(latestFeedMessageId([message("a"), message("b"), group("g")])).toBe("b");
  });

  it("is null without messages", () => {
    expect(latestFeedMessageId([group("g")])).toBeNull();
  });
});

describe("hasNewMessagesBelow", () => {
  it("stays off while following the end", () => {
    expect(
      hasNewMessagesBelow({ followingEnd: true, latestMessageId: "b", seenMessageId: "a" }),
    ).toBe(false);
  });

  it("stays off after scrolling up when nothing new arrived", () => {
    expect(
      hasNewMessagesBelow({ followingEnd: false, latestMessageId: "a", seenMessageId: "a" }),
    ).toBe(false);
  });

  it("shows once a newer message arrives below", () => {
    expect(
      hasNewMessagesBelow({ followingEnd: false, latestMessageId: "b", seenMessageId: "a" }),
    ).toBe(true);
  });
});
