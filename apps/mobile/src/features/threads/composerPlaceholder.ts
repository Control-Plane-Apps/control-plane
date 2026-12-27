// Fork-owned. Board Compose-Spec: a new chat says Ask anything, then Send a message.

export function chatComposerPlaceholder(feed: ReadonlyArray<{ readonly type: string }>): string {
  return feed.some((entry) => entry.type === "message") ? "Send a message" : "Ask anything";
}
