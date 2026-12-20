import { quietMessageGroups } from "@t3tools/contracts";
import type { OrchestrationThread, QuietDecision, QuietThreadState } from "@t3tools/contracts";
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
  const matches = cards.filter(({ projectId, status, environmentId, coordinatorThreadId, stale }) => {
    const current = status.decision;
    return (
      !stale &&
      (decision.environmentId === undefined || decision.environmentId === environmentId) &&
      (decision.coordinatorThreadId === undefined || decision.coordinatorThreadId === coordinatorThreadId) &&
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
  });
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
