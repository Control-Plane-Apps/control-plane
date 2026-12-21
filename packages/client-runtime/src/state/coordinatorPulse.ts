import { pulseReplyId, type QuietRevision, type QuietSummaryItem } from "@t3tools/contracts";

export function isCoordinatorPulse(item: QuietSummaryItem | undefined) {
  return item?.id === "agent:pulse";
}

// Pulses carry the first and last sentences of the selected workstream.
// Match the published bullet, not its timestamp: a long batch can overflow
// the quote budget, and board rows can predate the publication.
function publishedLine(text: string) {
  const summary = text.trim().replace(/\s+/g, " ");
  const sentences = summary.split(/(?<=[.!?])\s+/);
  const line = sentences.length <= 2 ? summary : [sentences[0], sentences.at(-1)].join(" ");
  return /[.!?]$/.test(line) ? line : line + ".";
}

export function visibleCoordinatorItem(revisions: readonly QuietRevision[]) {
  const covered = new Set<QuietSummaryItem>();
  let previous = new Set<string>();
  for (const revision of [...revisions].sort((a, b) => a.revision - b.revision)) {
    const pulse = revision.items.find(isCoordinatorPulse);
    const lines = new Set(pulse && visibleProgress(pulse) ? progressBullets(pulse.text) : []);
    const current = new Set<string>();
    for (const item of revision.items) {
      if (
        isCoordinatorPulse(item) ||
        item.url ||
        item.waitingOn ||
        item.answerMessageId ||
        (item.environmentId && item.coordinatorThreadId) ||
        item.id.startsWith("handoff:") ||
        item.id.startsWith("checkpoint:") ||
        ["your-move", "waiting", "queued", "needs-input"].includes(item.kind)
      )
        continue;
      const key = JSON.stringify([
        item.projectId,
        item.id,
        item.statusId,
        item.kind,
        item.text,
        item.updatedAt,
      ]);
      if (
        previous.has(key) ||
        (pulse?.projectId === item.projectId && lines.has(publishedLine(item.text)))
      ) {
        covered.add(item);
        current.add(key);
      }
    }
    previous = current;
  }
  return (item: QuietSummaryItem) => visibleProgress(item) && !covered.has(item);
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
