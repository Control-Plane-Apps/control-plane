import {
  pulseSourceKeys,
  visibleCoordinatorItem,
} from "@t3tools/client-runtime/state/coordinatorPulse";
import { quietAssignmentState, quietAssistantState } from "@t3tools/contracts";
import type {
  QuietProgress,
  QuietDecision,
  QuietRevision,
  QuietSummaryItem,
  QuietThreadState,
} from "@t3tools/contracts";

export type QuietSnapshot = QuietRevision & { currentHoldIds?: ReadonlySet<string> };

export type QuietUpdate = {
  kind: "quiet-update";
  id: string;
  createdAt: string;
  snapshot: QuietSnapshot;
  /** The coordinator's progress section, one row that updates in place. */
  progress?: QuietProgress;
};

export function itemValue(item: QuietSummaryItem) {
  return JSON.stringify([
    item.id,
    item.projectId,
    item.environmentId,
    item.coordinatorThreadId,
    item.statusId,
    item.kind,
    item.text,
    item.waitingOn,
    item.url,
    item.answerMessageId,
    pulseSourceKeys(item),
  ]);
}

export function decisionValue(item: QuietDecision) {
  return JSON.stringify([
    item.id,
    item.projectId,
    item.environmentId,
    item.coordinatorThreadId,
    item.statusId,
    item.version,
    item.question,
    item.answer,
    item.recommendation,
    item.why,
    item.deadline,
  ]);
}

// Snapshots include unchanged rows. Only adjacent changes are events, so a
// hold that ends and later returns can appear again.
export function quietUpdates(raw: QuietThreadState): QuietUpdate[] {
  const state = quietAssignmentState(raw);
  const revisions = new Map(
    state.history.filter((r) => r.revision < state.revision).map((r) => [r.revision, r]),
  );
  revisions.set(state.revision, state);
  const visible = visibleCoordinatorItem([...revisions.values()]);
  const updates: QuietUpdate[] = [];
  const latestHold = new Map<string, Set<string>>();
  const seen = new Set<string>();
  let previous: QuietRevision | undefined;
  for (const revision of [...revisions.values()].sort((a, b) => a.revision - b.revision)) {
    const items = new Set(previous?.items.map(itemValue));
    const decisions = new Set(previous?.decisions.map(decisionValue));
    const groups = new Map<string, { items: QuietSummaryItem[]; decisions: QuietDecision[] }>();
    function group(at: string) {
      let value = groups.get(at);
      if (!value) {
        value = { items: [], decisions: [] };
        groups.set(at, value);
      }
      return value;
    }
    for (const item of revision.items) {
      if (!visible(item)) continue;
      const key = itemValue(item);
      const event = "item:" + item.updatedAt + key;
      if (!items.has(key) && !seen.has(event)) group(item.updatedAt).items.push(item);
      seen.add(event);
      items.add(key);
    }
    for (const decision of revision.decisions) {
      const key = decisionValue(decision);
      if (!decisions.has(key) && !seen.has(key)) group(decision.openedAt).decisions.push(decision);
      seen.add(key);
      decisions.add(key);
    }
    for (const [createdAt, changes] of groups) {
      const currentHoldIds = new Set<string>();
      for (const item of changes.items) {
        if (item.kind === "hold" || item.kind === "release-hold")
          latestHold.set(itemValue(item), currentHoldIds);
      }
      updates.push({
        kind: "quiet-update",
        id: "quiet:" + revision.revision + ":" + createdAt,
        createdAt,
        snapshot: { revision: revision.revision, updatedAt: createdAt, ...changes, currentHoldIds },
      });
    }
    previous = revision;
  }
  // Replays and unchanged snapshots share the last emitted occurrence.
  for (const item of state.items) {
    if (item.kind === "hold" || item.kind === "release-hold")
      latestHold.get(itemValue(item))?.add(item.id);
  }
  const progress = raw.progress;
  if (progress?.items.length)
    updates.push({
      kind: "quiet-update",
      id: "quiet:progress",
      createdAt: progress.updatedAt,
      snapshot: {
        revision: state.revision,
        updatedAt: progress.updatedAt,
        items: [],
        decisions: [],
      },
      progress,
    });
  return updates.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

export function insertQuietUpdates<T extends { createdAt: string | null }>(
  rows: T[],
  updates: readonly QuietUpdate[],
) {
  if (!updates.length) return rows;
  const result: (T | QuietUpdate)[] = [];
  let index = 0;
  for (const row of rows) {
    while (
      index < updates.length &&
      row.createdAt &&
      Date.parse(updates[index]!.createdAt) < Date.parse(row.createdAt)
    ) {
      result.push(updates[index++]!);
    }
    result.push(row);
  }
  return result.concat(updates.slice(index));
}

export function assistantUpdateState(quiet: QuietThreadState) {
  const safe = quietAssistantState(quiet);
  // Keep empty revisions as boundaries when a resolved hold returns.
  const history = new Map(safe.history.map((r) => [r.revision, r]));
  return {
    ...safe,
    history: quiet.history.map(
      ({ revision, updatedAt }) =>
        history.get(revision) ?? { revision, updatedAt, decisions: [], items: [] },
    ),
  };
}
