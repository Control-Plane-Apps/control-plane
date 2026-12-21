import {
  isCoordinatorPulse,
  pulseSourceKeys,
  type PulseSelection,
  visibleCoordinatorItem,
} from "@t3tools/client-runtime/state/coordinatorPulse";
import {
  deriveWorkLogEntries,
  workEntryRowLabel,
  buildWorkEntryExpandedBody,
} from "../../lib/threadActivity";
import {
  latestQuietState,
  quietAssignmentState,
  quietIntervals,
  quietLine,
  quietMessageGroups,
  quietRevisionText,
  quietVersions,
} from "@t3tools/contracts";
import type {
  OrchestrationThread,
  QuietActivity,
  QuietDecision,
  QuietThreadState,
} from "@t3tools/contracts";
import type { NeedsYouItem } from "../assistant/useMobileNeedsYou";
import {
  isControlPlaneCoordinationCall,
  isCoordinationReceipt,
} from "@t3tools/client-runtime/work-log/presentation";

type Activity = OrchestrationThread["activities"][number];
const toolActivity = (e: Activity) =>
  e.tone !== "approval" &&
  e.tone !== "error" &&
  (e.payload as { status?: unknown } | null)?.status !== "failed" &&
  /^(tool|task)\.(started|updated|completed|progress)$/.test(e.kind);

// Messages, sends, agent starts, status and memory calls are routine coordination
// in any turn, including one a person steered.
function routine(e: Activity) {
  if (!toolActivity(e)) return false;
  const payload = e.payload as Record<string, unknown> | null;
  const data = payload?.data as Record<string, unknown> | undefined;
  const title = payload?.title;
  return isControlPlaneCoordinationCall({
    label: e.summary,
    ...(typeof title === "string" ? { toolTitle: title } : {}),
    toolData: typeof data?.toolName === "string" ? data : data?.item,
    itemType: typeof payload?.itemType === "string" ? payload.itemType : undefined,
  });
}

export function quietStateFor(
  coordinatorId: string | undefined,
  detail: Pick<OrchestrationThread, "id" | "quietThread"> | null,
  shell: Pick<OrchestrationThread, "id" | "quietThread"> | null,
) {
  if (!coordinatorId || shell?.id !== coordinatorId) return undefined;
  const state = detail?.id === coordinatorId ? detail.quietThread : undefined;
  const latest = latestQuietState(shell.quietThread, state);
  return latest && quietAssignmentState(latest);
}

// Only server-attributed work goes in the disclosure. A turn can include
// a human intervention, so its id alone never authorizes hiding a message.
export function quietConversation(
  detail: Pick<OrchestrationThread, "messages" | "activities">,
  state: QuietThreadState | undefined,
  assistant = false,
) {
  if (!state) return detail;
  const { visible, automated: turns } = quietMessageGroups({
    quietThread: state,
    messages: detail.messages,
  });
  return {
    messages: visible,
    activities: detail.activities.filter((event) => {
      if (event.turnId && turns.has(event.turnId) && event.kind !== "context-compaction")
        return !assistant && !toolActivity(event) && !isCoordinationReceipt(event.kind, event.tone);
      return assistant || (!routine(event) && !isCoordinationReceipt(event.kind, event.tone));
    }),
  };
}

export function cardForDecision(decision: QuietDecision, cards: readonly NeedsYouItem[]) {
  const matches = cards.filter(
    ({ projectId, status, environmentId, coordinatorThreadId, stale }) => {
      const current = status.decision;
      return (
        !stale &&
        (decision.environmentId === undefined || decision.environmentId === environmentId) &&
        (decision.coordinatorThreadId === undefined ||
          decision.coordinatorThreadId === coordinatorThreadId) &&
        projectId === decision.projectId &&
        current.openedAt === decision.version &&
        status.id === decision.statusId &&
        current.answeredAt === undefined &&
        current.openedAt === decision.openedAt &&
        current.question === decision.question &&
        current.recommendation === decision.recommendation &&
        current.answer === decision.answer &&
        current.secondAnswer === decision.secondAnswer &&
        current.why === decision.why &&
        current.deadline === decision.deadline
      );
    },
  );
  return matches.length === 1 ? matches[0] : undefined;
}

// Never put a new hold behind "Show more", even with a full decision index.
const urgent = new Set([
  "risk",
  "hold",
  "failed",
  "blocking",
  "safety",
  "release-hold",
  "delayed",
  "needs-input",
]);
export function visibleSummary(state: QuietThreadState, expanded: boolean, conversing: boolean) {
  const decisionLimit = expanded ? state.decisions.length : Math.min(3, state.decisions.length);
  const slots = conversing ? 0 : 3 - decisionLimit;
  const items = expanded
    ? state.items
    : state.items.filter(
        (item, index) => index < slots || urgent.has(item.kind) || item.id.startsWith("handoff:"),
      );
  return {
    decisionLimit,
    items,
    hidden: state.items.length - items.length + state.decisions.length - decisionLimit,
  };
}

export function quietMobileHistory(
  state: QuietThreadState,
  messages: OrchestrationThread["messages"],
  activities: OrchestrationThread["activities"],
) {
  const { visible, automated, hidden } = quietMessageGroups({ quietThread: state, messages });
  const commands = deriveWorkLogEntries(
    activities.filter(
      (e) => routine(e) || (e.turnId && automated.has(e.turnId) && toolActivity(e)),
    ),
  );
  const events: QuietActivity[] = [
    ...new Map(
      state.activity
        .filter((e) => e.action !== "Direct steer" && !e.id.startsWith("pulse:"))
        .map((e) => [e.id, e]),
    ).values(),
  ];
  const known = new Set(events.flatMap((e) => [e.id, e.messageId ?? e.id]));
  for (const event of activities) {
    if (!isCoordinationReceipt(event.kind, event.tone) || known.has(event.id)) continue;
    known.add(event.id);
    const detail = (event.payload as { detail?: unknown } | null)?.detail;
    events.push({
      id: "coordination:" + event.id,
      source: "",
      action: event.summary,
      at: event.createdAt,
      ...(typeof detail === "string" ? { result: detail } : {}),
    });
  }
  for (const m of hidden) {
    if (known.has(m.id)) continue;
    const source = m.source?.kind === "agent" ? m.source : undefined;
    events.push({
      id: m.id,
      at: m.createdAt,
      source: source?.threadTitle ?? "Coordinator",
      action: source ? "Reported" : m.role === "reasoning" ? "Thought" : "Update",
      result: m.text,
      ...(source?.threadId ? { threadId: source.threadId } : {}),
    });
  }
  const running = new Set<string>();
  for (const entry of commands.slice(-200)) {
    if (entry.toolLifecycleStatus === "inProgress") running.add("command:" + entry.id);
    const result = buildWorkEntryExpandedBody(entry);
    events.push({
      id: "command:" + entry.id,
      at: entry.createdAt,
      source: "",
      action: workEntryRowLabel(entry),
      ...(result ? { result } : {}),
    });
  }
  const work = quietIntervals(
    visible,
    events
      .sort((a, b) => a.at.localeCompare(b.at))
      // Loaded receipts must still be reachable after paging older history.
      .filter(
        (event, index, all) => index >= all.length - 200 || event.id.startsWith("coordination:"),
      )
      .map((e) => ({ ...e, createdAt: e.at })),
    (e) => running.has(e.id),
  );
  const updates = beforeNextMessage(visible, quietMobileUpdates(state));
  return {
    ...work,
    // Work after the last direct message is live while anything still runs.
    active: state.activeCount > 0 || work.tail.some((e) => running.has(e.id)),
    updates: { before: updates.before, tail: updates.tail },
  };
}

/**
 * Places each row before the first visible message (any role) created after
 * it, so an update published between a direct message and the coordinator's
 * reply reads above that reply. A message at the same instant stays first, and
 * rows keep their input order. Rows after the last message form the tail.
 */
export function beforeNextMessage<T extends { createdAt: string }>(
  messages: readonly { id: string; createdAt: string }[],
  rows: readonly T[],
) {
  const before = new Map<string, T[]>();
  const tail: T[] = [];
  for (const row of rows) {
    const next = messages.find((m) => m.createdAt > row.createdAt);
    if (!next) {
      tail.push(row);
      continue;
    }
    const group = before.get(next.id) ?? [];
    group.push(row);
    before.set(next.id, group);
  }
  return { before, tail };
}

/**
 * Each coordinator update becomes one row at the time it was published, so
 * reading history never needs a footer. Unchanged repeats are skipped. The
 * last non-pulse row carries the current Answer action, even when only
 * decision metadata changed.
 */
export function quietMobileUpdates(state: QuietThreadState) {
  // Keep progress separate so an unchanged open decision cannot mask a new update.
  const snapshots = quietVersions({
    ...state,
    history: [...new Map(state.history.map((r) => [r.revision, r])).values()],
  });
  const visible = visibleCoordinatorItem(snapshots);
  const versions = snapshots.map((version) => ({
    ...version,
    items: version.items.filter((item) => visible(item) && !isCoordinatorPulse(item)),
  }));
  const rows: {
    id: string;
    createdAt: string;
    line: NonNullable<ReturnType<typeof quietLine>>;
    detail: string;
    reply?: PulseSelection;
    decisions: readonly QuietDecision[];
  }[] = [];
  let previous: string | undefined;
  let newest: NonNullable<ReturnType<typeof quietLine>> | undefined;
  versions.forEach((version, index) => {
    const line = quietLine(
      {
        ...state,
        ...version,
        activeCount: 0,
        readRevision: version.revision - 1,
        history: versions.slice(0, index),
      },
      false,
      Date.parse(version.updatedAt),
    );
    if (!line) return;
    // Unread shows on the scroll caret only, never as a dot on a row.
    line.unread = false;
    if (index === versions.length - 1) newest = line;
    const detail = [
      ...version.decisions.map((d) => d.question + "\n" + d.recommendation),
      ...version.items.filter((i) => !i.id.startsWith("handoff:")).map((i) => quietRevisionText(i)),
    ].join("\n\n");
    const key = line.visibleText + "\n" + detail;
    if (key === previous) return;
    previous = key;
    rows.push({
      id: "quiet:update:" + version.revision,
      createdAt: version.updatedAt,
      line,
      detail: detail === line.visibleText ? "" : detail,
      decisions: [],
    });
  });
  const last = rows.at(-1);
  // The newest line points at the current decision version, so Answer matches its card.
  if (last && newest) rows[rows.length - 1] = { ...last, line: newest, decisions: state.decisions };
  const seen = new Set<string>();
  let lastPublication: string | undefined;
  for (const version of snapshots) {
    for (const item of version.items) {
      if (!isCoordinatorPulse(item) || !visible(item)) continue;
      const publication = JSON.stringify([item.projectId, item.text, pulseSourceKeys(item)]);
      const event = item.updatedAt + publication;
      if (seen.has(event)) continue;
      seen.add(event);
      if (publication === lastPublication) continue;
      lastPublication = publication;
      const id = "quiet:" + item.id + ":" + version.revision;
      const line = quietLine({
        ...state,
        items: [item],
        decisions: [],
        readRevision: state.revision - 1,
      });
      if (!line) continue;
      line.unread = false;
      rows.push({
        id,
        createdAt: item.updatedAt,
        line,
        detail: "",
        reply: { item, revision: version.revision },
        decisions: [],
      });
    }
  }
  return rows.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}
