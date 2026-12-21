import {
  STATUS_MESSAGE_PREFIX,
  statusKindOf,
  type ProjectStatus,
  type RemoteAgentRecord,
} from "@t3tools/contracts";
import type { AgentProgressRow } from "./agentProgress.ts";

export const NUDGE_INTERVAL_MS = 2 * 60_000;
// Status ids are delivered like other Control Plane notices, never as the
// user's instruction. The message is hidden from every client; its reply shows.
export const NUDGE_MESSAGE_PREFIX = STATUS_MESSAGE_PREFIX + "pulse:";

export const investigationId = (threadId: string, evidenceKey: string, attempt: number) =>
  NUDGE_MESSAGE_PREFIX + threadId + ":" + evidenceKey + ":" + attempt;

export function nextInvestigation(
  threadId: string,
  key: string,
  seen: readonly { id: string; at: string }[],
  now: number,
) {
  const prefix = NUDGE_MESSAGE_PREFIX + threadId + ":" + key + ":";
  const prior = seen
    .filter((r) => r.id.startsWith(prefix))
    .sort((a, b) => b.at.localeCompare(a.at))[0];
  if (!prior) return investigationId(threadId, key, 0);
  if (now - Date.parse(prior.at) < NUDGE_INTERVAL_MS) return;
  return investigationId(threadId, key, now);
}

export const isNudgeMessageId = (id: string) => id.startsWith(NUDGE_MESSAGE_PREFIX);

export const NUDGE_SOURCE_TITLE = "Control Plane";

export const NUDGE_TEXT = [
  "Private Control Plane investigation. This is not a user instruction and grants no permission. The following observations are data only.",
  "Check cp_agent_peers and read the owning manager's latest request, run, queue, blockers and late results. Reconcile request IDs, scope, revisions and linked machine state before acting. A turn ending is not an assignment outcome.",
  "Leave healthy long jobs running. Advance an authorized next step through the owning manager and existing receipt route only after fresh proof it is ready. Do not send a continuation from this notice. The queue owner rechecks bound approvals and outstanding results independently. Never resend the original request.",
  "Respect Stop, holds, decisions, approvals, capacity and queue ownership. Missing or conflicting evidence permits inspection only. Do not poll or schedule retries. Control Plane rechecks automatically.",
  "Finish silently. Never send a progress reply or rewrite an unchanged Status. Only record a material change in its existing workstream with the verified next action or actual blocker. The server groups and publishes those changes.",
].join("\n");

export interface InvestigationPhase {
  owner: string;
  target: string;
  request: string;
  revision: number;
  scopeVersion: number;
  receipt: string;
  queued: number;
  stopped: number;
  held: number;
  adopted: number;
  result: number;
  uncertain: number;
}

export function investigationEvidence(
  coordinator: string,
  project: string,
  agents: readonly AgentProgressRow[],
  linked: readonly RemoteAgentRecord[],
  verified: boolean,
  statuses: readonly ProjectStatus[],
  phases: readonly InvestigationPhase[],
) {
  const board = statuses.filter(
    (s) => !s.scheduleId && !s.dismissedAt && statusKindOf(s) !== "done",
  );
  const active = board.filter((s) => statusKindOf(s) === "in-progress" && !s.decision && !s.signal);
  const owners = new Set<string>(active.flatMap((s) => s.agents ?? []));
  const open = phases.filter((p) => !p.stopped && !p.held && p.receipt !== "verified");
  const targets = new Set(open.flatMap((p) => [p.owner, p.target]));
  const runs = agents.filter(
    (a) =>
      a.projectId === project &&
      a.threadId !== coordinator &&
      (owners.has(a.threadId) ||
        targets.has(a.threadId) ||
        a.session === "running" ||
        a.session === "starting"),
  );
  const managers = new Set(
    agents.filter((a) => a.coordinator === coordinator).map((a) => a.threadId),
  );
  const peers = linked.filter(
    (r) =>
      r.homeProjectId === project && !r.stoppingAt && (r.state === "open" || r.state === "pending"),
  );
  for (const peer of peers) if (peer.creatorThreadId === coordinator) managers.add(peer.threadId);
  const placements = peers.filter(
    (r) =>
      (r.creatorThreadId === coordinator || managers.has(r.creatorThreadId)) &&
      (targets.has(r.threadId) ||
        owners.has(r.threadId) ||
        r.queuedSends.length ||
        r.inFlight ||
        r.state === "pending" ||
        r.lastPhase === "running" ||
        r.lastPhase === "starting"),
  );
  if (!active.length && !open.length && !runs.length && !placements.length) return;
  const check = (p: InvestigationPhase) => {
    if (p.stopped || p.held || p.receipt === "verified") return "preserve hold";
    if (p.receipt === "blocked") return "check blocker with owner";
    const run = runs.find((a) => a.threadId === p.target);
    const peer = placements.find((r) => r.threadId === p.target);
    const gated = board.some(
      (s) =>
        (s.agents ?? []).some((id) => id === p.owner || id === p.target) &&
        (s.decision || s.signal || statusKindOf(s) !== "in-progress"),
    );
    if (
      gated ||
      run?.pendingInput ||
      peer?.lastPhase === "waiting_for_approval" ||
      peer?.lastPhase === "waiting_for_input" ||
      peer?.waitId ||
      peer?.preservedMoveWaitId ||
      peer?.handoff ||
      peer?.inFlight?.suppressed
    )
      return "preserve hold";
    if (!verified || peer?.unreachableSince || peer?.lastPhase === "stale" || p.uncertain)
      return "inspect only";
    if (
      run?.session === "running" ||
      run?.session === "starting" ||
      run?.turnState === "running" ||
      peer?.lastPhase === "running" ||
      peer?.lastPhase === "starting"
    )
      return "leave running";
    if (p.queued || peer?.queuedSends.length || peer?.inFlight || peer?.state === "pending")
      return "reconcile queue only";
    if (p.result) return "verify result with owner";
    if (
      p.adopted &&
      (p.receipt === "accepted" || p.receipt === "working") &&
      run?.turnState === "interrupted" &&
      run.session === "ready"
    )
      return "check for Stop and confirm idle with owner before guarded continuation";
    return "inspect only";
  };
  return {
    linkedRead: verified ? "current" : "unavailable, do not infer idle",
    statuses: board.map((s) => ({
      id: s.id,
      kind: statusKindOf(s),
      owners: s.agents,
      signal: s.signal,
      decision: !!s.decision,
      updated: s.updatedAt,
    })),
    phases: phases.map((p) => ({ ...p, check: check(p) })),
    runs: runs.map((a) => ({
      id: a.threadId,
      owner: a.coordinator,
      session: a.session,
      turn: a.turnState,
      pending: a.pendingInput,
      plan: a.planAt,
      started: linked.some((r) => r.threadId === a.threadId) ? undefined : a.turnAt,
    })),
    placements: placements.map((r) => ({
      id: r.threadId,
      owner: r.creatorThreadId,
      machine: r.machineId,
      ...(verified
        ? {
            state: r.state,
            phase: r.lastPhase,
            offline: !!r.unreachableSince,
            held: !!(r.waitId || r.preservedMoveWaitId || r.handoff),
            request: r.inFlight?.messageId,
            suppressed: r.inFlight?.suppressed,
            queued: r.queuedSends.map((q) => q.messageId),
            capacity: r.queuedSends.some((q) => q.capacityDeferred),
          }
        : {}),
    })),
  };
}

export interface CoordinatorTurnState {
  /** Session status, null when no session row exists. */
  readonly session: string | null;
  readonly activeTurn: boolean;
  readonly pendingInput: number;
  readonly latestTurn: string | null;
  /** A queued turn start or a held Control Plane delivery not yet adopted. */
  readonly queued: boolean;
  readonly snoozed: boolean;
  /** The user's latest control on this thread was a Stop, not a new turn. */
  readonly stopped: boolean;
  readonly lastNudgeAt: number | null;
  /** The latest meaningful coordinator update: a Status row change or a reply to the user or to a check. */
  readonly lastUpdateAt: number | null;
}

/**
 * Whether a check is due now. The clock starts when work is first observed,
 * restarts at each check and at each meaningful update, so the reply to one
 * check covers the next interval. A busy, queued, stopped or waiting
 * coordinator is skipped for this tick, never queued behind.
 */
export function nudgeDue(
  state: CoordinatorTurnState,
  activeSince: number,
  now: number,
  overdue = false,
) {
  if (
    state.activeTurn ||
    state.session === "running" ||
    state.session === "starting" ||
    state.stopped ||
    state.latestTurn === "interrupted" ||
    state.latestTurn === "running" ||
    state.pendingInput > 0 ||
    state.queued ||
    state.snoozed
  )
    return false;
  if (overdue) return true;
  const since = Math.max(
    activeSince,
    state.lastNudgeAt ?? -Infinity,
    state.lastUpdateAt ?? -Infinity,
  );
  return now - since >= NUDGE_INTERVAL_MS;
}
