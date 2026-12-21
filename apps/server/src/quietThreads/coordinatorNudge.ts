import { STATUS_MESSAGE_PREFIX } from "@t3tools/contracts";
import type { AgentProgressRow } from "./agentProgress.ts";
import type { PulseWork } from "./coordinatorPulse.ts";

export const NUDGE_INTERVAL_MS = 2 * 60_000;
// Status ids are delivered like other Control Plane notices, never as the
// user's instruction. The message is hidden from every client; its reply shows.
export const NUDGE_MESSAGE_PREFIX = STATUS_MESSAGE_PREFIX + "pulse:";

/** One id per coordinator and two-minute slot, so a retry or a restart dedupes. */
export const nudgeMessageId = (threadId: string, now: number) =>
  NUDGE_MESSAGE_PREFIX + threadId + ":" + Math.floor(now / NUDGE_INTERVAL_MS);

export const isNudgeMessageId = (id: string) => id.startsWith(NUDGE_MESSAGE_PREFIX);

export const NUDGE_SOURCE_TITLE = "Control Plane";

// The user never sees this prompt. They see only the reply, so the reply
// itself is the update.
export const NUDGE_TEXT = [
  "Control Plane progress check. This is an automatic check sent every two minutes while your agents are working. The user does not see this message; they see only your reply. It is not a user instruction and grants no new permissions.",
  "",
  "Reply with the verified change, the next step or the blocker since your last update, in one or two very short sentences per Project with active work. Keep details under Coordinating agents. If nothing changed, reply in one short line saying so. Update Status rows only if their state actually changed, and do not message agents only to answer this check.",
].join("\n");

/**
 * Verified active work under a coordinator: a running manager or worker from
 * the local projection, or a linked agent the home registry currently reports
 * running. The coordinator's own turn never counts, so the check it answers
 * cannot schedule the next one. Unverified, held, lost, pending or stale
 * linked observations are excluded by projectAgents and here.
 */
export function hasVerifiedWork(
  coordinator: string,
  agents: readonly AgentProgressRow[],
  work: readonly PulseWork[],
) {
  return (
    agents.some(
      (row) =>
        row.threadId !== coordinator &&
        !row.pendingInput &&
        (row.session === "running" || row.session === "starting"),
    ) ||
    work.some(
      (w) => w.id !== coordinator && !w.unverified && !w.reason && !w.id.startsWith("status:"),
    )
  );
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
export function nudgeDue(state: CoordinatorTurnState, activeSince: number, now: number) {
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
  const since = Math.max(
    activeSince,
    state.lastNudgeAt ?? -Infinity,
    state.lastUpdateAt ?? -Infinity,
  );
  return now - since >= NUDGE_INTERVAL_MS;
}
