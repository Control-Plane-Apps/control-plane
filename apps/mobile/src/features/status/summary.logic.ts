import { resolveThreadIndicatorStatus } from "@t3tools/client-runtime/state/thread-status";
import type {
  OrchestrationThreadShell,
  ProjectStatus,
  ThreadPullRequestLink,
} from "@t3tools/contracts";

import { groupProjectStatuses } from "./projectStatus.logic";

// Fork-owned. Pure presentation for Summary on phone (design
// Phone-Status-Simple): Working, Waiting on, Agents and Pull requests. Empty
// sections are dropped by the caller with their heading, no empty state.

export type SummaryPullRequestState = "open" | "draft" | "failing" | "merged" | "closed";

export interface SummaryPullRequest {
  readonly key: string;
  readonly title: string;
  readonly url: string;
  readonly state: SummaryPullRequestState;
  /** Newest activity in ms, for ordering. */
  readonly at: number;
}

export const SUMMARY_PULL_REQUEST_LABEL: Record<SummaryPullRequestState, string> = {
  open: "Open",
  draft: "Draft",
  failing: "Failing",
  merged: "Merged",
  closed: "Closed",
};

function pullRequestState(link: ThreadPullRequestLink): SummaryPullRequestState {
  const snapshot = link.snapshot;
  // Not synced yet: a freshly linked pull request is open until the host says otherwise.
  if (snapshot === null) return "open";
  if (snapshot.state === "merged") return "merged";
  if (snapshot.state === "closed") return "closed";
  if (snapshot.checksState === "failing") return "failing";
  return snapshot.isDraft ? "draft" : "open";
}

function timeOf(...values: ReadonlyArray<string | null | undefined>): number {
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const at = Date.parse(value);
    if (Number.isFinite(at)) return at;
  }
  return 0;
}

/** Active means open, draft or failing checks; merged and closed sit behind View all. */
export function isActivePullRequest(pullRequest: Pick<SummaryPullRequest, "state">): boolean {
  return pullRequest.state !== "merged" && pullRequest.state !== "closed";
}

/**
 * Every pull request linked from these threads, once each (the same PR linked
 * from two threads counts once), newest first, split into active and the rest.
 */
export function summaryPullRequests(
  threads: ReadonlyArray<Pick<OrchestrationThreadShell, "pullRequests" | "archivedAt">>,
): {
  readonly active: ReadonlyArray<SummaryPullRequest>;
  readonly inactive: ReadonlyArray<SummaryPullRequest>;
} {
  const byKey = new Map<string, SummaryPullRequest>();
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    for (const link of thread.pullRequests) {
      if (link.source === "stack-dismissed") continue;
      const key = `${link.host}/${link.repository}#${link.number}`;
      const next: SummaryPullRequest = {
        key,
        title: link.snapshot?.title ?? `${link.repository} #${link.number}`,
        url: link.url,
        state: pullRequestState(link),
        at: timeOf(link.snapshot?.updatedAt, link.snapshot?.syncedAt, link.linkedAt),
      };
      const existing = byKey.get(key);
      if (existing === undefined || existing.at < next.at) byKey.set(key, next);
    }
  }
  const all = [...byKey.values()].sort((a, b) => b.at - a.at);
  return {
    active: all.filter(isActivePullRequest),
    inactive: all.filter((pullRequest) => !isActivePullRequest(pullRequest)),
  };
}

/** Rows claiming work that is running now, in board order. */
export function summaryWorking<
  T extends Pick<ProjectStatus, "id" | "state" | "kind" | "decision" | "dismissedAt">,
>(statuses: ReadonlyArray<T>): ReadonlyArray<T> {
  const inProgress = groupProjectStatuses(statuses).find((group) => group.group === "in-progress");
  return (inProgress?.statuses ?? []).filter((status) => status.state === "working");
}

/** What the board waits on, grouped by who it waits on, biggest first. */
export function summaryWaitingOn<
  T extends Pick<
    ProjectStatus,
    "id" | "state" | "kind" | "decision" | "dismissedAt" | "waitingOn" | "summary"
  >,
>(statuses: ReadonlyArray<T>): ReadonlyArray<{ readonly label: string; readonly count: number }> {
  const waiting = groupProjectStatuses(statuses).find((group) => group.group === "waiting");
  const counts = new Map<string, number>();
  for (const status of waiting?.statuses ?? []) {
    const label = (status.waitingOn ?? status.summary).trim() || "Others";
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

type AgentShell = Pick<
  OrchestrationThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "session"
  | "backgroundLiveness"
  | "latestTurn"
  | "archivedAt"
  | "settledAt"
> & { readonly lastVisitedAt?: string | undefined };

/** Agents and subagents working now, and those whose finished turn is still unseen. */
export function summaryAgents<T extends AgentShell>(
  threads: ReadonlyArray<T>,
): { readonly working: ReadonlyArray<T>; readonly finished: ReadonlyArray<T> } {
  const working: T[] = [];
  const finished: T[] = [];
  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.settledAt !== null) continue;
    const status = resolveThreadIndicatorStatus(thread);
    if (status === "working" || status === "monitoring") working.push(thread);
    else if (status === "unread") finished.push(thread);
  }
  return { working, finished };
}

/** At most `limit` rows, with whether a View all is needed for the rest. */
export function firstRows<T>(
  rows: ReadonlyArray<T>,
  limit: number,
): { readonly shown: ReadonlyArray<T>; readonly more: boolean } {
  return { shown: rows.slice(0, limit), more: rows.length > limit };
}
