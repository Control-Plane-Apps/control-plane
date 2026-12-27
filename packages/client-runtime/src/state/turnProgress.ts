import type {
  MessageId,
  OrchestrationLatestTurn,
  OrchestrationMessage,
  OrchestrationSession,
  OrchestrationThreadActivity,
} from "@cp/contracts";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { CoordinatorActivity } from "./coordinatorActivity.ts";
import { coordinatorThinkingSince } from "./sessionActivity.ts";

/** An unconfirmed send this old says it is still going, so it never looks stuck. */
export const SLOW_SEND_MS = 4_000;
/**
 * How long a delivered message can wait for its session to start. Past this,
 * the history of a message nobody answered must not read as work.
 */
export const START_WAIT_MS = 60_000;

/** The newest message this client sent. */
export interface PendingSend {
  readonly messageId: MessageId;
  /** This client's clock. */
  readonly sentAt: string;
  /** When this client heard that the server has it, or null while unconfirmed. */
  readonly acceptedAt: string | null;
  /** The turn already running when it was sent, or null when the thread was idle. */
  readonly behindTurnId: OrchestrationLatestTurn["turnId"] | null;
}

/** The turn a message sent now would wait behind. */
export const runningTurnId = (turn: TurnProgressThread["latestTurn"]) =>
  turn && coordinatorThinkingSince(turn) !== null ? turn.turnId : null;

export interface TurnProgress {
  readonly phase: "sending" | "reconnecting" | "waiting" | "queued" | "thinking";
  /** What the live line says in place of "Thinking" and its current step. */
  readonly activity: CoordinatorActivity | null;
  readonly since: string;
  /** When this answer can change with no new event, or null. */
  readonly recheckAt: number | null;
}

// One object per label, so events that change nothing do not re-render the line.
const line = (label: string): CoordinatorActivity => ({
  id: `turn-progress:${label}`,
  label,
  startedAt: null,
  running: true,
});
const SENDING = line("Sending");
const STILL_SENDING = line("Still sending");
const RECONNECTING = line("Reconnecting");
const WAITING = line("Waiting for connection");
const QUEUED = line("Queued, finishing the current step");

type ProgressMessage = Pick<OrchestrationMessage, "id" | "role" | "createdAt" | "source">;

export interface TurnProgressThread {
  readonly messages: readonly ProgressMessage[];
  readonly activities: readonly Pick<
    OrchestrationThreadActivity,
    "kind" | "turnId" | "createdAt" | "payload"
  >[];
  readonly session: Pick<OrchestrationSession, "status" | "updatedAt"> | null | undefined;
  readonly latestTurn:
    | Pick<
        OrchestrationLatestTurn,
        "turnId" | "state" | "requestedAt" | "startedAt" | "completedAt"
      >
    | null
    | undefined;
}

const time = (iso: string | null | undefined) => Date.parse(iso ?? "") || 0;

const field = (value: unknown, key: string) =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

/** Whether the turn has begun another step since the message, so it has moved on. */
function reachedNextStep(
  thread: TurnProgressThread,
  turnId: OrchestrationLatestTurn["turnId"],
  message: ProgressMessage,
) {
  const sentAt = time(message.createdAt);
  return (
    thread.messages
      .slice(thread.messages.lastIndexOf(message) + 1)
      .some((later) => later.role !== "user") ||
    thread.activities.some(
      (activity) =>
        activity.turnId === turnId &&
        (activity.kind === "tool.started" || activity.kind === "tool.completed") &&
        time(activity.createdAt) > sentAt &&
        // A subagent's own steps are not this turn's.
        !field(activity.payload, "agentId") &&
        !field(activity.payload, "parentToolUseId"),
    )
  );
}

/** What the server's own copy of the thread shows. Its timestamps share one clock. */
function serverProgress(
  thread: TurnProgressThread,
  send: PendingSend | null,
  now: number,
): Pick<TurnProgress, "phase" | "since" | "recheckAt"> | null {
  const { session, latestTurn } = thread;
  // An agent's report is not something the user is waiting on.
  const message = thread.messages.findLast(
    (candidate) => candidate.role === "user" && candidate.source?.kind !== "agent",
  );
  const sentAt = time(message?.createdAt);

  const since = coordinatorThinkingSince(latestTurn);
  if (latestTurn && since !== null) {
    const queued =
      message !== undefined &&
      sentAt > time(since) &&
      !reachedNextStep(thread, latestTurn.turnId, message);
    return { phase: queued ? "queued" : "thinking", since, recheckAt: null };
  }
  // The turn is requested. Starting its session can take seconds.
  if (session?.status === "starting")
    return { phase: "thinking", since: session.updatedAt, recheckAt: null };
  // The message landed just ahead of its session's first update. The wait for
  // this client's own message runs on its own clock, which can be far off the server's.
  // Before that clock hears back, a send that waited offline is only as old as its arrival.
  const own = send && send.messageId === message?.id ? send : null;
  const waitUntil =
    START_WAIT_MS + (own ? time(own.acceptedAt) || Math.max(time(own.sentAt), sentAt) : sentAt);
  if (
    message === undefined ||
    sentAt <= time(session?.updatedAt) ||
    sentAt <= time(latestTurn?.completedAt) ||
    now >= waitUntil ||
    thread.activities.some(
      (activity) =>
        activity.kind === "provider.turn.start.failed" &&
        field(activity.payload, "requestId") === message.id,
    )
  )
    return null;
  return { phase: "thinking", since: message.createdAt, recheckAt: waitUntil };
}

/**
 * The one live line under a conversation, from pressing send to the reply.
 * Null when nothing is under way. It says "Thinking" only once the server has
 * the message, so a send that never arrived cannot look like work.
 */
export function turnProgress(input: {
  readonly connection: EnvironmentConnectionPhase;
  /** Kept after delivery until a newer send, for its clock. */
  readonly send: PendingSend | null;
  readonly thread: TurnProgressThread | null | undefined;
  readonly now: number;
}): TurnProgress | null {
  const { connection, thread, now } = input;
  const send =
    input.send && !thread?.messages.some((message) => message.id === input.send?.messageId)
      ? input.send
      : null;
  const server = thread ? serverProgress(thread, input.send, now) : null;
  const since = send?.sentAt ?? server?.since;
  if (since === undefined) return null;

  if (connection !== "connected") {
    if (connection === "connecting" || connection === "reconnecting")
      return { phase: "reconnecting", activity: RECONNECTING, since, recheckAt: null };
    // Not trying to connect: only an undelivered message is waiting on it.
    return send ? { phase: "waiting", activity: WAITING, since, recheckAt: null } : null;
  }
  if (send && send.acceptedAt === null) {
    const slowAt = time(send.sentAt) + SLOW_SEND_MS;
    return now < slowAt
      ? { phase: "sending", activity: SENDING, since, recheckAt: slowAt }
      : { phase: "sending", activity: STILL_SENDING, since, recheckAt: null };
  }
  // Accepted during a turn, its message is still on the way here. The turn's own
  // step must not flash back in between. A turn the message itself began can show
  // up before the message does, so only the turn it was sent behind counts.
  if (send?.behindTurnId && server && runningTurnId(thread?.latestTurn) === send.behindTurnId)
    return { ...server, phase: "queued", activity: QUEUED };
  if (server) return { ...server, activity: server.phase === "queued" ? QUEUED : null };
  const giveUpAt = time(send?.acceptedAt) + START_WAIT_MS;
  return now < giveUpAt ? { phase: "thinking", activity: null, since, recheckAt: giveUpAt } : null;
}
