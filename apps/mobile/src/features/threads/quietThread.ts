import { quietMessageGroups } from "@t3tools/contracts";
import type {
  OrchestrationThread,
  QuietActivity,
  QuietDecision,
  QuietThreadState,
} from "@t3tools/contracts";
import type { NeedsYouItem } from "../assistant/useMobileNeedsYou";

export function quietStateFor(
  coordinatorId: string | undefined,
  detail: Pick<OrchestrationThread, "id" | "quietThread"> | null,
  shell: Pick<OrchestrationThread, "id" | "quietThread"> | null,
) {
  if (!coordinatorId || shell?.id !== coordinatorId) return undefined;
  const state = detail?.id === coordinatorId ? detail.quietThread : undefined;
  return shell.quietThread &&
    (!state ||
      shell.quietThread.revision > state.revision ||
      (shell.quietThread.revision === state.revision &&
        shell.quietThread.readRevision > state.readRevision))
    ? shell.quietThread
    : (state ?? shell.quietThread);
}

// Only server-attributed work goes in the disclosure. A turn can include
// a human intervention, so its id alone never authorizes hiding a message.
export function quietConversation(
  detail: Pick<OrchestrationThread, "messages" | "activities">,
  state: QuietThreadState | undefined,
) {
  if (!state) return detail;
  const { visible, automated: turns } = quietMessageGroups({
    quietThread: state,
    messages: detail.messages,
  });
  return {
    messages: visible,
    activities: detail.activities.filter(
      (event) =>
        event.tone === "approval" ||
        event.tone === "error" ||
        !event.turnId ||
        !turns.has(event.turnId) ||
        !/^(tool|task)\.(started|updated|completed|progress)$/.test(event.kind),
    ),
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
        current.why === decision.why &&
        current.deadline === decision.deadline
      );
    },
  );
  return matches.length === 1 ? matches[0] : undefined;
}

// Never put a new hold behind "Show more", even with a full decision index.
const urgent = new Set(["risk", "hold", "failed", "blocking", "safety", "release-hold", "delayed"]);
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

// Reconstruct only the loaded portion outside the bounded activity summary.
// Multiple streamed parts share a single expandable turn.
export function loadedQuietActivity(
  state: QuietThreadState,
  messages: OrchestrationThread["messages"],
) {
  const earlier: QuietActivity[] = [];
  const represented = new Set(state.activity.map((event) => event.id));
  const turns = new Set(state.activity.flatMap((event) => (event.turnId ? [event.turnId] : [])));
  for (const event of state.activity) if (event.messageId) represented.add(event.messageId);
  for (const message of quietMessageGroups({ quietThread: state, messages }).hidden) {
    if (message.role === "user") {
      if (represented.has(message.id)) continue;
      represented.add(message.id);
      earlier.push({
        id: message.id,
        messageId: message.id,
        at: message.createdAt,
        action: "Reported",
        source: "Agent",
      });
    } else if (message.turnId && !turns.has(message.turnId)) {
      turns.add(message.turnId);
      earlier.push({
        id: "turn:" + message.turnId,
        turnId: message.turnId,
        at: message.createdAt,
        action: "Agent turn",
        source: "Agent",
      });
    }
  }
  return earlier.length ? [...earlier, ...state.activity] : state.activity;
}
