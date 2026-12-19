import {
  sortProjectStatuses,
  statusKindOf,
  visibleProjectStatuses,
  type ProjectStatus,
  type OrchestrationThreadShell,
  type ThreadPullRequestLink,
  type AssistantNeedsYouEntry,
  type AssistantStatusBoard,
} from "@t3tools/contracts";

import { selectAssistantDecisions } from "./assistantHome.ts";

import type { AgentPanelModel, RuntimeSubagentStatus } from "./subagentRuntime.ts";
import { resolveSidebarThreadStatus } from "./threadStatus.ts";

// Pure presentation for a Project's Summary (desktop right panel and iPhone).
// Sections with nothing in them are left out entirely, heading included.

type SummaryStatus = Pick<
  ProjectStatus,
  "id" | "title" | "state" | "kind" | "decision" | "dismissedAt" | "waitingOn" | "summary"
>;

/** Unanswered questions, in board order: what "Make decisions" steps through. */
export function summaryDecisionQueue<T extends SummaryStatus>(
  statuses: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return sortProjectStatuses(visibleProjectStatuses(statuses)).filter(
    (status) =>
      statusKindOf(status) === "decide" &&
      status.decision !== undefined &&
      status.decision.answeredAt === undefined,
  );
}

/**
 * How many decisions "Make decisions" walks through: the Summary button's
 * badge on every client. Your move rows are not decisions and never count.
 */
export function summaryDecisionCount(
  statuses: ReadonlyArray<SummaryStatus> | null | undefined,
): number {
  return statuses == null ? 0 : summaryDecisionQueue(statuses).length;
}

/**
 * Every Project's open decisions: what "Make decisions" steps through and what
 * the Summary badge counts, on every client and every Project's Summary. Same
 * rule as `summaryDecisionQueue` per board, ordered like the Assistant's list.
 */
export function summaryDecisionQueueAcrossProjects(
  boards: ReadonlyArray<AssistantStatusBoard>,
): ReadonlyArray<AssistantNeedsYouEntry> {
  return selectAssistantDecisions(boards);
}

/** The Summary button's badge: always the length of the queue above. */
export function summaryDecisionCountAcrossProjects(
  boards: ReadonlyArray<AssistantStatusBoard>,
): number {
  return summaryDecisionQueueAcrossProjects(boards).length;
}

/**
 * The decision to show after `answeredId` was answered: the next one in the
 * queue, wrapping to the start, or null when none are left. `answeredId` may
 * already be gone from `queue`.
 */
export function nextSummaryDecision<T extends { readonly id: string }>(
  queue: ReadonlyArray<T>,
  answeredId: string | null,
  previousOrder: ReadonlyArray<string> = [],
): T | null {
  const remaining = queue.filter((status) => status.id !== answeredId);
  if (remaining.length === 0) return null;
  if (answeredId === null) return remaining[0]!;
  const at = previousOrder.indexOf(answeredId);
  if (at >= 0) {
    for (const id of previousOrder.slice(at + 1)) {
      const found = remaining.find((status) => status.id === id);
      if (found) return found;
    }
  }
  return remaining[0]!;
}

export interface SummaryWaitingGroup {
  /** What the work waits on, as the coordinator wrote it. */
  readonly label: string;
  readonly count: number;
  readonly statusIds: ReadonlyArray<string>;
}

/** Waiting rows grouped by what they wait on, largest group first. */
export function groupSummaryWaiting(
  statuses: ReadonlyArray<SummaryStatus>,
): ReadonlyArray<SummaryWaitingGroup> {
  const groups = new Map<string, { label: string; statusIds: string[] }>();
  for (const status of sortProjectStatuses(visibleProjectStatuses(statuses))) {
    if (statusKindOf(status) !== "waiting") continue;
    const label = (status.waitingOn ?? status.summary).trim();
    const key = label.toLowerCase();
    const group = groups.get(key);
    if (group) group.statusIds.push(status.id);
    else groups.set(key, { label, statusIds: [status.id] });
  }
  return [...groups.values()]
    .map(({ label, statusIds }) => ({ label, count: statusIds.length, statusIds }))
    .sort((left, right) => right.count - left.count);
}

/** Work in progress: open rows being worked, plus answered questions waiting on the coordinator. */
export function summaryWorking<T extends SummaryStatus>(
  statuses: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return sortProjectStatuses(visibleProjectStatuses(statuses)).filter((status) => {
    const kind = statusKindOf(status);
    return (
      kind === "in-progress" || (kind === "decide" && status.decision?.answeredAt !== undefined)
    );
  });
}

/** Things only the user can do that are not questions (the board's "Your move"). */
export function summaryNeedsYou<T extends SummaryStatus>(
  statuses: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return sortProjectStatuses(visibleProjectStatuses(statuses)).filter(
    (status) => statusKindOf(status) === "your-move",
  );
}

export type SummaryPullRequestLabel = "Checks failing" | "Draft" | "Open" | "Merged" | "Closed";

export interface SummaryPullRequest {
  readonly key: string;
  readonly number: number;
  readonly repository: string;
  readonly url: string;
  readonly title: string;
  readonly label: SummaryPullRequestLabel;
  readonly active: boolean;
  /** Newest activity we know of: the host's update time, else when it was linked. */
  readonly sortAt: number;
}

/** "Checks failing" outranks "Draft", which outranks "Open". */
export function summaryPullRequestLabel(
  snapshot: ThreadPullRequestLink["snapshot"],
): SummaryPullRequestLabel {
  if (snapshot === null) return "Open";
  if (snapshot.state === "merged") return "Merged";
  if (snapshot.state === "closed") return "Closed";
  if (snapshot.checksState === "failing") return "Checks failing";
  if (snapshot.isDraft) return "Draft";
  return "Open";
}

/**
 * Every pull request the Project's threads link, once each, newest first.
 * Active means still open (drafts and failing checks included). A link not
 * synced yet counts as open until the host says otherwise.
 */
export function summaryPullRequests(
  threads: ReadonlyArray<{ readonly pullRequests: ReadonlyArray<ThreadPullRequestLink> }>,
): ReadonlyArray<SummaryPullRequest> {
  const byKey = new Map<string, SummaryPullRequest>();
  for (const thread of threads) {
    for (const link of thread.pullRequests) {
      if (link.source === "stack-dismissed") continue;
      const key = `${link.host}/${link.repository}#${link.number}`;
      const updated = Date.parse(link.snapshot?.updatedAt ?? link.linkedAt);
      const sortAt = Number.isFinite(updated) ? updated : 0;
      const label = summaryPullRequestLabel(link.snapshot);
      const next: SummaryPullRequest = {
        key,
        number: link.number,
        repository: link.repository,
        url: link.url,
        title: link.snapshot?.title ?? `#${link.number}`,
        label,
        active: label !== "Merged" && label !== "Closed",
        sortAt,
      };
      const existing = byKey.get(key);
      // Two threads can link the same PR; keep the freshest snapshot.
      if (existing === undefined || existing.sortAt < next.sortAt) byKey.set(key, next);
    }
  }
  return [...byKey.values()].sort((left, right) => right.sortAt - left.sortAt);
}

/** The Summary list: active pull requests only. The heading count is this length. */
export function activeSummaryPullRequests(
  pullRequests: ReadonlyArray<SummaryPullRequest>,
): ReadonlyArray<SummaryPullRequest> {
  return pullRequests.filter((pullRequest) => pullRequest.active);
}

/** How many rows a Summary section shows before "View all". */
export const SUMMARY_SECTION_LIMIT = 3;

export type SummarySectionId = "needs-you" | "working" | "waiting" | "agents" | "pull-requests";

/**
 * Summary sections in display order, omitting empty ones. "View all" on
 * Pull requests still applies when only merged or closed ones exist, but
 * the section itself shows only while an active one does.
 */
export function visibleSummarySections(counts: {
  readonly needsYou: number;
  readonly working: number;
  readonly waiting: number;
  readonly agents: number;
  readonly activePullRequests: number;
}): ReadonlyArray<SummarySectionId> {
  const sections: Array<[SummarySectionId, number]> = [
    ["needs-you", counts.needsYou],
    ["working", counts.working],
    ["waiting", counts.waiting],
    ["agents", counts.agents],
    ["pull-requests", counts.activePullRequests],
  ];
  return sections.filter(([, count]) => count > 0).map(([id]) => id);
}

type SummaryAgentShell = Pick<
  OrchestrationThreadShell,
  | "id"
  | "archivedAt"
  | "settledAt"
  | "latestTurn"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "session"
  | "backgroundLiveness"
>;

/**
 * The Project's agents other than its coordinator: those running now, those
 * whose last turn failed, and those whose last turn finished cleanly. Failed
 * and finished ones drop off once settled.
 */
export function summaryAgents<T extends SummaryAgentShell>(
  threads: ReadonlyArray<T>,
  coordinatorThreadId: string | null,
): {
  readonly working: ReadonlyArray<T>;
  readonly failed: ReadonlyArray<T>;
  readonly finished: ReadonlyArray<T>;
} {
  const working: T[] = [];
  const failed: T[] = [];
  const finished: T[] = [];
  for (const thread of threads) {
    if (thread.id === coordinatorThreadId || thread.archivedAt !== null) continue;
    const status = resolveSidebarThreadStatus(thread);
    if (status === "working" || status === "monitoring") {
      working.push(thread);
      continue;
    }
    if (thread.settledAt !== null) continue;
    if (
      status === "failed" ||
      thread.latestTurn?.state === "error" ||
      (status === "ready" && (thread.session?.lastError ?? null) !== null)
    ) {
      failed.push(thread);
    } else if (status === "ready" && thread.latestTurn?.state === "completed") {
      finished.push(thread);
    }
  }
  return { working, failed, finished };
}

// Summary on an agent thread: its changes, its pull request and its subagents.

/** The branch and how many files have uncommitted changes, or null with neither. */
export function agentSummaryChanges(
  status: {
    readonly refName: string | null;
    readonly workingTree: { readonly files: ReadonlyArray<unknown> };
  } | null,
): { readonly branch: string | null; readonly fileCount: number } | null {
  if (status === null) return null;
  const fileCount = status.workingTree.files.length;
  if (status.refName === null && fileCount === 0) return null;
  return { branch: status.refName, fileCount };
}

/**
 * The pull request an agent thread is working on: its newest active link,
 * else its newest one. Pending checks read "Checks running".
 */
export function agentSummaryPullRequest(
  links: ReadonlyArray<ThreadPullRequestLink>,
): (SummaryPullRequest & { readonly detail: string }) | null {
  const all = summaryPullRequests([{ pullRequests: links }]);
  const pick = all.find((pullRequest) => pullRequest.active) ?? all[0];
  if (pick === undefined) return null;
  const link = links.find(
    (candidate) => `${candidate.host}/${candidate.repository}#${candidate.number}` === pick.key,
  );
  const checksRunning =
    pick.active && pick.label === "Open" && link?.snapshot?.checksState === "pending";
  return { ...pick, detail: checksRunning ? "Checks running" : pick.label };
}

export type AgentSummarySubagentState = "working" | "done" | "failed" | "stopped";

export interface AgentSummarySubagent {
  readonly id: string;
  readonly title: string;
  readonly state: AgentSummarySubagentState;
}

const SUBAGENT_STATE: Record<RuntimeSubagentStatus, AgentSummarySubagentState> = {
  pending: "working",
  running: "working",
  waiting: "working",
  idle: "done",
  completed: "done",
  failed: "failed",
  cancelled: "stopped",
  interrupted: "stopped",
};

/** Direct subagents and workflows, one row each, working ones first in spawn order. */
export function agentSummarySubagents(
  model: Pick<AgentPanelModel, "directAgents" | "workflows">,
): ReadonlyArray<AgentSummarySubagent> {
  const rows = [...model.workflows.map((group) => group.workflow), ...model.directAgents]
    .sort((left, right) => left.firstSeenAt.localeCompare(right.firstSeenAt))
    .map((agent) => ({ id: agent.id, title: agent.title, state: SUBAGENT_STATE[agent.status] }));
  return [
    ...rows.filter((row) => row.state === "working"),
    ...rows.filter((row) => row.state !== "working"),
  ];
}
