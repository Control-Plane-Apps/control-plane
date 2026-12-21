import { pulseReplyId, type QuietRevision, type QuietSummaryItem } from "@t3tools/contracts";

export function isCoordinatorPulse(item: QuietSummaryItem | undefined) {
  return item?.id === "agent:pulse";
}

const summarized = new Set([
  "progress",
  "in-progress",
  "reported",
  "done",
  "completed",
  "verified",
  "resolved",
  "quiet-delay",
]);

// A pulse and its source changes share a publication time. Later snapshots
// retain unchanged sources even after the pulse leaves the current revision.
export function visibleCoordinatorItem(revisions: readonly QuietRevision[]) {
  const times = new Set(
    revisions.flatMap((r) => r.items.filter(isCoordinatorPulse).map((item) => item.updatedAt)),
  );
  return (item: QuietSummaryItem) =>
    visibleProgress(item) &&
    (!times.has(item.updatedAt) ||
      isCoordinatorPulse(item) ||
      item.id.startsWith("handoff:") ||
      !!item.url ||
      !summarized.has(item.kind));
}

// Older servers published the watchdog notice as both a source and a pulse.
export function visibleProgress(item: QuietSummaryItem) {
  if (item.kind === "quiet-delay")
    return !item.text.includes("has no confirmed progress in five minutes");
  if (!isCoordinatorPulse(item)) return true;
  return (
    !!item.text.trim() &&
    !/has no confirmed progress in five minutes|…$|^manager\s*:/i.test(item.text.trim())
  );
}

// The scoped composer owns the destination. Capture the publication, never
// look up the latest pulse when the user sends or the outbox drains.
export interface PulseSelection {
  readonly item: QuietSummaryItem;
  readonly revision: number;
}

export function pulseReply({ item, revision }: PulseSelection, threadId: string) {
  return {
    messageId: pulseReplyId(revision, item.updatedAt, threadId),
    label: `coordinator update ${revision} (clarification only, no approval or replay)`,
    displayLabel: `Coordinator update ${revision}`,
    text: item.text,
    excerpt: true,
  };
}

export function isPulseReply(quote: { messageId: string } | null) {
  return quote?.messageId.startsWith("agent:pulse:") ?? false;
}

// Only strip list markers for display. The reply quotes the original publication.
export function progressBullets(text: string) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^(?:•|-|\*)\s+/, ""))
    .filter(Boolean);
}

export function groupedReplyLabel(quote: { messageId: string; text: string }) {
  const revision = /^agent:pulse:(\d+):/.exec(quote.messageId)?.[1];
  if (!revision) return;
  const count = progressBullets(quote.text).length;
  return count > 1 ? `Coordinator update ${revision} · ${count} items` : undefined;
}
