/**
 * Pure rules for agents that run on a linked machine: when a request is done,
 * and what phase an agent reads as. Everything reads
 * the peer's own timestamps, never the home clock. Fork-owned; see
 * docs/internals/multi-machine-agents.md.
 *
 * @module remoteAgentState
 */
import {
  isRunningAgent,
  type OrchestrationThread,
  type OrchestrationThreadShell,
  type RemoteAgentRecord,
} from "@cp/contracts";

import { agentPushId, CUT_OFF_BY_RESTART } from "../orchestration/agentProtocol.ts";
import type { AgentResultOutcome } from "../orchestration/agentPushes.ts";
import type { AgentPhase } from "./agentPhase.ts";

/**
 * How far after the home reservation a legacy peer thread may have been
 * stamped. Before linked creates kept the home time (December 17, 2026), the
 * peer stamped its thread on receipt, a moment after the home reservation.
 */
export const LEGACY_PEER_CREATED_AT_WINDOW_MS = 60_000;

/**
 * Whether a peer thread's `createdAt` identifies this record's thread for a
 * terminal Stop or Settle. A stored `peerCreatedAt` must match exactly. A
 * record without one accepts its home time or a peer time shortly after it,
 * never before. Anything that starts or resumes work keeps the exact check.
 */
export function matchesLifecyclePeerCreatedAt(
  record: Pick<RemoteAgentRecord, "createdAt" | "peerCreatedAt">,
  observed: string,
): boolean {
  if (record.peerCreatedAt != null) return observed === record.peerCreatedAt;
  if (observed === record.createdAt) return true;
  const home = Date.parse(record.createdAt);
  const peer = Date.parse(observed);
  return (
    Number.isFinite(home) &&
    Number.isFinite(peer) &&
    peer >= home &&
    peer - home <= LEGACY_PEER_CREATED_AT_WINDOW_MS
  );
}

export const isActivePlacement = (record: RemoteAgentRecord) =>
  record.state === "open" &&
  record.endedAt === null &&
  record.lastPhase !== "stale" &&
  !record.waitId &&
  !record.preservedMoveWaitId &&
  !record.unreachableSince &&
  !record.stoppingAt &&
  !record.handoff &&
  !record.inFlight?.suppressed;

export const isActiveManager = (record: RemoteAgentRecord, coordinator: string) =>
  record.manager === true && record.creatorThreadId === coordinator && isActivePlacement(record);

// A result delivered to a placed manager retains the child as its sender.
// Its home, not a predecessor guessed from the path, owns the return route.
export function managerReport(record: RemoteAgentRecord, requestId: string) {
  if (!record.manager || !record.firstMessageAccepted || !record.firstMessageId) return;
  const prefix = `cp-remote-send:${record.threadId}:result:`;
  if (!requestId.startsWith(prefix)) return;
  const push = record.resultReceipts?.find((id) => prefix + encodeURIComponent(id) === requestId);
  const binding = push && record.resultAssignments?.[push];
  if (
    !push ||
    !binding ||
    binding.assignment !== record.firstMessageId ||
    !push.startsWith(agentPushId(binding.child, "")) ||
    binding.child === record.creatorThreadId ||
    binding.child === record.threadId
  )
    return;
  return binding.child;
}

/** The slice of a peer thread's shell the bridge reads. */
export type PeerThreadView = Pick<
  OrchestrationThreadShell,
  | "latestTurn"
  | "session"
  | "sessionStop"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "latestUserMessageAt"
  | "backgroundLiveness"
>;

export type RequestVerdict =
  | { readonly kind: "waiting" }
  | {
      readonly kind: "done";
      readonly outcome: AgentResultOutcome;
      /**
       * No turn took the request and its session is down. The caller looks for the
       * recorded failure, and waits `UNRECORDED_START_FAILURE_MS` when there is none.
       */
      readonly startFailure: boolean;
    };

/** A stopped session with no turn this soon after the send may still be starting. */
export const REMOTE_START_GRACE_MS = 15_000;

/**
 * How long a request may show a session that is down, with no turn, before it
 * counts as failed to start when its machine recorded no failure and no Stop.
 * That machine may still be about to start it: the session of an earlier turn
 * stays down until then, and so does every session right after a restart.
 */
export const UNRECORDED_START_FAILURE_MS = 2 * 60_000;

/** The most it waits in all while short link failures keep starting that time again. */
export const UNRECORDED_START_LIMIT_MS = 10 * 60_000;

/** How long a repeated request waits for a turn that the peer's thread no longer shows. */
export const REPEATED_REQUEST_GRACE_MS = 2 * 60_000;

/**
 * Whether a turn took the thread's latest message: it started from that message,
 * or was still running when the message joined it. The peer stamps all these times.
 */
export function latestMessageRan(
  thread: Pick<PeerThreadView, "latestTurn" | "latestUserMessageAt">,
): boolean {
  if (thread.latestTurn === null || thread.latestUserMessageAt === null) return false;
  const sentAt = Date.parse(thread.latestUserMessageAt);
  const { requestedAt, completedAt } = thread.latestTurn;
  return [requestedAt, completedAt].some((at) => at !== null && Date.parse(at) >= sentAt);
}

/** Why a request did not start. That a restart cut off the turn before it is not the reason. */
export const startError = ({ session }: PeerThreadView) =>
  session?.lastError === CUT_OFF_BY_RESTART ? null : (session?.lastError ?? null);

/**
 * Whether the request in flight has finished. A request is matched to its
 * turn by `baselineTurnId`, the peer thread's latest turn before the request
 * was sent, because the peer stores its own message times and does not report
 * which message started a turn. `sentAgeMs` is measured on the home clock and
 * only bounds how long a stopped session may still be starting. The turn of a
 * `repeated` request may be the baseline itself, or gone after a reset.
 */
export function judgeRequest(input: {
  readonly baselineTurnId: string | null;
  readonly thread: PeerThreadView;
  readonly sentAgeMs: number;
  readonly repeated?: boolean | undefined;
}): RequestVerdict {
  const { thread, baselineTurnId } = input;
  const status = thread.session?.status;
  if (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    status === "starting" ||
    status === "running"
  ) {
    return { kind: "waiting" };
  }
  const turn = thread.latestTurn;
  if (turn !== null && turn.turnId !== baselineTurnId) {
    switch (turn.state) {
      case "running":
        return { kind: "waiting" };
      case "completed":
        return { kind: "done", outcome: { kind: "finished" }, startFailure: false };
      case "error":
        return {
          kind: "done",
          outcome: { kind: "failed", lastError: thread.session?.lastError ?? null },
          startFailure: false,
        };
      case "interrupted":
        return { kind: "done", outcome: { kind: "stopped" }, startFailure: false };
    }
  }
  // The linked machine resumes this turn after a restart. The request waits behind it.
  if (turn?.state === "running" && (status === "ready" || status === "idle")) {
    return { kind: "waiting" };
  }
  if (input.repeated && (latestMessageRan(thread) || input.sentAgeMs > REPEATED_REQUEST_GRACE_MS))
    return { kind: "done", outcome: { kind: "finished" }, startFailure: false };
  // No turn took the request: the start failed, or the agent was stopped first.
  if (
    status === "error" ||
    ((status === "stopped" || status === "interrupted") && input.sentAgeMs > REMOTE_START_GRACE_MS)
  ) {
    return {
      kind: "done",
      outcome: { kind: "failed-to-start", detail: startError(thread) },
      startFailure: true,
    };
  }
  return { kind: "waiting" };
}

/**
 * A remote agent's phase from its peer thread; `stale` when the machine is
 * unreachable. `requestPending` is a request in flight that `judgeRequest`
 * still reads as waiting, so a send the peer has not started yet reads as
 * starting.
 */
export function remotePhase(input: {
  readonly thread: PeerThreadView | null;
  readonly reachable: boolean;
  readonly requestPending: boolean;
}): AgentPhase {
  const { thread } = input;
  if (!input.reachable || thread === null) return "stale";
  if (thread.hasPendingApprovals) return "waiting_for_approval";
  if (thread.hasPendingUserInput) return "waiting_for_input";
  const status = thread.session?.status;
  if (status === "starting") return "starting";
  if (status === "running") return "running";
  if (status === "error") return "failed";
  if (thread.backgroundLiveness === "working" || thread.backgroundLiveness === "monitoring")
    return "running";
  if (input.requestPending) return "starting";
  if (thread.latestTurn?.state === "error") return "failed";
  if (thread.latestTurn?.state === "completed") return "completed";
  return "idle";
}

/** For the local machine, whose threads carry the home clock. */
export function isThreadBusy(thread: PeerThreadView): boolean {
  return isRunningAgent(thread);
}

export type RemoteReadState = "queued" | "running" | "completed" | "failed" | "interrupted";

export interface RemoteReadTurn {
  readonly state: RemoteReadState;
  readonly request: string;
  readonly result: string | null;
}

/**
 * The latest `limit` requests of a peer thread, oldest first, for
 * `cp_agent_read`. Over HTTP only the latest turn has a state, so earlier
 * requests read as completed when they got a reply and interrupted when not.
 * A streaming reply is still being written and does not count as a result.
 */
export function remoteReadTurns(input: {
  readonly messages: ReadonlyArray<{
    readonly role: string;
    readonly text: string;
    readonly streaming: boolean;
  }>;
  readonly latestTurnState: "running" | "completed" | "error" | "interrupted" | null;
  readonly limit: number;
}): ReadonlyArray<RemoteReadTurn> {
  const groups: Array<{ request: string; result: string | null }> = [];
  for (const message of input.messages) {
    if (message.role === "user") {
      groups.push({ request: message.text, result: null });
    } else if (
      message.role === "assistant" &&
      groups.length > 0 &&
      !message.streaming &&
      message.text.trim().length > 0
    ) {
      groups[groups.length - 1]!.result = message.text;
    }
  }
  const latest: RemoteReadState =
    input.latestTurnState === null
      ? "queued"
      : input.latestTurnState === "error"
        ? "failed"
        : input.latestTurnState;
  return groups
    .map((group, index): RemoteReadTurn => ({
      state:
        index === groups.length - 1 ? latest : group.result === null ? "interrupted" : "completed",
      request: group.request,
      result: group.result,
    }))
    .slice(-input.limit);
}

/**
 * Undefined means the page cannot establish the result. Null means we saw
 * the request and its turn ended without a final message.
 */
export function remoteResultText(input: {
  readonly messages: ReadonlyArray<{
    readonly id: string;
    readonly role: string;
    readonly text: string;
    readonly streaming: boolean;
    readonly turnId?: string | null;
    readonly source?: OrchestrationThread["messages"][number]["source"];
  }>;
  readonly requestMessageId: string;
  readonly answers?: NonNullable<RemoteAgentRecord["inFlight"]>["answers"];
  readonly latestTurn?: PeerThreadView["latestTurn"];
  /** Exact historical association from the peer's bounded projection. */
  readonly requestTurnId?: string | undefined;
}): string | null | undefined {
  const at = input.messages.findIndex(
    (message) => message.role === "user" && message.id === input.requestMessageId,
  );
  if (at === -1) return undefined;
  // An answer to a worker's question steers the same running turn. Any
  // other user message starts a separate response window.
  const after = input.messages.slice(at + 1);
  let index = 0;
  const next = after.findIndex((m) => {
    if (m.role !== "user") return false;
    const receipt = input.answers?.[index++];
    return (
      !receipt ||
      receipt.messageId !== m.id ||
      receipt.turnId !== input.requestTurnId ||
      m.source?.kind !== "agent" ||
      m.source.threadId !== receipt.sender ||
      m.source.answerTurnId !== receipt.turnId
    );
  });
  if (
    input.answers?.length &&
    (index < input.answers.length || (next >= 0 && index <= input.answers.length))
  )
    return undefined;
  const window = next < 0 ? after : after.slice(0, next);
  // Some windows contain turn-linked assistant rows but omit the turnless
  // user row between them. Their order alone cannot identify the reply.
  const turns = new Set(
    window.filter((m) => m.role === "assistant" && m.turnId).map((m) => m.turnId),
  );
  if (turns.size > 1) return undefined;
  // Old peers expose only latestTurn. A later prompt makes the earlier
  // outcome unknowable, even when we can see the earlier reply text.
  if (next >= 0 && input.latestTurn && !input.requestTurnId) return undefined;
  if (input.requestTurnId && turns.size && !turns.has(input.requestTurnId)) return undefined;
  const latest =
    next < 0 && (!input.requestTurnId || input.requestTurnId === input.latestTurn?.turnId)
      ? input.latestTurn
      : null;
  if (latest?.assistantMessageId) {
    // Older peers could name a guessed `assistant:<turnId>` that never
    // became a message. The completed turn's own last reply is then the answer.
    const final =
      window.find((m) => m.role === "assistant" && m.id === latest.assistantMessageId) ??
      window.findLast((m) => m.role === "assistant" && m.turnId === latest.turnId);
    if (!final || final.streaming || (final.turnId && final.turnId !== latest.turnId)) {
      return undefined;
    }
    return final.text.trim().length > 0 ? final.text : null;
  }
  const reply = window.findLast(
    (m) => m.role === "assistant" && !m.streaming && m.text.trim().length > 0,
  );
  if (reply?.turnId && latest && reply.turnId !== latest.turnId) return undefined;
  if (!reply && window.some((m) => m.role === "assistant" && m.streaming)) return undefined;
  return reply?.text ?? null;
}

/** Only an explicit pre-dispatch receipt can override a nonterminal shell.
 * A previous turn, a later message or a second failure can make the window ambiguous. */
export function assignedStartRefusal(record: RemoteAgentRecord, thread: OrchestrationThread) {
  const request = record.inFlight;
  const original = thread.messages.at(-1);
  if (
    !request ||
    !record.requiredModel ||
    request.answers?.length ||
    request.quarantined ||
    request.answeredPeerMessageId ||
    request.suppressed ||
    request.noResult ||
    thread.session?.activeTurnId ||
    thread.session?.status === "running" ||
    (thread.latestTurn?.turnId ?? null) !== request.baselineTurnId ||
    thread.latestTurn?.state === "running" ||
    original?.id !== request.messageId ||
    original.role !== "user" ||
    original.turnId ||
    original.source?.kind !== "agent" ||
    original.source.answerTurnId ||
    original.source.threadId !== request.replyTo ||
    original.source.requiredModel !== record.requiredModel ||
    (original.source.replyTo !== undefined && original.source.replyTo !== request.replyTo) ||
    thread.messages.filter((m) => m.id === request.messageId).length !== 1
  )
    return null;
  const failures = thread.activities.filter(
    (a) =>
      a.kind === "provider.turn.start.failed" &&
      (a.payload as { requestId?: unknown } | null)?.requestId === request.messageId,
  );
  const failure = failures[0];
  if (failures.length !== 1 || !failure || failure.turnId !== null) return null;
  const payload = failure.payload as {
    refusedBeforeSend?: unknown;
    resultDelivery?: unknown;
    deliveryHeld?: unknown;
    detail?: unknown;
  };
  return payload.refusedBeforeSend === true &&
    payload.resultDelivery === undefined &&
    payload.deliveryHeld === undefined &&
    typeof payload.detail === "string" &&
    payload.detail.trim()
    ? payload.detail
    : null;
}

/** The detail the peer recorded when the provider could not start the request's turn. */
export function remoteStartFailureDetail(input: {
  readonly activities: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>;
  readonly requestMessageId: string;
}): string | null {
  const failure = input.activities.findLast((activity) => {
    const payload = activity.payload as { readonly requestId?: unknown } | null;
    return (
      activity.kind === "provider.turn.start.failed" &&
      payload !== null &&
      typeof payload === "object" &&
      payload.requestId === input.requestMessageId
    );
  });
  const detail = (failure?.payload as { readonly detail?: unknown } | undefined)?.detail;
  return typeof detail === "string" && detail.length > 0 ? detail : null;
}

// A restart join needs both the peer's private provider receipt and the
// sender's exact acknowledgments. Reply-looking IDs alone prove neither.
export function resumedResult(input: {
  request: NonNullable<RemoteAgentRecord["inFlight"]>;
  thread: OrchestrationThread;
  previous: string;
  resumed: string;
}): string | undefined {
  const { request, thread, previous, resumed } = input;
  const end = thread.latestTurn;
  if (
    !end ||
    end.state !== "completed" ||
    end.turnId !== resumed ||
    previous === resumed ||
    previous === request.baselineTurnId ||
    resumed === request.baselineTurnId
  )
    return;
  const at = thread.messages.findIndex((m) => m.id === request.messageId);
  const original = thread.messages[at];
  if (
    original?.role !== "user" ||
    original.source?.kind !== "agent" ||
    original.source.threadId !== request.replyTo ||
    (original.source.replyTo !== undefined && original.source.replyTo !== request.replyTo)
  )
    return;
  const answers = request.answers ?? [];
  if (answers.at(-1)?.question !== request.answeredPeerMessageId) return;
  let count = 0;
  let resumedSeen = false;
  const tail = thread.messages.slice(at + 1);
  for (const m of tail) {
    if (m.role === "user") {
      const receipt = answers[count++];
      if (
        resumedSeen ||
        !receipt ||
        receipt.messageId !== m.id ||
        receipt.sender !== request.replyTo ||
        receipt.turnId !== previous ||
        m.source?.kind !== "agent" ||
        m.source.threadId !== receipt.sender ||
        m.source.answerTurnId !== previous
      )
        return;
    } else if (m.role === "assistant") {
      if (m.turnId === resumed) resumedSeen = true;
      else if (resumedSeen || m.turnId !== previous) return;
    }
  }
  const final = tail.findLast((m) => m.role === "assistant");
  if (
    count === answers.length &&
    final &&
    final.turnId === resumed &&
    final.id === end.assistantMessageId &&
    !final.streaming &&
    final.text.trim()
  )
    return final.text;
}
