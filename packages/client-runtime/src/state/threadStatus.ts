import {
  isStatusNeedingUser,
  type ProjectAssistant,
  type StatusRemoteAgent,
  type ThreadId,
  type OrchestrationLatestTurn,
  type OrchestrationSession,
  type OrchestrationThreadShell,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";

export type SidebarThreadStatus =
  | "approval"
  | "input"
  | "working"
  | "monitoring"
  | "failed"
  | "ready";

type SidebarThreadStatusInput = Pick<
  OrchestrationThreadShell,
  "hasPendingApprovals" | "hasPendingUserInput" | "session" | "backgroundLiveness"
>;

export function resolveSidebarThreadStatus(thread: SidebarThreadStatusInput): SidebarThreadStatus {
  if (thread.hasPendingApprovals) {
    return "approval";
  }
  if (thread.hasPendingUserInput) {
    return "input";
  }
  if (thread.session?.status === "running" || thread.session?.status === "starting") {
    return "working";
  }
  // A failed session outranks lingering background liveness: the user must
  // see the failure, not a stale Working (review finding).
  if (thread.session?.status === "error") {
    return "failed";
  }
  // Background work outlives the turn: fleets read as working; monitoring
  // only when watch loops are the sole live work.
  if (thread.backgroundLiveness === "working") {
    return "working";
  }
  if (thread.backgroundLiveness === "monitoring") {
    return "monitoring";
  }
  return "ready";
}

// Most urgent first. Failed sits below working so a live turn elsewhere in a
// group still reads as work in progress.
const ROLLUP_PRIORITY: readonly SidebarThreadStatus[] = [
  "approval",
  "input",
  "working",
  "failed",
  "monitoring",
  "ready",
];

/**
 * The most urgent status in a group of threads (a collapsed folder, a
 * Project), or null for an empty group. A roll-up is static: callers never
 * pulse its dot.
 */
export function rollupSidebarThreadStatus(
  statuses: Iterable<SidebarThreadStatus>,
): SidebarThreadStatus | null {
  let rollup: SidebarThreadStatus | null = null;
  let rank = ROLLUP_PRIORITY.length;
  for (const status of statuses) {
    const statusRank = ROLLUP_PRIORITY.indexOf(status);
    if (statusRank < rank) {
      rollup = status;
      rank = statusRank;
      if (rank === 0) break;
    }
  }
  return rollup;
}

export function hasUnseenCompletion(
  thread: Pick<OrchestrationThreadShell, "latestTurn" | "quietThread"> & {
    lastVisitedAt?: string | undefined;
  },
): boolean {
  if (thread.quietThread && thread.quietThread.revision > thread.quietThread.readRevision)
    return true;
  if (thread.latestTurn?.quiet || !thread.latestTurn?.completedAt) return false;
  const completedAt = Date.parse(thread.latestTurn.completedAt);
  if (Number.isNaN(completedAt)) return false;
  if (!thread.lastVisitedAt) return false;

  const lastVisitedAt = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAt)) return true;
  return completedAt > lastVisitedAt;
}

/** A thread's status as its sidebar row shows it, with an unseen finished turn as "unread". */
export type ThreadIndicatorStatus = SidebarThreadStatus | "unread";

export function resolveThreadIndicatorStatus(
  thread: SidebarThreadStatusInput &
    Pick<OrchestrationThreadShell, "latestTurn" | "quietThread"> & {
      lastVisitedAt?: string | undefined;
    },
): ThreadIndicatorStatus {
  const status = resolveSidebarThreadStatus(thread);
  return status === "ready" && hasUnseenCompletion(thread) ? "unread" : status;
}

/**
 * The sidebar's status hues as packed 0xRRGGBB, for surfaces that cannot use
 * the Tailwind classes (the Creator Micro 2 key LEDs). These are the 500
 * shades the status dots use (AssistantStatusDot): amber approval, indigo
 * input, sky working and monitoring, red failed, emerald unread. Ready is the
 * dots' muted neutral, which a LED shows as dim white.
 */
export const THREAD_INDICATOR_STATUS_RGB: Readonly<Record<ThreadIndicatorStatus, number>> = {
  approval: 0xf59e0b,
  input: 0x6366f1,
  working: 0x0ea5e9,
  monitoring: 0x0ea5e9,
  failed: 0xef4444,
  unread: 0x10b981,
  ready: 0xffffff,
};

/** Visual states in urgency order, shared by desktop sidebar and mobile Home. */
const SIDEBAR_TITLE_PRIORITY = ["failed", "needs-you", "finished", "working", "idle"] as const;
export type SidebarTitleState = (typeof SIDEBAR_TITLE_PRIORITY)[number];

export const SIDEBAR_TITLE_LABEL: Readonly<Record<SidebarTitleState, string>> = {
  failed: "Failed",
  "needs-you": "Needs you",
  finished: "Finished, not opened",
  working: "Working",
  idle: "Idle",
};

type SidebarTitleThread = Pick<
  OrchestrationThreadShell,
  "hasPendingApprovals" | "hasPendingUserInput" | "backgroundLiveness"
> & {
  readonly id?: ThreadId;
  readonly remoteAgent?: StatusRemoteAgent;
  readonly hasActionableProposedPlan?: boolean;
  readonly session: Pick<OrchestrationSession, "status" | "lastError" | "updatedAt"> | null;
  readonly quietThread?: OrchestrationThreadShell["quietThread"];
  readonly latestTurn: Pick<OrchestrationLatestTurn, "state" | "completedAt" | "quiet"> | null;
};

/** Timestamp acknowledged by opening this thread, including failures outside a turn. */
export function sidebarThreadReadAt(
  thread: Pick<SidebarTitleThread, "session" | "latestTurn">,
): string | null {
  const completedAt = thread.latestTurn?.completedAt ?? null;
  const session = thread.session;
  const failedAt =
    session?.status === "error" || (session?.status === "stopped" && session.lastError)
      ? session.updatedAt
      : null;
  if (failedAt && (!completedAt || Date.parse(failedAt) > Date.parse(completedAt))) return failedAt;
  return completedAt;
}

export function resolveSidebarTitleState(
  thread: SidebarTitleThread,
  lastVisitedAt?: string | null,
  isOpen = false,
  project?: {
    readonly assistant?:
      | Pick<ProjectAssistant, "statuses" | "coordinatorThreadId">
      | null
      | undefined;
  } | null,
): SidebarTitleState {
  const { latestTurn, session } = thread;
  const visit = lastVisitedAt ? Date.parse(lastVisitedAt) : NaN;
  const unseen = (at: string | null | undefined) =>
    !isOpen && at != null && (Number.isNaN(visit) || Date.parse(at) > visit);
  if (
    (latestTurn?.state === "error" && unseen(latestTurn.completedAt)) ||
    ((session?.status === "error" || (session?.status === "stopped" && session.lastError)) &&
      unseen(session.updatedAt))
  )
    return "failed";
  const assistant = project?.assistant;
  const linkedQuestion =
    thread.id !== undefined &&
    assistant?.statuses?.some((status) => {
      if (!isStatusNeedingUser(status)) return false;
      const matchesWorker = status.remoteAgents?.filter((agent) => agent.threadId === thread.id);
      if (thread.remoteAgent) {
        return matchesWorker?.some((agent) => agent.machineId === thread.remoteAgent?.machineId);
      }
      return (
        thread.id === assistant.coordinatorThreadId ||
        (!matchesWorker?.length && status.agents?.some((id) => id === thread.id))
      );
    });
  if (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.hasActionableProposedPlan ||
    linkedQuestion
  )
    return "needs-you";
  if (
    !isOpen &&
    thread.quietThread &&
    thread.quietThread.revision > thread.quietThread.readRevision
  )
    return "finished";
  if (!latestTurn?.quiet && latestTurn?.state === "completed" && unseen(latestTurn.completedAt))
    return "finished";
  if (
    session?.status === "running" ||
    session?.status === "starting" ||
    latestTurn?.state === "running" ||
    thread.backgroundLiveness === "working" ||
    thread.backgroundLiveness === "monitoring"
  )
    return "working";
  return "idle";
}

export function rollupSidebarTitleState(states: Iterable<SidebarTitleState>): SidebarTitleState {
  let rank = SIDEBAR_TITLE_PRIORITY.length - 1;
  for (const state of states) {
    rank = Math.min(rank, SIDEBAR_TITLE_PRIORITY.indexOf(state));
    if (rank === 0) break;
  }
  return SIDEBAR_TITLE_PRIORITY[rank]!;
}

/** Rebuild the live indicator from this thread's events, including after replay. */
export function isContextCompacting(
  activities: readonly Pick<
    OrchestrationThreadActivity,
    "kind" | "turnId" | "createdAt" | "sequence"
  >[],
  session: Pick<OrchestrationSession, "status" | "activeTurnId" | "updatedAt"> | null | undefined,
  latest: Pick<OrchestrationLatestTurn, "turnId" | "state" | "requestedAt"> | null | undefined,
) {
  if (session?.status !== "running" && session?.status !== "starting") return false;
  const active = session.activeTurnId;
  if (active && latest?.turnId === active && latest.state !== "running") return false;

  // Snapshots and streamed activities can arrive in different orders. Prefer
  // sequence within a turn and let the terminal event win timestamp ties.
  let last: (typeof activities)[number] | undefined;
  for (const event of activities) {
    if (
      event.kind !== "context-compaction.started" &&
      event.kind !== "context-compaction" &&
      event.kind !== "context-compaction.ended" &&
      event.kind !== "context-compaction.failed" &&
      event.kind !== "provider.turn.start.failed" &&
      event.kind !== "runtime.error"
    )
      continue;
    if (event.turnId && event.turnId !== active) continue;
    if (!event.turnId) {
      // Unscoped manual requests do not own a turn. A later dispatch must
      // not revive an abandoned request, even when provider sequences reset.
      const boundary = active ? latest?.requestedAt : session.updatedAt;
      if (boundary && Date.parse(event.createdAt) < Date.parse(boundary)) continue;
    }
    const order =
      last && last.sequence !== undefined && event.sequence !== undefined
        ? event.sequence - last.sequence
        : last
          ? Date.parse(event.createdAt) - Date.parse(last.createdAt)
          : 1;
    if (order > 0 || (order === 0 && event.kind !== "context-compaction.started")) last = event;
  }
  return last?.kind === "context-compaction.started";
}
