import {
  isStatusStale,
  sortProjectStatuses,
  statusKindOf,
  type statusMark,
  visibleProjectStatuses,
  type ProjectStatus,
  type OrchestrationThreadShell,
  type ThreadPullRequestLink,
  type AssistantNeedsYouEntry,
  type AssistantStatusBoard,
} from "@cp/contracts";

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

// Summary item pages: one row opens one thing, and the panel title leads back.

/** A page the Summary can show in place of its sections. */
export type SummaryPage =
  | { readonly kind: "item"; readonly statusId: string; readonly fromGroup?: string }
  | { readonly kind: "group"; readonly label: string }
  | { readonly kind: "all" }
  | { readonly kind: "agents" };

/** What the panel title reads while a page is open: the way back. */
export function summaryPageBackLabel(page: SummaryPage): string {
  return page.kind === "item" && page.fromGroup !== undefined ? page.fromGroup : "Summary";
}

/** The page before this one: an item opened from a group goes back to it. */
export function summaryPageParent(page: SummaryPage): SummaryPage | null {
  return page.kind === "item" && page.fromGroup !== undefined
    ? { kind: "group", label: page.fromGroup }
    : null;
}

/**
 * What a Waiting on row opens: the group's items, or the item itself when it
 * is the only one.
 */
export function summaryWaitingGroupPage(group: SummaryWaitingGroup): SummaryPage {
  return group.statusIds.length === 1
    ? { kind: "item", statusId: group.statusIds[0]! }
    : { kind: "group", label: group.label };
}

export type SummaryWorkGroup = "working" | "waiting" | "queued" | "finished";

export const SUMMARY_WORK_GROUP_LABEL: Record<SummaryWorkGroup, string> = {
  working: "Working",
  waiting: "Waiting",
  queued: "Queued",
  finished: "Finished",
};

type SummaryWorkStatus = SummaryStatus & Pick<ProjectStatus, "scheduleId" | "doneAt" | "updatedAt">;

/**
 * View all: every piece of work, one line each, grouped Working, Waiting,
 * Queued and Finished, empty groups left out. Finished ones (checked off
 * included) come newest first.
 */
export function summaryAllWork<T extends SummaryWorkStatus>(
  statuses: ReadonlyArray<T>,
): ReadonlyArray<{ readonly group: SummaryWorkGroup; readonly statuses: ReadonlyArray<T> }> {
  const visible = sortProjectStatuses(visibleProjectStatuses(statuses));
  // Hermes-safe: filter returns a copy, so sort it in place.
  const finished = statuses
    .filter(
      (status) =>
        status.scheduleId === undefined &&
        (status.state === "done" || statusKindOf(status) === "done"),
    )
    .sort(
      (left, right) =>
        Date.parse(right.doneAt ?? right.updatedAt) - Date.parse(left.doneAt ?? left.updatedAt),
    );
  const groups: Array<[SummaryWorkGroup, ReadonlyArray<T>]> = [
    ["working", summaryWorking(statuses)],
    ["waiting", visible.filter((status) => statusKindOf(status) === "waiting")],
    ["queued", visible.filter((status) => statusKindOf(status) === "queued")],
    ["finished", finished],
  ];
  return groups
    .filter(([, members]) => members.length > 0)
    .map(([group, members]) => ({ group, statuses: members }));
}

/**
 * After 3 days without news an item asks for an update instead of a
 * question. Finished work never does.
 */
export function summaryAsksForUpdate(
  status: Pick<ProjectStatus, "state" | "kind" | "decision" | "updatedAt">,
  nowMs: number,
): boolean {
  return statusKindOf(status) !== "done" && isStatusStale(status.updatedAt, nowMs);
}

/** "now", "12m", "3h", "2d": how long something has been in its state. */
export function summaryAgeShort(since: string | null | undefined, nowMs: number): string {
  const at = since == null ? Number.NaN : Date.parse(since);
  if (!Number.isFinite(at)) return "";
  const minutes = Math.floor((nowMs - at) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** "just now", "12 minutes", "1 hour", "2 days": how long an item has waited. */
export function summaryAgeLong(since: string | null | undefined, nowMs: number): string {
  const at = since == null ? Number.NaN : Date.parse(since);
  if (!Number.isFinite(at)) return "";
  const minutes = Math.floor((nowMs - at) / 60_000);
  const unit = (count: number, name: string) => `${count} ${name}${count === 1 ? "" : "s"}`;
  if (minutes < 1) return "just now";
  if (minutes < 60) return unit(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return unit(hours, "hour");
  return unit(Math.floor(hours / 24), "day");
}

/**
 * Who is on an item: its linked agent threads this client can see, working
 * ones first. Working reads how long the turn has run, finished when it ended.
 */
export function summaryItemAgents<T extends SummaryAgentShell & { readonly title: string }>(
  agentIds: ReadonlyArray<string> | undefined,
  threadsById: ReadonlyMap<string, T>,
): ReadonlyArray<{ readonly thread: T; readonly working: boolean; readonly since: string | null }> {
  const rows: Array<{ thread: T; working: boolean; since: string | null }> = [];
  for (const id of agentIds ?? []) {
    const thread = threadsById.get(id);
    if (thread === undefined) continue;
    const status = resolveSidebarThreadStatus(thread);
    const working = status === "working" || status === "monitoring";
    const turn = thread.latestTurn;
    rows.push({
      thread,
      working,
      since: working ? (turn?.startedAt ?? turn?.requestedAt ?? null) : (turn?.completedAt ?? null),
    });
  }
  return [...rows.filter((row) => row.working), ...rows.filter((row) => !row.working)];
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

export function statusAttention(stages: readonly string[]) {
  if (stages.includes("stuck")) return { symbol: "!", label: "Action needed", color: "#dc2626" };
  if (stages.includes("question"))
    return { symbol: "?", label: "Question waiting", color: "#bd5100" };
  return null;
}

// Bring a linked question to the top without changing the order of its siblings.
export function targetedQuestions<T extends { openedAt: string }>(
  questions: T[],
  openedAt?: string,
) {
  const index = openedAt ? questions.findIndex((q) => q.openedAt === openedAt) : -1;
  return index > 0
    ? [
        ...questions.slice(index, index + 1),
        ...questions.slice(0, index),
        ...questions.slice(index + 1),
      ]
    : questions;
}

export interface StatusCardTarget {
  readonly next?: boolean;
  readonly statusId?: string | undefined;
  readonly openedAt?: string | undefined;
}

// Count visible lines across both tabs, even when one line has several questions.
export function statusHeaderTarget(
  lines: readonly {
    row: ProjectStatus;
    stage: string;
    questions: readonly { openedAt: string }[];
  }[],
): StatusCardTarget {
  const pending = lines.filter((l) => l.stage === "question" || l.stage === "stuck");
  const first = pending[0];
  if (!first) return {};
  if (pending.length === 1) {
    return { statusId: first.row.id, openedAt: first.questions[0]?.openedAt };
  }
  const preferred = pending.find((l) => l.stage === "stuck") ?? first;
  return { next: !!preferred.row.nextDeploy };
}

// A link to a replaced question must never select its successor.
export function statusCardDestination(rows: readonly ProjectStatus[], target: StatusCardTarget) {
  const row = rows.find((item) => item.id === target.statusId);
  if (
    row &&
    (!target.openedAt ||
      (row.questions ?? (row.decision ? [row.decision] : [])).some(
        (q) =>
          q.openedAt === target.openedAt && !q.answeredAt && !q.heldAt && q.response === undefined,
      ))
  )
    return { id: row.id, next: !!row.nextDeploy };
  return {
    next: target.next ?? rows.some((row) => row.nextDeploy && !row.dismissedAt && !row.scheduleId),
  };
}

// The line page can unmount while its message is in flight. Keep the retry ID
// with that draft until the coordinator acknowledges it or its text changes.
export function statusReplies(uuid: () => string) {
  type Draft = { text: string; id?: string; state?: "Sending" | "Sent" | "Queued" | "Retry" };
  const empty: Draft = { text: "" };
  const drafts = new Map<string, Draft>();
  const listeners = new Set<() => void>();
  const read = (key: string) => drafts.get(key) ?? empty;
  function write(key: string, draft: Draft) {
    if (!draft.text && !draft.state) drafts.delete(key);
    else drafts.set(key, draft);
    for (const notify of listeners) notify();
  }
  return {
    read,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    edit(key: string, text: string) {
      if (read(key).state !== "Sending") write(key, { text });
    },
    async send(key: string, deliver: (text: string, id: string) => Promise<{ queued: boolean }>) {
      const draft = read(key);
      if (!draft.text.trim() || draft.state === "Sending") return;
      const id = draft.id ?? uuid();
      write(key, { ...draft, id, state: "Sending" });
      try {
        const result = await deliver(draft.text.trim(), id);
        if (typeof result?.queued !== "boolean") throw new Error("Missing confirmation");
        write(key, { text: "", state: result.queued ? "Queued" : "Sent" });
      } catch {
        write(key, { ...draft, id, state: "Retry" });
      }
    },
  };
}

// Use the same visible rows and marks as the list, including answered and held questions.
export function inactiveStatusDot<T>(
  lines: readonly T[],
  otherMark: (line: T) => ReturnType<typeof statusMark> | undefined,
) {
  let question = false;
  for (const line of lines) {
    const mark = otherMark(line);
    if (mark === "stuck") return { color: "stuck", label: "action required" } as const;
    if (mark === "question") question = true;
  }
  return question ? ({ color: "question", label: "question waiting" } as const) : undefined;
}
