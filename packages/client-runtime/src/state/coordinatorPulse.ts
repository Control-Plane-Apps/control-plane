import { pulseReplyId, type QuietRevision, type QuietSummaryItem } from "@t3tools/contracts";

export function isCoordinatorPulse(item: QuietSummaryItem | undefined) {
  return item?.id === "agent:pulse";
}

// Each pair identifies the source of the corresponding bullet. Preserve
// publication order without depending on object field order after reload.
export function pulseSourceKeys(item: QuietSummaryItem) {
  return item.pulseSources?.map(({ id, statusId }) => [id, statusId]);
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

function separate(item: QuietSummaryItem) {
  return (
    isCoordinatorPulse(item) ||
    item.url ||
    item.waitingOn ||
    item.answerMessageId ||
    (item.environmentId && item.coordinatorThreadId) ||
    item.id.startsWith("handoff:") ||
    item.id.startsWith("checkpoint:") ||
    ["your-move", "waiting", "queued", "needs-input"].includes(item.kind)
  );
}

export function visibleCoordinatorItem(revisions: readonly QuietRevision[]) {
  const covered = new Set<QuietSummaryItem>();
  let previous = new Set<string>();
  for (const revision of [...revisions].sort((a, b) => a.revision - b.revision)) {
    const pulse = revision.items.find(isCoordinatorPulse);
    const published = pulse && visibleProgress(pulse) ? pulse : undefined;
    // Legacy pulses have no source identifiers. Only fold unambiguous matches.
    const lines = new Set(
      published && !published.pulseSources ? progressBullets(published.text) : [],
    );
    const ambiguous = new Set<string>();
    const seen = new Set<string>();
    if (lines.size)
      for (const source of revision.items) {
        if (separate(source)) continue;
        const line = publishedLine(source.text);
        if (seen.has(line)) ambiguous.add(line);
        seen.add(line);
      }
    const current = new Set<string>();
    for (const item of revision.items) {
      if (separate(item)) continue;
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
        (published?.projectId === item.projectId &&
          (published.pulseSources
            ? published.pulseSources.some(
                (source) => source.id === item.id && source.statusId === item.statusId,
              )
            : lines.has(publishedLine(item.text)) && !ambiguous.has(publishedLine(item.text))))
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
