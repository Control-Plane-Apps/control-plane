import type { QuietRevision, QuietSummaryItem } from "@t3tools/contracts";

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
    !times.has(item.updatedAt) ||
    isCoordinatorPulse(item) ||
    item.id.startsWith("handoff:") ||
    !!item.url ||
    !summarized.has(item.kind);
}

export function pulseDetail(
  activity: readonly import("@t3tools/contracts").QuietActivity[],
  revision: number,
  item: QuietSummaryItem,
) {
  if (!isCoordinatorPulse(item)) return;
  return activity.find(
    (event) =>
      event.at === item.updatedAt &&
      event.id.startsWith("pulse:") &&
      event.id.endsWith(":" + revision),
  )?.result;
}
