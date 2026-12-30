import { haltDetail, isAsleep, isResting, sessionHalt } from "../orchestration/sessionStop.ts";
import { instructionRefusal, managerTurnUndone } from "../orchestration/coordinatorInstruction.ts";
import { readServerStart } from "../orchestration/instructionAge.ts";
/**
 * Operations on agents that run on linked machines: start, read, stop, send.
 * The MCP handlers call this for any agent the registry knows; the bridge
 * calls it to start queued sends. Fork-owned; see
 * docs/internals/multi-machine-agents.md.
 *
 * @module RemoteAgents
 */
import {
  currentDecision,
  decisionEnded,
  decisionScopeMatches,
  enqueueDecision,
  independentPeer,
} from "./queuedDecision.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import {
  confirmedPlacement,
  PlacedManagerAuthority,
} from "../mcp/toolkits/agents/placedManagerAuthority.ts";
import { withProjectWriter } from "../reach/projectMoveFence.ts";
import {
  type AssignmentContext,
  type AgentWorkloadEstimate,
  type RemoteManagerIdentity,
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  type OrchestrationAgentMessageSource,
  type OrchestrationShellSnapshot,
  type TurnId,
  type PeerMessageLimits,
  DEFAULT_PEER_MESSAGE_LIMITS,
  REMOTE_AGENT_OUTAGE_GRACE_MS,
  type ModelSelection,
  type RuntimeMode,
} from "@cp/contracts";
import * as NodeCrypto from "node:crypto";
import {
  decidePeerBudget,
  isPeerAnswer,
  type PeerBudgetDecision,
} from "../orchestration/agentPeers.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";

import {
  epochMs,
  LOCKED_SEND_MS,
  sendDeadline,
  STALL_BUDGET_MS,
  stallDelayMs,
  withSendDeadline,
} from "./patientShell.ts";
import { isSameSender, readSenderTurn } from "../orchestration/senderTurn.ts";
import { AgentMachines, type HomeProject } from "./AgentMachines.ts";
import {
  CREATE_REFUSED,
  provesUnsent,
  PEER_REQUEST_TIMEOUT,
  PeerError,
  type PeerCommand,
  TURN_DISPATCH_TIMEOUT,
} from "./AgentMachineClient.ts";
import { findAttempt } from "./attemptedResult.ts";
import { withRemoteAgentLock } from "./remoteAgentLock.ts";
import { holdKind, observedWorkspaceRoot, recoverOutageHold } from "./recoverOutageHold.ts";
import {
  ableSince,
  failuresBehind,
  instructionClaim,
  managerClaim,
  markFailed,
  attemptsLeft,
  mayHaveArrived,
  type SendFailure,
} from "./failedSends.ts";
import { resumeBlocker } from "./workspaceResume.ts";
import { capacityWake } from "./launchCheck.ts";
import { findRequested, placeAgent, type PlacementDecision } from "./placement.ts";
import {
  managerReport,
  isActiveManager,
  isActivePlacement,
  isThreadBusy,
  latestMessageRan,
  matchesLifecyclePeerCreatedAt,
  remotePhase,
  remoteReadTurns,
  type PeerThreadView,
  type RemoteReadTurn,
} from "./remoteAgentState.ts";
import {
  RemoteAgentStore,
  type RemoteAgentRecord,
  type RemoteAgentRequest,
} from "./RemoteAgentStore.ts";
import type { AgentPhase } from "./agentPhase.ts";
import {
  agentPeerMessageId,
  type agentCreateIds,
  answerPrefix,
  isContinuation,
} from "../orchestration/agentProtocol.ts";

/** Matches JSON.stringify output, so retry digests stay stable. */
const encodeJsonString = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = (value: unknown) => encodeJsonString(value).pipe(Effect.orDie);

export class RemoteAgentError extends Schema.TaggedError<RemoteAgentError>()("RemoteAgentError", {
  detail: Schema.String,
  capacityDeferred: Schema.optional(Schema.Literal(true)),
  lifecycleRefused: Schema.optionalKey(Schema.Literal(true)),
  turnRefused: Schema.optionalKey(Schema.Literal(true)),
  /**
   * This exact message can never start, so it must leave its queue. Without it a
   * refusal is temporary and the message keeps its place.
   */
  final: Schema.optionalKey(Schema.Literal(true)),
  /** With `final`: an attempt may have arrived, and nobody can confirm it. */
  uncertain: Schema.optionalKey(Schema.Literal(true)),
  /** The machine answered with an error that does not say whether a retry can work. */
  unexplained: Schema.optionalKey(Schema.Literal(true)),
  /** Kept in the queue, though nobody could confirm it for a while. Its sender is told once. */
  stuck: Schema.optionalKey(Schema.Literal(true)),
  /**
   * The machine gave no answer. `not-sent`: the request never left. `unknown`:
   * it may have been carried out.
   */
  noAnswer: Schema.optionalKey(Schema.Literals(["not-sent", "unknown"])),
  /**
   * `create`: nothing reached the peer and the record is gone, so the caller may
   * place the agent elsewhere. `start`: the peer thread may exist; only a retry
   * with the same ids is safe.
   */
  stage: Schema.optional(Schema.Literals(["create", "start"])),
  /** The first-turn claim committed, but a later recheck refused before anything was sent. */
  firstTurnUnsent: Schema.optionalKey(Schema.Literal(true)),
  /**
   * The destination refused an automatic create for capacity before committing
   * anything, and the home record is gone. Another destination may take it.
   */
  createRefused: Schema.optionalKey(Schema.Literal(true)),
}) {
  override get message(): string {
    return this.detail;
  }
}

/** What one start did, so a failed one leaves only true marks on the record. */
interface StartAttempt {
  /** The input matches the record, so a failure may change it. */
  matched: boolean;
  marked: boolean;
  /** Set immediately before the first command leaves, or when an unrecorded start already did. */
  sent: boolean;
  /** The other machine definitely refused, or the backlog will continue it. */
  refused: boolean;
}

const REMOTE_SEND_PREFIX = "cp-remote-send:";
/** Marks a remote send from a peer agent: `cp-remote-send:<agent>:peer:<at>:<n>`. */
const REMOTE_PEER_SEGMENT = "peer:";

/** A request a peer agent sent with `cp_agent_message`, whose result goes back to that peer. */
export function isRemotePeerRequestId(messageId: string): boolean {
  return messageId.startsWith(REMOTE_SEND_PREFIX) && messageId.includes(`:${REMOTE_PEER_SEGMENT}`);
}

/** A finished worker's result waiting for its linked manager. */
const isQueuedResult = (record: RemoteAgentRecord, send: QueuedSend) =>
  send.messageId.startsWith(`${REMOTE_SEND_PREFIX}${record.threadId}:result:`);

/**
 * Ends the queue of a closed agent. What it never took is marked as failed, so
 * each sender is told once. A finished worker's result is receipted here only,
 * so the bridge sends it to the coordinator. One that may have reached the agent
 * stays unmarked until its machine has answered.
 */
const endQueue = (
  record: RemoteAgentRecord,
  reason: "stopped" | "settled",
  inDoubt: (send: QueuedSend) => boolean,
): RemoteAgentRecord => {
  const unsent = record.queuedSends.filter(
    (send) => !isQueuedResult(record, send) && !send.superseded,
  );
  const marked = markFailed(
    record,
    unsent[0]?.messageId ?? "",
    new Map(
      unsent.map((send) => [
        send.messageId,
        {
          reason: `The agent was ${reason} before it took this message.`,
          ...(inDoubt(send) ? { uncertain: true as const } : {}),
        },
      ]),
    ),
  );
  return {
    ...marked,
    queuedSends: marked.queuedSends.map((send) =>
      send.superseded || send.baselineTurnId !== undefined
        ? send
        : { ...send, handover: send.handover ?? reason },
    ),
  };
};

/**
 * Marks requests that waited through a settle as out of date. Results still
 * count, and an attempt that may have arrived needs reconciling instead. A
 * user's decision is never dropped: it wakes the agent ahead of the new message,
 * while its assignment is still the current one. Messages sent since the settle
 * are as current as the new one and keep their order.
 */
const supersede = (
  current: RemoteAgentRecord,
  seen: RemoteAgentRecord,
  settledAt: string,
): RemoteAgentRecord => {
  const attempted = current.queuedSends.filter((send) => send.baselineTurnId !== undefined);
  const since = current.queuedSends.filter(
    (send) => send.baselineTurnId === undefined && send.wakes === settledAt,
  );
  const waiting = current.queuedSends.filter(
    (send) => send.baselineTurnId === undefined && send.wakes !== settledAt,
  );
  return {
    ...current,
    queuedSends: [
      ...attempted,
      ...waiting.filter((send) => send.decision).map((send) => ({ ...send, wakes: settledAt })),
      ...since,
      ...waiting
        .filter((send) => !send.decision)
        .map((send) =>
          !isQueuedResult(current, send) &&
          seen.queuedSends.some((old) => old.messageId === send.messageId)
            ? { ...send, superseded: true as const }
            : send,
        ),
    ],
  };
};

/** What a waking message replaced. One that failed or may have arrived has its own report. */
const replaced = (record: RemoteAgentRecord, inDoubt: (send: QueuedSend) => boolean) => {
  const dropped = record.queuedSends
    .filter((send) => send.superseded && !send.failure && !inDoubt(send))
    .map(({ text }) =>
      (text.startsWith(answerPrefix) ? text.slice(answerPrefix.length) : text).trim(),
    );
  return dropped.length ? { dropped } : {};
};

/**
 * Queues the message that wakes a settled agent ahead of whatever waited through
 * the settle, such as a result that may not reopen it. Only an attempt that may
 * have arrived stays in front.
 */
const enqueueWaking = (record: RemoteAgentRecord, item: QueuedSend) => {
  const at = record.queuedSends.findIndex(
    (send) => send.baselineTurnId === undefined && send.wakes !== item.wakes,
  );
  return at < 0 ? [...record.queuedSends, item] : record.queuedSends.toSpliced(at, 0, item);
};

/** Whether the agent was settled, archived, dismissed or told to stop after `seen` was read. */
const closedSince = (current: RemoteAgentRecord, seen: RemoteAgentRecord) =>
  (current.stoppingAt ?? null) !== (seen.stoppingAt ?? null) ||
  (current.state !== "open" &&
    (current.state !== seen.state || current.endedAt !== seen.endedAt)) ||
  current.archiveConfirmed !== seen.archiveConfirmed;

/**
 * The record of an agent that a queued message waits for. The bridge follows up
 * open agents only, so a settled one opens again with its message.
 */
const reopened = (record: RemoteAgentRecord): RemoteAgentRecord =>
  record.state === "settled" ? { ...record, state: "open", endedAt: null } : record;

/** Sends under the agent's lock, for a limited time from when it got the lock. */
const lockedSend = <A, E, R>(threadId: string, effect: Effect.Effect<A, E, R>) =>
  withRemoteAgentLock(threadId, withSendDeadline(effect, LOCKED_SEND_MS));

/** What one attempt needs at least: a fresh shell, then the start. Earlier ones may read longer. */
const ATTEMPT_MS = Duration.toMillis(Duration.sum(PEER_REQUEST_TIMEOUT, TURN_DISPATCH_TIMEOUT));

const unavailable = (label: string, error: PeerError) =>
  new RemoteAgentError({
    ...(error.code === CREATE_REFUSED
      ? { createRefused: true as const }
      : error.kind === "deferred"
        ? { capacityDeferred: capacityWake(error.detail) }
        : {}),
    ...(error.kind === "unauthorized" ||
    error.code === "missing-route" ||
    error.kind === "turn-refused"
      ? { lifecycleRefused: true as const }
      : {}),
    // The machine recorded the rejection under this command id, so a repeat gets
    // the same answer. A Stop, an approval or missing capacity is a deferral.
    ...(error.kind === "turn-refused" ? { final: true as const } : {}),
    ...(error.kind === "rejected" && !error.code ? { unexplained: true as const } : {}),
    ...(error.kind === "timeout" || error.kind === "unreachable"
      ? { noAnswer: provesUnsent(error) ? ("not-sent" as const) : ("unknown" as const) }
      : {}),
    // A deferral commits nothing. One that no spare capacity can clear, such as a
    // Stop, is a refusal to the sender. A queued delivery keeps its place.
    ...(error.kind === "turn-refused" ||
    (error.kind === "deferred" && !error.code && !capacityWake(error.detail))
      ? { turnRefused: true as const }
      : {}),
    detail:
      error.kind === "turn-refused" || error.kind === "deferred"
        ? error.detail
        : error.kind === "unauthorized"
          ? `${label} refused this machine's token. Link it again in Settings > Connections > Agent machines.`
          : `Could not reach ${label}: ${error.detail}`,
  });

/** The machine did not answer a check that comes before a send, which proves nothing about the agent. */
export const couldNotCheck = (title: string, detail: string) =>
  `Control Plane could not check the latest work of "${title}". ${detail} Nothing was sent. Send it again once that machine answers.`;

const placementIdentity = (record: RemoteAgentRecord) => ({
  createdAt: record.createdAt,
  peerCreatedAt: record.peerCreatedAt ?? record.createdAt,
  machineId: record.machineId,
  peerProjectId: record.peerProjectId,
});

function sameIdentity(
  a: RemoteAgentRecord["creatorPlacement"],
  b: RemoteAgentRecord["creatorPlacement"],
) {
  return (
    a?.createdAt === b?.createdAt &&
    a?.peerCreatedAt === b?.peerCreatedAt &&
    a?.machineId === b?.machineId &&
    a?.peerProjectId === b?.peerProjectId
  );
}

const samePlacement = (current: RemoteAgentRecord, expected: RemoteAgentRecord) =>
  current.threadId === expected.threadId &&
  current.homeProjectId === expected.homeProjectId &&
  current.creatorThreadId === expected.creatorThreadId &&
  sameIdentity(current.creatorPlacement, expected.creatorPlacement) &&
  (current.manager === true) === (expected.manager === true) &&
  current.machineId === expected.machineId &&
  current.peerProjectId === expected.peerProjectId &&
  current.createdAt === expected.createdAt &&
  current.peerCreatedAt === expected.peerCreatedAt &&
  current.requiredModel === expected.requiredModel &&
  current.runtimeMode === expected.runtimeMode &&
  current.placementOrigin?.machineId === expected.placementOrigin?.machineId &&
  current.placementOrigin?.projectId === expected.placementOrigin?.projectId;

const sameManagedState = (current: RemoteAgentRecord, expected: RemoteAgentRecord) =>
  samePlacement(current, expected) &&
  current.state === expected.state &&
  current.inFlight?.messageId === expected.inFlight?.messageId &&
  current.queuedSends[0]?.messageId === expected.queuedSends[0]?.messageId &&
  current.lastRecoveredWaitId === expected.lastRecoveredWaitId &&
  current.lastResumedWaitId === expected.lastResumedWaitId;

const placementChanged = () =>
  new RemoteAgentError({ detail: "The original agent placement is no longer available." });

/**
 * A follow-up to one finished turn. Once it arrives that turn is no longer the
 * latest, so an unanswered attempt is looked up on the machine, never repeated blindly.
 */
const followsTurn = (send: Pick<QueuedSend, "revisionOf" | "text">) =>
  send.revisionOf !== undefined &&
  (isContinuation(send.text) || send.text.startsWith(answerPrefix));

const cannotStart = (detail: string) => new RemoteAgentError({ detail, final: true });

/** One logical send, kept across its retries. */
interface SendAttempt {
  readonly id: string;
  /** Set once an attempt may have arrived. */
  doubt?: RemoteAgentError;
  /** That attempt answered the agent's question, under this message id. */
  answered?: string;
}

/** How long an answering machine may leave a queue head unexplained before the queue goes on. */
export const UNRESOLVED_HEAD_MS = 5 * 60_000;

type PeerCapabilities = Pick<
  OrchestrationShellSnapshot,
  "projectPeerMessageLimits" | "projectPeerMessageMaxTotal"
> &
  Partial<Pick<OrchestrationShellSnapshot, "snapshotSequence">>;

function linkedPeerLimits(
  requested: PeerMessageLimits,
  shell: PeerCapabilities,
): PeerMessageLimits {
  // The first configurable workers accepted up to 100 but advertised only a boolean.
  if (!shell.projectPeerMessageLimits) {
    return {
      total: Math.min(requested.total, DEFAULT_PEER_MESSAGE_LIMITS.total),
      perSender: Math.min(requested.perSender, DEFAULT_PEER_MESSAGE_LIMITS.perSender),
    };
  }
  const total = Math.min(requested.total, shell.projectPeerMessageMaxTotal ?? 100);
  return { total, perSender: Math.min(total, requested.perSender) };
}

function livePlacement(shell: OrchestrationShellSnapshot, record: RemoteAgentRecord) {
  const project = shell.projects.find((p) => p.id === record.peerProjectId);
  const thread = shell.threads.find((t) => t.id === record.threadId);
  return project &&
    project.assistant?.archivedAt == null &&
    project.assistant?.retiredAt == null &&
    thread &&
    thread.projectId === project.id &&
    thread.archivedAt == null &&
    thread.createdAt === (record.peerCreatedAt ?? record.createdAt) &&
    project.assistant?.coordinatorThreadId !== thread.id &&
    (record.manager
      ? project.assistant == null && thread.pinnedAt === thread.createdAt
      : thread.pinnedAt == null)
    ? thread
    : undefined;
}

const managerBinding = (manager: RemoteAgentRecord) => ({
  managedManagerCreatedAt: manager.createdAt,
  managedManagerPeerCreatedAt: manager.peerCreatedAt ?? manager.createdAt,
  managedManagerMachineId: manager.machineId,
  managedManagerPeerProjectId: manager.peerProjectId,
});

type ManagerBinding = ReturnType<typeof managerBinding>;
type QueuedSend = RemoteAgentRecord["queuedSends"][number];

function matchesManagerBinding(entry: QueuedSend | ManagerBinding, binding: ManagerBinding) {
  return (
    entry.managedManagerCreatedAt === binding.managedManagerCreatedAt &&
    entry.managedManagerPeerCreatedAt === binding.managedManagerPeerCreatedAt &&
    entry.managedManagerMachineId === binding.managedManagerMachineId &&
    entry.managedManagerPeerProjectId === binding.managedManagerPeerProjectId
  );
}

const managedBinding = (record: RemoteAgentRecord, manager: RemoteAgentRecord) => ({
  ...managerBinding(manager),
  managedOneOff: true as const,
  managedPeerCreatedAt: record.peerCreatedAt ?? record.createdAt,
  managedMachineId: record.machineId,
  managedPeerProjectId: record.peerProjectId,
});

type ManagedBinding = ReturnType<typeof managedBinding>;

const canManage = (record: RemoteAgentRecord, sender: string, binding: ManagedBinding) =>
  !record.manager &&
  record.creatorThreadId === sender &&
  (record.state === "open" || record.state === "settled") &&
  !record.stoppingAt &&
  !record.inFlight?.suppressed &&
  !record.handoff &&
  !record.waitId &&
  binding.managedPeerCreatedAt === (record.peerCreatedAt ?? record.createdAt) &&
  binding.managedMachineId === record.machineId &&
  binding.managedPeerProjectId === record.peerProjectId;

export interface PlanResult {
  readonly namedWait?: { machineId: string; peerProjectId: string | null };
  readonly decision: PlacementDecision;
  readonly peerProjectId: string | null;
  readonly allowLocalFallback: boolean;
  /** The settings put every agent on this machine; nothing was probed. */
  readonly localOnly: boolean;
}

export interface CreateRemoteInput {
  readonly manager?: boolean | undefined;
  readonly estimate?: AgentWorkloadEstimate | undefined;
  readonly machineId: string;
  readonly machineLabel: string;
  readonly peerProjectId: string;
  readonly home: {
    readonly machineId?: string;
    readonly project: HomeProject;
    readonly label: string;
  };
  readonly creator: { readonly id: string; readonly title: string };
  readonly ids: ReturnType<typeof agentCreateIds>;
  readonly threadId: string;
  readonly title: string;
  readonly message: string;
  /** The home's rendered Project context, sent once with the first message. */
  readonly projectContext?: string | undefined;
  readonly runtimeMode: RuntimeMode;
  /** The Project's default, else the coordinator's; the peer Project's default wins over it. */
  readonly baseModel: ModelSelection;
  /** An explicit `model`: the slug on the base instance. */
  readonly assignmentContext?: AssignmentContext | undefined;
  readonly requestedModel: string | undefined;
  readonly createdAt: string;
  /**
   * Placed by the settings, not named: the destination checks capacity before it
   * commits the create and may refuse it outright.
   */
  readonly automatic?: boolean | undefined;
}

interface LifecycleOptions {
  readonly archive: boolean;
  /** Recheck the home caller after waiting for the per-agent lock. */
  readonly authorize?: Effect.Effect<void, RemoteAgentError>;
  readonly oneOffOnly?: boolean;
}

export function remoteSettlementBlocked(record: RemoteAgentRecord): boolean {
  return (
    record.state === "pending" ||
    record.state === "lost" ||
    record.inFlight !== null ||
    // A message Control Plane gave up on is only owed a report, which goes out either way.
    record.queuedSends.some((send) => !send.failure) ||
    record.stoppingAt != null ||
    record.handoff != null ||
    record.waitId != null ||
    record.lastPhase === "running" ||
    record.lastPhase === "starting" ||
    record.lastPhase === "waiting_for_approval" ||
    record.lastPhase === "waiting_for_input" ||
    record.lastPhase === "stale"
  );
}

/**
 * Settlement blockers that a fresh idle answer from the original machine
 * cannot clear. An automatic hold and a "stale" or "starting" phase can be
 * leftovers of an outage, so settle rechecks the peer instead of refusing.
 */
export function remoteSettlementBlockedByWork(record: RemoteAgentRecord): boolean {
  return remoteSettlementBlocked({
    ...record,
    ...(holdKind(record) ? { waitId: null } : {}),
    // Settling passes waiting results to the coordinator.
    queuedSends: record.queuedSends.filter((send) => !isQueuedResult(record, send)),
    lastPhase:
      record.lastPhase === "stale" || record.lastPhase === "starting" ? "idle" : record.lastPhase,
  });
}

export interface RemoteAgentsShape {
  /** Where the agent should run. Probes linked machines only when the settings could pick one. */
  readonly plan: (input: {
    readonly project: HomeProject;
    readonly requested: string | undefined;
    /** Peers that refused this request's create for capacity. Never set for a named machine. */
    readonly refused?: ReadonlyMap<string, string>;
  }) => Effect.Effect<PlanResult, RemoteAgentError>;
  /**
   * Writes the `pending` record, or returns the one a retry with the same ids
   * left. Cheap and local, so the caller does it under its create lock and
   * the record pins retries to the same destination.
   */
  readonly reserve: (
    input: CreateRemoteInput,
  ) => Effect.Effect<
    { readonly record: RemoteAgentRecord; readonly existed: boolean },
    RemoteAgentError
  >;
  /** Sends the create and first message to the peer. Idempotent: a retry finishes what landed. */
  readonly start: (
    input: CreateRemoteInput,
    record: RemoteAgentRecord,
    recheckLocalCaller?: Effect.Effect<void, RemoteAgentError>,
    beforeFirstTurn?: Effect.Effect<void, RemoteAgentError>,
  ) => Effect.Effect<RemoteAgentRecord, RemoteAgentError>;
  readonly recoverStart: (
    record: RemoteAgentRecord,
    messageId: string,
    shell?: OrchestrationShellSnapshot,
    verifyEmpty?: boolean,
  ) => Effect.Effect<RemoteAgentRecord | null, RemoteAgentError>;
  /**
   * Runs one launch decision (plan, destination check, start until accepted or
   * refused) at a time, so each plan reads capacity after the previous start
   * landed instead of every concurrent plan picking the same machine.
   */
  readonly launching: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly homeLabel: Effect.Effect<string>;
  readonly get: (threadId: string) => Effect.Effect<Option.Option<RemoteAgentRecord>>;
  /** Records in a Project whose id or title matches `ref`. */
  readonly find: (input: {
    readonly projectId: string;
    readonly ref: string;
  }) => Effect.Effect<ReadonlyArray<RemoteAgentRecord>>;
  readonly list: (
    projectId: string,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly record: RemoteAgentRecord; readonly phase: AgentPhase }>
  >;
  readonly read: (
    record: RemoteAgentRecord,
    turns: number,
  ) => Effect.Effect<
    { readonly phase: AgentPhase; readonly turns: ReadonlyArray<RemoteReadTurn> },
    RemoteAgentError
  >;
  /**
   * Re-read the original assignment after its delivery, never the most recent turn by implication.
   * False means the machine answered and it does not match. A failed read is an error that
   * proves nothing was sent.
   */
  readonly verifyRevision: (
    record: RemoteAgentRecord,
    binding: NonNullable<OrchestrationAgentMessageSource["linkedResult"]>,
    resume?: boolean,
  ) => Effect.Effect<boolean, RemoteAgentError>;
  readonly stop: (
    record: RemoteAgentRecord,
    options: LifecycleOptions,
  ) => Effect.Effect<{ readonly stopped: boolean; readonly archived: boolean }, RemoteAgentError>;
  /** Settles an idle remote agent on its machine, and archives it on request. */
  readonly settle: (
    record: RemoteAgentRecord,
    options: LifecycleOptions,
  ) => Effect.Effect<{ readonly archived: boolean }, RemoteAgentError>;
  /**
   * The coordinator's Dismiss: marks an idle linked agent `lost` at home
   * without its machine's consent. Refused while a request or result is
   * outstanding, or while a reachable machine reports the thread working.
   */
  readonly dismiss: (
    record: RemoteAgentRecord,
    options: LifecycleOptions,
  ) => Effect.Effect<void, RemoteAgentError>;
  /** Moves a linked worker to another manager: a local standing agent, or an active linked manager. */
  readonly reassign: (
    record: RemoteAgentRecord,
    managerId: string,
    options: LifecycleOptions & { readonly coordinatorId: string; readonly linked: boolean },
  ) => Effect.Effect<RemoteAgentRecord, RemoteAgentError>;
  /** Starts the message when the agent is idle, else queues it for the bridge. */
  readonly send: (
    record: RemoteAgentRecord,
    input: {
      readonly text: string;
      readonly sender: { readonly id: string; readonly title: string };
      readonly replyTo: string | null;
      readonly runtimeMode: RuntimeMode;
      /** From an agent that does not manage this one (`cp_agent_message`); its result still goes back to it. */
      readonly peer?: boolean;
      /** Home-only guard. The receiver sees a regular managed request. */
      readonly coordinatorInstruction?: TurnId;
      /** A placed manager may only follow up with its own one-off child. */
      readonly managedOneOff?: boolean;
      readonly peerMessageLimits?: PeerMessageLimits | undefined;
      readonly replyPath?: ReadonlyArray<ThreadId> | undefined;
      readonly assignmentContext?: AssignmentContext | undefined;
      readonly revisionOf?: TurnId | undefined;
      /** A causal exception for one question must never fall back to queued work. */
      readonly requiredAnswer?: { readonly assignment: string; readonly question: string };
      readonly receiptId?: string;
      /**
       * Runs once the message id is fixed and before anything is saved or sent under it.
       * `entry` waits in the queue as this message does when its machine gives no answer,
       * so a restart can put it there. A reply to a running turn has none.
       */
      readonly leaving?: (messageId: string, entry?: QueuedSend) => Effect.Effect<void, SqlError>;
    },
  ) => Effect.Effect<
    {
      readonly queued: boolean;
      readonly duplicate?: boolean;
      readonly messageId?: string;
      /** Text of older waiting messages this one replaced. They never run. */
      readonly dropped?: ReadonlyArray<string>;
    },
    RemoteAgentError
  >;
  /**
   * Starts the oldest queued send if the peer thread is idle. Used by the bridge. With
   * `unchecked`, why the thread could not be read again, it only counts as a failed try.
   */
  readonly startQueued: (
    record: RemoteAgentRecord,
    view: PeerThreadView,
    shell?: PeerCapabilities,
    unchecked?: PeerError,
  ) => Effect.Effect<void, RemoteAgentError>;
  /** Marks the oldest queued send as one that can never be delivered. */
  readonly failQueued: (
    record: RemoteAgentRecord,
    view: PeerThreadView,
    reason: string,
  ) => Effect.Effect<void, RemoteAgentError>;
  /**
   * Looks up a send that a crash cut off, for a sender that repeats it. `unqueued` says
   * that no queue has it, so only its machine can tell.
   */
  readonly settleCut: (
    threadId: ThreadId,
    messageId: string,
    unqueued: boolean,
  ) => Effect.Effect<CutSend, RemoteAgentError>;
}

/**
 * `waits`: it did not arrive, and the queue sends it under its own id. `absent`: it did
 * not arrive, and is out of the queue for good. `gone`: it left the queue before this.
 */
export type CutSend = "arrived" | "waits" | "absent" | "unknown" | "gone";

export class RemoteAgents extends Context.Service<RemoteAgents, RemoteAgentsShape>()(
  "t3/agentMachines/RemoteAgents",
) {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const write = <A>(id: string, operation: Effect.Effect<A, RemoteAgentError>) =>
    withProjectWriter(sql, id, operation).pipe(
      Effect.mapError((e) =>
        e._tag === "RemoteAgentError" ? e : new RemoteAgentError({ detail: e.message }),
      ),
    );
  const machines = yield* AgentMachines;
  const store = yield* RemoteAgentStore;
  const attempts = attemptsLeft(store);
  const handOver = (record: RemoteAgentRecord, reason: "stopped" | "settled") =>
    endQueue(record, reason, attempts.inDoubt);
  const server = yield* readServerStart(sql);
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const storeFailed = () => new RemoteAgentError({ detail: "Could not read the remote agents." });
  const list = store.list.pipe(Effect.orElseSucceed((): ReadonlyArray<RemoteAgentRecord> => []));

  const send = (
    command: PeerCommand,
    record: RemoteAgentRecord,
    estimate?: AgentWorkloadEstimate,
    manager?: RemoteManagerIdentity,
    bundledCreate?: PeerCommand,
  ) =>
    machines.dispatch(record.machineId, command, estimate, manager, bundledCreate).pipe(
      Effect.tapError((error) =>
        error.kind === "unauthorized" ? machines.markNeedsRelink(record.machineId) : Effect.void,
      ),
      Effect.mapError((error) => unavailable(record.machineLabel, error)),
    );

  const onHold = (record: RemoteAgentRecord) =>
    new RemoteAgentError({
      detail: `Waiting for manual resume on ${record.machineLabel}. Open Settings > Connections > Agent machines > Waiting agents to verify the original workspace.`,
    });

  const readManager = Effect.fnUntraced(function* (child: RemoteAgentRecord, reserving = false) {
    // New work was accepted on a fresh answer from the manager's machine. Nothing else,
    // such as a queued message, may pass while the manager's state is unconfirmed.
    const authority = Option.getOrUndefined(yield* Effect.serviceOption(PlacedManagerAuthority));
    const manager = Option.getOrNull(
      yield* store.get(child.creatorThreadId).pipe(Effect.mapError(storeFailed)),
    );
    if (
      !manager?.manager ||
      manager.threadId !== child.creatorThreadId ||
      manager.homeProjectId !== child.homeProjectId ||
      (!reserving && !sameIdentity(child.creatorPlacement, placementIdentity(manager))) ||
      !isActivePlacement(authority?.claimed ? confirmedPlacement(manager) : manager)
    )
      return yield* placementChanged();
    return manager;
  });

  // Capture before waiting for the child lock. A new manager with the same thread id
  // must not inherit a request that was authorized for the previous placement.
  const captureCaller = Effect.fnUntraced(function* (child: RemoteAgentRecord, reserving = false) {
    const authority = Option.getOrUndefined(yield* Effect.serviceOption(PlacedManagerAuthority));
    if (!authority) return undefined;
    if (child.manager) return yield* placementChanged();
    const original = yield* readManager(child, reserving);
    const recheck = Effect.gen(function* () {
      const grant = yield* authority.validate.pipe(
        // A timeout or lost link says nothing about the placement.
        Effect.mapError((error) =>
          error.detail === undefined
            ? placementChanged()
            : new RemoteAgentError({ detail: error.detail }),
        ),
      );
      const latest = yield* readManager(child, reserving);
      if (
        !samePlacement(latest, original) ||
        grant.project.id !== child.homeProjectId ||
        grant.project.assistant?.coordinatorThreadId !== original.creatorThreadId ||
        grant.caller.projectId !== child.homeProjectId ||
        grant.caller.id !== original.threadId ||
        grant.caller.createdAt !== (original.peerCreatedAt ?? original.createdAt) ||
        grant.caller.pinnedAt !== grant.caller.createdAt ||
        grant.machineId !== original.machineId ||
        grant.peerProjectId !== original.peerProjectId
      )
        return yield* placementChanged();
    });
    return { original, recheck };
  });

  const verifyManager = Effect.fnUntraced(function* (
    child: RemoteAgentRecord,
    binding: ManagerBinding,
  ) {
    const manager = yield* readManager(child);
    if (!matchesManagerBinding(binding, managerBinding(manager))) return yield* placementChanged();
    const shell = yield* machines
      .shell(manager.machineId, { fresh: true })
      .pipe(Effect.mapError((error) => unavailable(manager.machineLabel, error)));
    const actor = livePlacement(shell, manager);
    if (!actor || actor.settledAt != null) return yield* placementChanged();
    return manager;
  });

  const verifyManagedCaller = Effect.fnUntraced(function* (
    record: RemoteAgentRecord,
    sender: string,
    binding: ManagedBinding,
    queuedId?: string,
  ) {
    if (!canManage(record, sender, binding)) return yield* placementChanged();
    const manager = yield* verifyManager(record, binding);
    // The parent has a different lock. Check both records again after the peer reads.
    const records = yield* store.list.pipe(Effect.mapError(storeFailed));
    const current = records.find((r) => r.threadId === record.threadId);
    const parent = records.find((r) => r.threadId === manager.threadId);
    if (
      !current ||
      !sameManagedState(current, record) ||
      !canManage(current, sender, binding) ||
      !parent ||
      !samePlacement(parent, manager) ||
      parent.state !== "open" ||
      parent.stoppingAt ||
      parent.inFlight?.suppressed ||
      parent.waitId ||
      parent.handoff
    )
      return yield* placementChanged();
    if (queuedId !== undefined) {
      const head = current.queuedSends[0];
      if (
        current.inFlight ||
        head?.messageId !== queuedId ||
        !head.managedOneOff ||
        !matchesManagerBinding(head, binding) ||
        head.sender?.id !== sender ||
        head.replyTo !== sender ||
        head.managedPeerCreatedAt !== binding.managedPeerCreatedAt ||
        head.managedMachineId !== binding.managedMachineId ||
        head.managedPeerProjectId !== binding.managedPeerProjectId
      )
        return yield* placementChanged();
    }
  });

  const verifyManagedSend = Effect.fnUntraced(function* (
    record: RemoteAgentRecord,
    sender: string,
    binding: ManagedBinding,
    queuedId?: string,
  ) {
    if (!canManage(record, sender, binding)) return yield* placementChanged();
    const shell = yield* machines
      .shell(record.machineId, { fresh: true })
      .pipe(Effect.mapError((error) => unavailable(record.machineLabel, error)));
    const view = livePlacement(shell, record);
    if (!view) return yield* placementChanged();
    // The manager can lose its pin while the child machine is responding.
    yield* verifyManagedCaller(record, sender, binding, queuedId);
    return view;
  });

  const currentRevision = (latest: RemoteAgentRecord, record: RemoteAgentRecord) =>
    sameManagedState(latest, record) &&
    latest.firstMessageId === record.firstMessageId &&
    latest.state === "open" &&
    !latest.waitId &&
    !latest.stoppingAt &&
    !latest.handoff &&
    !latest.preservedMoveWaitId &&
    !latest.inFlight?.suppressed &&
    latest.queuedSends[0]?.revisionOf === record.queuedSends[0]?.revisionOf &&
    sameIdentity(
      latest.queuedSends[0]?.revisionPlacement,
      record.queuedSends[0]?.revisionPlacement,
    );

  const verifyRevisionTarget = Effect.fnUntraced(function* (record: RemoteAgentRecord) {
    const shell = yield* machines
      .shell(record.machineId, { fresh: true })
      .pipe(Effect.mapError((error) => unavailable(record.machineLabel, error)));
    const view = livePlacement(shell, record);
    const latest = Option.getOrNull(
      yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
    );
    if (!view || !latest || view.settledAt !== null || !currentRevision(latest, record))
      return yield* placementChanged();
    return view;
  });

  function reconcileDecision(
    record: RemoteAgentRecord,
    item: QueuedSend,
    landed: boolean,
  ): RemoteAgentRecord {
    return {
      ...record,
      queuedSends: record.queuedSends.slice(1),
      ...(landed
        ? { reconciledDecisions: [...(record.reconciledDecisions ?? []), item.messageId] }
        : {
            peerReceipts: (record.peerReceipts ?? []).filter((r) => r.messageId !== item.messageId),
          }),
    };
  }

  const startRequest = (
    record: RemoteAgentRecord,
    input: {
      readonly origin: "create" | "follow-up" | "peer" | "queue";
      readonly onDispatch?: () => void;
      readonly adoptedQueueId?: string;
      readonly managed?: ManagedBinding | undefined;
      readonly recheckCaller?: Effect.Effect<void, RemoteAgentError> | undefined;
      readonly beforeFirstTurn?: Effect.Effect<void, RemoteAgentError> | undefined;
      readonly requireEmpty?: boolean;
      readonly answering?: string;
      readonly answerTurnId?: TurnId;
      readonly peerMessageLimits?: PeerMessageLimits | undefined;
      readonly replyPath?: ReadonlyArray<ThreadId> | undefined;
      readonly assignmentContext?: AssignmentContext | undefined;
      readonly revisionOf?: TurnId | undefined;
      readonly messageId: string;
      readonly text: string;
      readonly replyTo: string;
      readonly sender: { readonly id: string; readonly title: string };
      readonly placementHome?: { machineId: string; projectId: ProjectId };
      readonly placementContext?: string | undefined;
      readonly noResult?: true;
      readonly baselineTurnId: string | null;
      /** The peer's snapshot that `baselineTurnId` was read from. */
      readonly snapshotSequence?: number | undefined;
      /** Whether that snapshot shows a turn for the thread's latest message. */
      readonly latestMessageRan?: boolean;
      readonly createdAt: string;
      /** The thread's create, sent with this first turn under one peer launch check. */
      readonly bundledCreate?: PeerCommand;
    },
  ) =>
    Effect.gen(function* () {
      const current = Option.getOrNull(
        yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
      );
      if (
        input.origin === "queue" &&
        (current?.inFlight != null || current?.queuedSends[0]?.messageId !== input.messageId)
      )
        return;
      if (
        !current ||
        !samePlacement(current, record) ||
        (input.managed && !sameManagedState(current, record)) ||
        (input.origin === "create" &&
          (current.state !== "pending" || current.firstMessageAccepted)) ||
        current.handoff ||
        current.state === "lost" ||
        (current.state === "settled" && input.origin !== "follow-up")
      )
        return yield* new RemoteAgentError({ detail: "This agent is no longer open." });
      if (
        input.answering &&
        (!current.inFlight ||
          current.inFlight.suppressed ||
          current.inFlight.messageId !== record.inFlight?.messageId)
      )
        return yield* new RemoteAgentError({ detail: "The original request is no longer active." });
      if (current.stoppingAt)
        return yield* new RemoteAgentError({ detail: "Stop is pending on this machine." });
      if (current.waitId) return yield* onHold(current);
      if (current.requiredModel && input.origin !== "create") {
        const shell = yield* machines
          .shell(current.machineId, { fresh: true })
          .pipe(Effect.mapError((error) => unavailable(current.machineLabel, error)));
        if (shell.projectRequiredModel !== true)
          return yield* new RemoteAgentError({
            detail: `Update Control Plane on ${current.machineLabel} to verify required model ${current.requiredModel} before dispatch.`,
          });
      }
      const queued = current.queuedSends.find((item) => item.messageId === input.messageId);
      if (
        input.revisionOf &&
        input.origin === "queue" &&
        (!queued ||
          queued.revisionOf !== input.revisionOf ||
          !sameIdentity(queued.revisionPlacement, placementIdentity(current)))
      )
        return yield* placementChanged();
      if (current.resumeCheckpoint) {
        // A failed check says nothing about the workspace. Fail like any
        // unreachable send and retry, instead of holding the agent.
        const probe = yield* machines
          .workspace(
            current.machineId,
            current.peerProjectId,
            current.threadId,
            true,
            current.resumeCheckpoint.digest !== undefined,
          )
          .pipe(Effect.mapError((error) => unavailable(current.machineLabel, error)));
        const reason = resumeBlocker(current.resumeCheckpoint, probe);
        if (reason) {
          if (input.revisionOf) yield* verifyRevisionTarget(current);
          const waitId = `${current.threadId}:${yield* nowIso}`;
          yield* store
            .update(current.threadId, (latest) =>
              latest.state === "open" &&
              !latest.waitId &&
              latest.resumeCheckpoint &&
              (!input.revisionOf || currentRevision(latest, current))
                ? { ...latest, waitId, workspaceCheckpoint: current.resumeCheckpoint ?? null }
                : latest,
            )
            .pipe(Effect.mapError(storeFailed));
          return yield* new RemoteAgentError({ detail: reason });
        }
      }
      if (input.origin === "create" && !input.bundledCreate) {
        // An idempotent create receipt can outlive the original peer thread.
        const shell = yield* machines
          .shell(record.machineId, { fresh: true })
          .pipe(Effect.mapError((error) => unavailable(record.machineLabel, error)));
        const fresh = Option.getOrNull(
          yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
        );
        const live = livePlacement(shell, record);
        if (
          !live ||
          (input.requireEmpty &&
            (live.latestUserMessageAt !== null ||
              live.latestTurn !== null ||
              live.session !== null ||
              live.settledAt !== null)) ||
          !fresh ||
          !sameManagedState(fresh, current) ||
          fresh.firstMessageAccepted ||
          fresh.stoppingAt ||
          fresh.waitId ||
          fresh.handoff
        )
          return yield* placementChanged();
      }
      let observedTurn = input.baselineTurnId;
      if (input.managed) {
        const live = yield* verifyManagedSend(
          current,
          input.sender.id,
          input.managed,
          input.origin === "queue" ? input.messageId : undefined,
        );
        observedTurn = live.latestTurn?.turnId ?? null;
        if (!input.answering && input.adoptedQueueId === undefined && isThreadBusy(live)) {
          if (input.origin === "queue") return;
          return yield* placementChanged();
        }
      }
      const checkAvailability = (live: PeerThreadView) =>
        input.answering
          ? !live.hasPendingApprovals &&
            !live.hasPendingUserInput &&
            live.latestTurn?.state === "running" &&
            live.latestTurn.turnId === input.answerTurnId
          : !isThreadBusy(live) &&
            (!input.revisionOf ||
              (!isContinuation(input.text) && !input.text.startsWith(answerPrefix)) ||
              (live.latestTurn?.turnId === input.revisionOf &&
                live.latestTurn.state === "completed" &&
                isResting(live)));
      // Adoption takes a message that its machine already has, without sending it.
      const adopted = input.adoptedQueueId !== undefined;
      if (input.revisionOf && !adopted) {
        const live = yield* verifyRevisionTarget(current);
        if (!checkAvailability(live)) {
          if (input.origin === "queue") return;
          return yield* placementChanged();
        }
        observedTurn = live.latestTurn?.turnId ?? null;
      }
      const baselineTurnId =
        queued?.baselineTurnId === undefined ? observedTurn : queued.baselineTurnId;
      const instruction = queued?.messageId.startsWith(
        REMOTE_SEND_PREFIX + current.threadId + ":instruction-",
      );
      // startQueued only admits an attempted delivery after the peer
      // proves adoption. Apply the normal acknowledgement without resending.
      const attempted = queued !== undefined && mayHaveArrived(queued);
      if (
        adopted
          ? !attempted || input.adoptedQueueId !== input.messageId
          : attempted && (queued.decision || instruction || followsTurn(queued))
      )
        return yield* placementChanged();
      if (queued?.decision) {
        const latest = Option.getOrNull(
          yield* store.get(current.threadId).pipe(Effect.mapError(storeFailed)),
        );
        if (
          !latest ||
          !sameManagedState(latest, current) ||
          !isActiveManager(latest, input.sender.id) ||
          !(yield* currentDecision(sql, latest, queued, queued.decision).pipe(
            Effect.mapError(storeFailed),
          ))
        )
          return;
      }
      if (!instruction && queued && queued.baselineTurnId === undefined) {
        const saved = yield* store
          .update(record.threadId, (latest) => {
            if (
              input.revisionOf &&
              (!currentRevision(latest, current) ||
                latest.queuedSends[0]?.revisionOf !== input.revisionOf ||
                !sameIdentity(latest.queuedSends[0]?.revisionPlacement, placementIdentity(current)))
            )
              return latest;
            if (
              input.managed &&
              (!sameManagedState(latest, current) ||
                !canManage(latest, input.sender.id, input.managed))
            )
              return latest;
            return {
              ...latest,
              queuedSends: latest.queuedSends.map((item) =>
                item.messageId === input.messageId
                  ? {
                      ...item,
                      baselineTurnId,
                      ...(item.decision ? { decisionPrepared: true as const } : {}),
                    }
                  : item,
              ),
            };
          })
          .pipe(Effect.mapError(storeFailed));
        if (
          input.managed &&
          (Option.isNone(saved) ||
            !sameManagedState(saved.value, current) ||
            !canManage(saved.value, input.sender.id, input.managed))
        )
          return yield* placementChanged();
      }
      if (input.managed && input.origin === "queue" && queued?.baselineTurnId === undefined) {
        // Saving the baseline yielded to the registry writer after the live checks.
        yield* verifyManagedCaller(current, input.sender.id, input.managed, input.messageId);
      }
      if (input.recheckCaller) {
        yield* input.recheckCaller;
        const latest = Option.getOrNull(
          yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
        );
        if (
          !latest ||
          !sameManagedState(latest, current) ||
          latest.stoppingAt ||
          latest.handoff ||
          latest.waitId ||
          latest.inFlight?.suppressed ||
          (input.origin === "create" && latest.firstMessageAccepted)
        )
          return yield* placementChanged();
      }
      if (input.revisionOf && !adopted && (input.recheckCaller || queued)) {
        // A new baseline is only needed for retries once dispatch was attempted.
        yield* verifyRevisionTarget(current).pipe(
          Effect.tap((live) =>
            checkAvailability(live) ? Effect.void : Effect.fail(placementChanged()),
          ),
          Effect.tapError(() => {
            if (!queued || queued.baselineTurnId !== undefined) return Effect.void;
            return store
              .update(record.threadId, (latest) => {
                const head = latest.queuedSends[0];
                if (
                  !samePlacement(latest, current) ||
                  !head ||
                  head.messageId !== queued.messageId ||
                  head.baselineTurnId !== baselineTurnId ||
                  head.revisionOf !== queued.revisionOf ||
                  !sameIdentity(head.revisionPlacement, queued.revisionPlacement)
                )
                  return latest;
                const { baselineTurnId: _baseline, ...restored } = head;
                return { ...latest, queuedSends: [restored, ...latest.queuedSends.slice(1)] };
              })
              .pipe(Effect.mapError(storeFailed));
          }),
        );
      }
      if (input.beforeFirstTurn) {
        yield* input.beforeFirstTurn;
        // The claim yields to the database. Stop or a hold can land before the send.
        yield* Effect.gen(function* () {
          if (input.recheckCaller) yield* input.recheckCaller;
          const latest = Option.getOrNull(
            yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
          );
          if (
            !latest ||
            !sameManagedState(latest, current) ||
            latest.stoppingAt ||
            latest.handoff ||
            latest.waitId ||
            latest.inFlight?.suppressed ||
            (input.origin === "create" && latest.firstMessageAccepted)
          )
            return yield* placementChanged();
        }).pipe(
          Effect.mapError(
            (error) => new RemoteAgentError({ detail: error.detail, firstTurnUnsent: true }),
          ),
        );
      }
      // A bundled send creates the thread too, and nothing is committed before it.
      // The record reads above yield, so the caller is checked last.
      if (input.bundledCreate && input.recheckCaller) yield* input.recheckCaller;
      if (queued?.decision && !adopted) {
        // Persist the claim before dispatch. Only an exact destination
        // absence check may rearm this command after a crash.
        const decision = queued.decision;
        let claimed = false;
        yield* store
          .update(current.threadId, (latest) => {
            const head = latest.queuedSends[0];
            if (
              !sameManagedState(latest, current) ||
              !head?.decisionPrepared ||
              head.decision?.answer !== decision.answer ||
              !decisionScopeMatches(latest, decision) ||
              !isActiveManager(latest, input.sender.id)
            )
              return latest;
            claimed = true;
            const { decisionPrepared: _prepared, ...attempt } = head;
            return {
              ...latest,
              queuedSends: [{ ...attempt, decisionClaimed: true }, ...latest.queuedSends.slice(1)],
            };
          })
          .pipe(Effect.mapError(storeFailed));
        if (!claimed) return;
      }
      // A baseline is a durable attempt barrier. Write it only after the final
      // caller and destination checks, immediately before handing off to dispatch.
      if (instruction && !adopted) {
        let reserved = false;
        yield* store
          .update(record.threadId, (latest) => {
            const head = latest.queuedSends[0];
            if (
              !sameManagedState(latest, current) ||
              !isActivePlacement(latest) ||
              latest.inFlight ||
              head?.messageId !== input.messageId ||
              head.baselineTurnId !== undefined
            )
              return latest;
            reserved = true;
            return {
              ...latest,
              queuedSends: [{ ...head, baselineTurnId }, ...latest.queuedSends.slice(1)],
            };
          })
          .pipe(Effect.mapError(storeFailed));
        if (!reserved) return yield* placementChanged();
      }
      if (!adopted) input.onDispatch?.();
      let sent: { readonly sequence: number } | void = undefined;
      if (!adopted)
        sent = yield* send(
          {
            type: "thread.turn.start",
            ...(input.peerMessageLimits ? { remotePeerLimits: input.peerMessageLimits } : {}),
            commandId: CommandId.make(input.messageId),
            threadId: ThreadId.make(record.threadId),
            message: {
              messageId: MessageId.make(input.messageId),
              role: "user",
              text: current.handoffContext
                ? current.handoffContext + "\n\n" + input.text
                : input.text,
              attachments: [],
              source: {
                kind: "agent",
                ...(current.requiredModel ? { requiredModel: current.requiredModel } : {}),
                ...(input.answerTurnId ? { answerTurnId: input.answerTurnId } : {}),
                ...(input.replyPath ? { replyPath: input.replyPath } : {}),
                ...(input.revisionOf ? { revisionOf: input.revisionOf } : {}),
                ...(current.handoffHomeMachine
                  ? {
                      placementHome: {
                        machineId: current.handoffHomeMachine,
                        projectId: ProjectId.make(current.homeProjectId),
                      },
                    }
                  : {}),
                ...(input.placementHome ? { placementHome: input.placementHome } : {}),
                ...(input.placementHome && input.placementContext
                  ? { placementContext: input.placementContext }
                  : {}),
                threadId: ThreadId.make(input.sender.id),
                threadTitle: input.sender.title,
              },
            },
            runtimeMode: record.runtimeMode,
            interactionMode: "default",
            createdAt: input.createdAt,
          },
          record,
          input.origin === "create" ? record.estimate : undefined,
          undefined,
          input.origin === "create" ? input.bundledCreate : undefined,
        ).pipe(
          Effect.tapError((error) => {
            const follows = queued !== undefined && followsTurn(queued);
            if (
              queued &&
              (queued.decision || instruction || follows) &&
              (error.capacityDeferred || error.turnRefused)
            ) {
              // Explicit deferral proves no effect. A lost response keeps the
              // baseline and requires reconciliation instead of a second send.
              return store
                .update(current.threadId, (latest) => {
                  const head = latest.queuedSends[0];
                  if (!sameManagedState(latest, current) || head?.messageId !== queued.messageId)
                    return latest;
                  const { baselineTurnId: _baseline, decisionClaimed: _claimed, ...rest } = head;
                  const deferred =
                    follows && error.capacityDeferred && error.detail !== "stale capacity decision";
                  return {
                    ...latest,
                    queuedSends: [
                      deferred ? { ...rest, capacityDeferred: true } : rest,
                      ...latest.queuedSends.slice(1),
                    ],
                  };
                })
                .pipe(Effect.mapError(storeFailed));
            }
            if (
              error.capacityDeferred &&
              error.detail !== "stale capacity decision" &&
              queued &&
              !input.noResult &&
              !isRemotePeerRequestId(input.messageId)
            )
              return store
                .update(current.threadId, (latest) => {
                  const head = latest.queuedSends[0];
                  if (
                    !sameManagedState(latest, current) ||
                    !head ||
                    head.messageId !== input.messageId ||
                    head.capacityDeferred
                  )
                    return latest;
                  return {
                    ...latest,
                    queuedSends: [
                      { ...head, capacityDeferred: true },
                      ...latest.queuedSends.slice(1),
                    ],
                  };
                })
                .pipe(Effect.mapError(storeFailed));
            return Effect.void;
          }),
        );
      if (input.answering !== undefined) {
        const answeredPeerMessageId = input.answering;
        yield* store
          .update(record.threadId, (latest) => {
            if (input.revisionOf && !currentRevision(latest, current)) return latest;
            if (!latest.inFlight || latest.inFlight.messageId !== current.inFlight?.messageId)
              return latest;
            const receipts = latest.peerReceipts ?? [];
            return {
              ...latest,
              inFlight: {
                ...latest.inFlight,
                answeredPeerMessageId,
                ...(input.answerTurnId
                  ? {
                      answers: [
                        ...(latest.inFlight.answers ?? []),
                        {
                          question: answeredPeerMessageId,
                          messageId: input.messageId,
                          turnId: input.answerTurnId,
                          sender: input.sender.id,
                        },
                      ],
                    }
                  : {}),
              },
              ...(input.origin === "peer" &&
              !receipts.some((item) => item.messageId === input.messageId)
                ? {
                    peerReceipts: [
                      ...receipts,
                      {
                        messageId: input.messageId,
                        senderThreadId: input.sender.id,
                        text: input.text,
                      },
                    ],
                  }
                : {}),
              queuedSends: latest.queuedSends.filter((item) => item.messageId !== input.messageId),
            };
          })
          .pipe(Effect.mapError(storeFailed));
        return;
      }
      // Direct sends have a single opaque suffix. Queued peer, reply and child
      // deliveries share the prefix but carry additional route segments.
      const prefix = REMOTE_SEND_PREFIX + record.threadId + ":";
      const direct =
        input.messageId.startsWith(prefix) &&
        !isRemotePeerRequestId(input.messageId) &&
        (input.revisionOf || /^[^:]+$/.test(input.messageId.slice(prefix.length)));
      // An answer can go out again under an id the peer already has. Once it has run
      // it starts no turn, so waiting for one would hold back everything behind it.
      const alreadyThere =
        isPeerAnswer(input.messageId) &&
        !!sent &&
        input.snapshotSequence !== undefined &&
        sent.sequence <= input.snapshotSequence;
      const alreadyRan = alreadyThere && input.latestMessageRan === true;
      const request: RemoteAgentRequest = {
        messageId: input.messageId,
        replyTo: input.replyTo,
        ...(input.replyPath ? { replyPath: input.replyPath } : {}),
        ...(input.noResult ? { noResult: true as const } : {}),
        sentAt: input.createdAt,
        baselineTurnId,
        ...(alreadyThere ? { repeated: true as const } : {}),
        suppressed: false,
      };
      const stillCurrent =
        !queued?.decision ||
        !!(yield* currentDecision(sql, current, queued, queued.decision).pipe(
          Effect.mapError(storeFailed),
        ));
      yield* store
        .update(record.threadId, (current) => {
          if (
            !samePlacement(current, record) ||
            (input.revisionOf && !currentRevision(current, record)) ||
            current.stoppingAt ||
            current.handoff ||
            (input.origin === "create" && current.state !== "pending") ||
            (input.managed &&
              (!sameManagedState(current, record) ||
                !canManage(current, input.sender.id, input.managed)))
          )
            return current;
          if (queued?.decision) {
            if (!sameManagedState(current, record) || !isActiveManager(current, input.sender.id))
              return current;
            if (!stillCurrent || !decisionScopeMatches(current, queued.decision))
              return reconcileDecision(current, queued, true);
          }
          return {
            ...Struct.omit(current, ["startUnconfirmedAt"]),
            state: "open",
            endedAt: null,
            inFlight: alreadyRan ? null : request,
            ...(queued?.decision ? { deliveredDecision: queued.decision.answer } : {}),
            ...(direct &&
            !input.noResult &&
            input.replyTo === current.creatorThreadId &&
            input.sender.id === current.creatorThreadId
              ? {
                  assignment: {
                    version: (current.assignment?.version ?? 1) + 1,
                    originalAction:
                      current.assignment?.originalAction ??
                      current.assignment?.action ??
                      current.title,
                    ...(input.assignmentContext
                      ? { context: input.assignmentContext }
                      : current.assignment?.context
                        ? { context: { ...current.assignment.context, nextAction: input.text } }
                        : {}),
                    requestId: input.messageId,
                    action: input.text,
                    since: input.createdAt,
                  },
                }
              : {}),
            ...(current.manager && {
              statusFollowUp:
                (input.origin === "follow-up" || input.origin === "queue") &&
                isActiveManager(current, input.sender.id) &&
                current.firstMessageAccepted &&
                current.firstMessageId &&
                current.firstMessageId === record.firstMessageId &&
                input.replyTo === input.sender.id &&
                !input.noResult &&
                direct
                  ? {
                      assignment: current.firstMessageId,
                      requestId: input.messageId,
                      coordinator: input.sender.id,
                      ...(input.replyPath ? { replyPath: input.replyPath } : {}),
                    }
                  : null,
            }),
            ...(queued?.capacityDeferred && { recoveredRequestId: input.messageId }),
            ...(!isRemotePeerRequestId(input.messageId)
              ? {
                  peerReceipts:
                    current.peerReceipts?.flatMap((receipt) => {
                      if (
                        current.queuedSends.some(
                          (q) => q.messageId === receipt.messageId && !q.failure,
                        )
                      )
                        return [receipt];
                      // The next budget window can retry the text with a new command id.
                      // Preserve the negative receipt for replays of the original command id.
                      return receipt.refusal !== undefined
                        ? [{ ...receipt, text: "", refusalWindowClosed: true as const }]
                        : [];
                    }) ?? [],
                }
              : {}),
            ...(input.origin === "create" ? { firstMessageAccepted: true } : {}),
            resumeCheckpoint: null,
            handoffContext: null,
            queuedSends: current.queuedSends.filter(
              (queued) => queued.messageId !== input.messageId,
            ),
            lastPhase: alreadyRan ? current.lastPhase : "starting",
          };
        })
        .pipe(Effect.mapError(storeFailed));
    });

  // One launch decision at a time on this home. Readings cannot show a start
  // still in progress, so the next plan waits for it to be accepted or refused.
  const launchLock = yield* Semaphore.make(1);
  const launching: RemoteAgentsShape["launching"] = (effect) => launchLock.withPermits(1)(effect);

  const plan: RemoteAgentsShape["plan"] = ({ project, requested, refused }) =>
    Effect.gen(function* () {
      const inputs = yield* machines
        .placementInputs(project, { requested })
        .pipe(Effect.mapError((error) => new RemoteAgentError({ detail: error.detail })));
      // A peer that just refused this create stays out of the rerank. The other
      // peers were read fresh above.
      const candidates =
        refused && requested === undefined
          ? inputs.candidates.map((candidate) => {
              const reason = refused.get(candidate.id);
              return reason === undefined
                ? candidate
                : { ...candidate, ineligibleReason: reason, capacity: null };
            })
          : inputs.candidates;
      const selection = {
        settings: inputs.settings,
        manager: project.manager === true,
        candidates,
      };
      const decision = placeAgent({ ...selection, requested });
      const waiting =
        requested && decision.kind === "rejected" && decision.capacityDeferred
          ? findRequested(requested, candidates)
          : null;
      return {
        decision,
        ...(waiting
          ? {
              namedWait: {
                machineId: waiting.id,
                peerProjectId: inputs.peerProjectIds.get(waiting.id) ?? null,
              },
            }
          : {}),
        peerProjectId:
          decision.kind === "placed"
            ? (inputs.peerProjectIds.get(decision.machineId) ?? null)
            : null,
        allowLocalFallback:
          inputs.settings.mode !== "priority" &&
          inputs.settings.allowLocalFallback &&
          inputs.settings.localPreference !== 0 &&
          requested === undefined &&
          placeAgent({ ...selection, requested: "local" }).kind === "placed",
        localOnly: inputs.localOnly,
      } satisfies PlanResult;
    });

  const reserve: RemoteAgentsShape["reserve"] = (input) =>
    Effect.gen(function* () {
      if (input.manager === true && !input.home.machineId)
        return yield* new RemoteAgentError({ detail: "A linked manager requires a home machine." });
      const existing = yield* store.get(input.threadId).pipe(Effect.mapError(storeFailed));
      if (Option.isSome(existing)) {
        if ((input.manager === true) !== (existing.value.manager === true))
          return yield* new RemoteAgentError({ detail: "Retry with the original agent role." });
        const caller = yield* captureCaller(existing.value);
        if (caller) {
          yield* caller.recheck;
          const current = Option.getOrNull(
            yield* store.get(input.threadId).pipe(Effect.mapError(storeFailed)),
          );
          if (
            !current ||
            !samePlacement(current, existing.value) ||
            input.creator.id !== current.creatorThreadId ||
            input.home.project.id !== current.homeProjectId ||
            input.machineId !== current.machineId ||
            input.peerProjectId !== current.peerProjectId ||
            current.waitId ||
            current.stoppingAt ||
            current.handoff ||
            current.preservedMoveWaitId ||
            current.unreachableSince ||
            current.inFlight?.suppressed
          )
            return yield* placementChanged();
          return { record: current, existed: true };
        }
        if (existing.value.creatorPlacement) return yield* placementChanged();
        return { record: existing.value, existed: true };
      }
      const record: RemoteAgentRecord = {
        threadId: input.threadId,
        ...(input.manager === true ? { manager: true } : {}),
        machineId: input.machineId,
        machineLabel: input.machineLabel,
        peerProjectId: input.peerProjectId,
        homeProjectId: input.home.project.id,
        title: input.title,
        creatorThreadId: input.creator.id,
        runtimeMode: input.runtimeMode,
        createdAt: input.createdAt,
        state: "pending",
        createAttempted: false,
        firstMessageId: input.ids.messageId,
        assignment: {
          version: 1,
          ...(input.assignmentContext ? { context: input.assignmentContext } : {}),
          requestId: input.ids.messageId,
          action: input.message,
          since: input.createdAt,
        },
        ...(input.requestedModel ? { requiredModel: input.requestedModel } : {}),
        ...(input.estimate ? { estimate: input.estimate } : {}),
        endedAt: null,
        inFlight: null,
        queuedSends: [],
        lastPhase: "starting",
        lastActivityAt: null,
      };
      const caller = yield* captureCaller(record, true);
      if (caller) yield* caller.recheck;
      const reserved = caller
        ? { ...record, creatorPlacement: placementIdentity(caller.original) }
        : record;
      yield* store.put(reserved).pipe(Effect.mapError(storeFailed));
      return { record: reserved, existed: false };
    });

  // A peer may have committed the first turn before the dispatch reply was lost.
  // Only the original user message on that exact placement can acknowledge it.
  const recoverStart: RemoteAgentsShape["recoverStart"] = (
    record,
    messageId,
    snapshot,
    verifyEmpty,
  ) =>
    write(
      record.homeProjectId,
      withRemoteAgentLock(
        record.threadId,
        Effect.gen(function* () {
          const pending = (current: RemoteAgentRecord) =>
            samePlacement(current, record) &&
            current.firstMessageId === record.firstMessageId &&
            current.state === "pending" &&
            current.createAttempted !== false &&
            !current.firstMessageAccepted &&
            !current.inFlight &&
            !current.stoppingAt &&
            !current.waitId &&
            !current.handoff &&
            !current.preservedMoveWaitId &&
            (current.firstMessageId === undefined || current.firstMessageId === messageId);
          const current = Option.getOrNull(
            yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
          );
          if (!pending(record) || !current || !pending(current)) return null;
          const shell =
            snapshot ??
            (yield* machines
              .shell(record.machineId, { fresh: true })
              .pipe(Effect.mapError((error) => unavailable(record.machineLabel, error))));
          if (!livePlacement(shell, record)) return null;
          const detail = yield* machines
            .thread(record.machineId, record.threadId, 2)
            .pipe(Effect.mapError((error) => unavailable(record.machineLabel, error)));
          const thread = Option.getOrNull(detail)?.thread;
          if (
            !thread ||
            thread.id !== record.threadId ||
            thread.projectId !== record.peerProjectId ||
            thread.createdAt !== (record.peerCreatedAt ?? record.createdAt) ||
            thread.deletedAt !== null ||
            thread.archivedAt !== null
          )
            return null;
          // A pending result proves only that this exact create landed. The caller
          // must separately prove that the first turn has never been attempted.
          if (
            verifyEmpty &&
            livePlacement(shell, record)?.latestUserMessageAt === null &&
            record.firstMessageId === messageId &&
            thread.messages.length === 0 &&
            thread.latestTurn === null &&
            thread.session === null &&
            thread.settledAt === null &&
            thread.pinnedAt === null &&
            !Option.getOrNull(detail)?.page?.hasMore &&
            thread.activities.length === 0 &&
            thread.checkpoints.length === 0
          )
            return record;
          const matching = thread.messages.filter((item) => item.id === messageId);
          if (matching.length !== 1) return null;
          const [message] = matching;
          if (
            message?.role !== "user" ||
            message.source?.kind !== "agent" ||
            message.source.requiredModel !== record.requiredModel ||
            message.source.threadId !== record.creatorThreadId
          )
            return null;
          const saved = yield* store
            .update(record.threadId, (current) =>
              !pending(current)
                ? current
                : {
                    ...Struct.omit(current, ["startUnconfirmedAt"]),
                    state: "open",
                    firstMessageAccepted: true,
                    inFlight: {
                      messageId,
                      replyTo: current.creatorThreadId,
                      sentAt: message.createdAt,
                      baselineTurnId: null,
                      suppressed: false,
                    },
                    lastPhase: "starting",
                  },
            )
            .pipe(Effect.mapError(storeFailed));
          const latest = Option.getOrNull(saved);
          return latest &&
            samePlacement(latest, record) &&
            latest.state === "open" &&
            !latest.stoppingAt &&
            !latest.waitId &&
            !latest.handoff &&
            latest.inFlight?.messageId === messageId &&
            !latest.inFlight.suppressed
            ? latest
            : null;
        }),
      ),
    );

  const start = (
    input: CreateRemoteInput,
    record: RemoteAgentRecord,
    recheckCaller?: Effect.Effect<void, RemoteAgentError>,
    beforeFirstTurn?: Effect.Effect<void, RemoteAgentError>,
  ) =>
    Effect.suspend(() => {
      const attempt: StartAttempt = { matched: false, marked: false, sent: false, refused: false };
      // Approved work keeps its record and route, and its next drain continues it.
      const backlog = beforeFirstTurn !== undefined;
      const noted = (check: Effect.Effect<void, RemoteAgentError> | undefined) =>
        backlog
          ? check?.pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  attempt.refused = true;
                }),
              ),
            )
          : check?.pipe(
              Effect.mapError((error) =>
                // The check speaks for itself only. It cannot know what this launch already sent.
                attempt.sent || record.createAttempted !== false
                  ? new RemoteAgentError({
                      detail: `${error.detail.replace(/\s*Nothing was sent\./g, "")} This launch may already have reached ${record.machineLabel}. Check there before launching it again, or the same work may run twice.`,
                    })
                  : error,
              ),
            );
      return runStart(attempt, input, record, noted(recheckCaller), noted(beforeFirstTurn)).pipe(
        Effect.onError(() => undoStart(record, attempt, backlog)),
      );
    });

  /**
   * Leaves only what a failed start proved. If no start ever sent anything, the
   * reservation goes, so the same request can start again. A Stop, hold or
   * handoff that arrived meanwhile keeps it. Otherwise the marks this start set
   * without cause go: both if it sent nothing, only the unconfirmed time if it
   * was refused. A send without an answer keeps them. Starts hold the agent's
   * lock, so `record` still has the marks of earlier attempts, and those stay.
   */
  const undoStart = (
    record: RemoteAgentRecord,
    { matched, marked, sent, refused }: StartAttempt,
    backlog: boolean,
  ) =>
    Effect.gen(function* () {
      if (!matched || (sent && !refused)) return;
      const current = Option.getOrNull(yield* store.get(record.threadId));
      if (!current || !samePlacement(current, record) || current.state !== "pending") return;
      if (
        !sent &&
        !backlog &&
        record.createAttempted === false &&
        !current.stoppingAt &&
        !current.waitId &&
        !current.handoff &&
        !current.preservedMoveWaitId
      )
        return yield* store.remove(record.threadId);
      if (!marked) return;
      yield* store.update(record.threadId, (latest) => {
        if (!samePlacement(latest, record) || latest.state !== "pending") return latest;
        const { createAttempted, startUnconfirmedAt } = record;
        return {
          ...Struct.omit(latest, [
            "startUnconfirmedAt",
            ...(sent ? [] : (["createAttempted"] as const)),
          ]),
          ...(sent || createAttempted === undefined ? {} : { createAttempted }),
          ...(startUnconfirmedAt === undefined ? {} : { startUnconfirmedAt }),
        };
      });
    }).pipe(Effect.ignore);

  const runStart = (
    attempt: StartAttempt,
    input: CreateRemoteInput,
    record: RemoteAgentRecord,
    recheckCaller?: Effect.Effect<void, RemoteAgentError>,
    beforeFirstTurn?: Effect.Effect<void, RemoteAgentError>,
  ) =>
    Effect.gen(function* () {
      // Read before the error is reworded for the caller.
      const noteRefusal = (error: RemoteAgentError) =>
        Effect.sync(() => {
          attempt.refused ||= !!(
            error.capacityDeferred ||
            error.turnRefused ||
            error.lifecycleRefused ||
            error.firstTurnUnsent
          );
        });
      if (
        (input.manager === true) !== (record.manager === true) ||
        (record.manager && !input.home.machineId) ||
        (record.placementOrigin &&
          (record.placementOrigin.machineId !== input.home.machineId ||
            record.placementOrigin.projectId !== input.home.project.id)) ||
        input.creator.id !== record.creatorThreadId ||
        input.home.project.id !== record.homeProjectId ||
        input.threadId !== record.threadId ||
        (record.firstMessageId !== undefined && input.ids.messageId !== record.firstMessageId) ||
        input.machineId !== record.machineId ||
        input.peerProjectId !== record.peerProjectId ||
        input.requestedModel !== record.requiredModel ||
        input.runtimeMode !== record.runtimeMode
      )
        return yield* new RemoteAgentError({ detail: "Retry with the original agent identity." });
      attempt.matched = true;
      if (recheckCaller) yield* recheckCaller;
      // A retry after a start that landed finds the request already in flight.
      if (
        record.stoppingAt ||
        record.inFlight?.suppressed ||
        record.handoff ||
        record.state === "lost" ||
        record.state === "settled"
      )
        return yield* placementChanged();
      if (record.waitId) return yield* onHold(record);
      if (record.firstMessageAccepted || record.state === "open") {
        const shell = yield* machines
          .shell(record.machineId, { fresh: true })
          .pipe(Effect.mapError((error) => unavailable(record.machineLabel, error)));
        if (recheckCaller) yield* recheckCaller;
        const latest = Option.getOrNull(
          yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
        );
        if (
          !livePlacement(shell, record) ||
          !latest ||
          !sameManagedState(latest, record) ||
          latest.stoppingAt ||
          latest.handoff ||
          latest.waitId ||
          latest.inFlight?.suppressed
        )
          return yield* placementChanged();
        return latest;
      }
      // Historical pending records predate the dispatch marker. Keep their placement pinned.
      const possiblyDispatched = record.createAttempted !== false;
      const pending = (current: RemoteAgentRecord) =>
        sameManagedState(current, record) &&
        current.state === "pending" &&
        !current.firstMessageAccepted &&
        !current.stoppingAt &&
        !current.waitId &&
        !current.handoff;
      const discardUnsent = Effect.gen(function* () {
        if (possiblyDispatched) return;
        const current = yield* store.get(record.threadId);
        if (
          Option.isSome(current) &&
          pending(current.value) &&
          current.value.createAttempted === false
        )
          yield* store.remove(record.threadId);
      }).pipe(Effect.ignore);
      const peerShell = yield* machines.shell(record.machineId, { fresh: true }).pipe(
        Effect.mapError((error) => unavailable(record.machineLabel, error)),
        Effect.tapError(() => discardUnsent),
        Effect.mapError(
          (error) =>
            new RemoteAgentError({
              detail: error.detail,
              stage: possiblyDispatched ? "start" : "create",
            }),
        ),
      );
      const peerProject = peerShell.projects.find((entry) => entry.id === record.peerProjectId);
      const alreadyThere = peerShell.threads.some((t) => t.id === record.threadId);
      if (alreadyThere && !possiblyDispatched) {
        // This home lost its record of an earlier start. Keep this one as attempted, so
        // a retry stays on that machine and nothing later says that nothing was sent.
        attempt.sent = true;
        yield* store
          .update(record.threadId, (current) =>
            samePlacement(current, record) ? { ...current, createAttempted: true } : current,
          )
          .pipe(Effect.mapError(storeFailed));
        return yield* new RemoteAgentError({
          detail: `The thread of ${record.title} is already on ${record.machineLabel}, but this machine has no record of starting it. Check there before launching it again, or the same work may run twice.`,
        });
      }
      if (
        !peerProject ||
        peerProject.assistant?.archivedAt != null ||
        peerProject.assistant?.retiredAt != null ||
        (record.manager && peerProject.assistant != null) ||
        (alreadyThere && !livePlacement(peerShell, record))
      )
        return yield* placementChanged();
      if (record.requiredModel && peerShell.projectRequiredModel !== true) {
        yield* discardUnsent;
        return yield* new RemoteAgentError({
          stage: possiblyDispatched ? "start" : "create",
          detail: `Update Control Plane on ${record.machineLabel} to verify required model ${record.requiredModel} before dispatch.`,
        });
      }
      const modelSelection = yield* machines
        .resolveModel(
          record.machineId,
          record.peerProjectId,
          peerProject.defaultModelSelection ?? input.baseModel,
          input.requestedModel,
          record.estimate,
        )
        .pipe(
          Effect.mapError(
            (error) =>
              new RemoteAgentError({
                detail: error.detail,
                stage: possiblyDispatched ? "start" : "create",
              }),
          ),
          Effect.tapError(() => discardUnsent),
        );

      if (recheckCaller) yield* recheckCaller;
      const startUnconfirmedAt = yield* nowIso;
      const marked = yield* store
        .update(record.threadId, (current) => {
          if (!pending(current)) return current;
          attempt.marked = true;
          return { ...current, createAttempted: true, startUnconfirmedAt };
        })
        .pipe(Effect.mapError(storeFailed));
      if (Option.isNone(marked) || !pending(marked.value)) return yield* placementChanged();
      if (recheckCaller) {
        yield* recheckCaller;
        const latest = yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed));
        if (Option.isNone(latest) || !pending(latest.value) || !latest.value.createAttempted)
          return yield* placementChanged();
      }
      // A reconciled backlog retry can only continue the observed shell.
      if (beforeFirstTurn && possiblyDispatched && !livePlacement(peerShell, record))
        return yield* placementChanged();
      const createCommand = {
        type: "thread.create",
        commandId: CommandId.make(input.ids.createCommandId),
        threadId: ThreadId.make(record.threadId),
        projectId: ProjectId.make(record.peerProjectId),
        title: record.title,
        modelSelection,
        runtimeMode: record.runtimeMode,
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: record.createdAt,
      } satisfies PeerCommand;
      // A first launch of an automatic worker sends its create with the first
      // turn, so the peer takes one launch check for both and can refuse before
      // creating anything. A retry may follow a create that landed, and a named
      // or manager create keeps its own route.
      const bundled = input.automatic === true && !possiblyDispatched && !record.manager;
      // A deferred first turn can already have a verified peer shell.
      if (!bundled && (!possiblyDispatched || !livePlacement(peerShell, record))) {
        attempt.sent = true;
        yield* send(
          createCommand,
          record,
          undefined,
          record.manager && input.home.machineId
            ? {
                machineId: input.home.machineId,
                projectId: ProjectId.make(record.homeProjectId),
                creatorThreadId: ThreadId.make(record.creatorThreadId),
              }
            : undefined,
        ).pipe(
          Effect.tapError(noteRefusal),
          // A lost response can follow a successful create. Keep the original placement.
          Effect.mapError(
            (error) => new RemoteAgentError({ detail: error.detail, stage: "start" }),
          ),
        );
      }
      const observeWorkspace = (
        ready: (current: RemoteAgentRecord) => boolean,
        options?: { readonly keepObserved: boolean },
      ) =>
        Effect.gen(function* () {
          const checkpoint = yield* machines
            .workspace(record.machineId, record.peerProjectId, record.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          yield* store
            .update(record.threadId, (current) =>
              !ready(current) ||
              (options?.keepObserved &&
                checkpoint === null &&
                (current.workspaceRoot ?? current.workspacePosition ?? current.workspaceCheckpoint))
                ? current
                : {
                    ...current,
                    workspaceRoot: observedWorkspaceRoot(checkpoint),
                    workspacePosition: checkpoint?.position ?? checkpoint?.workspace ?? null,
                    workspaceCheckpoint: checkpoint?.workspace ?? null,
                  },
            )
            .pipe(Effect.mapError(storeFailed));
        });
      if (!bundled) yield* observeWorkspace(pending);
      const preamble = `You are running on ${record.machineLabel} for the Project "${input.home.project.title}", started by ${input.creator.title} on ${input.home.label}. This machine has its own copy of the Project folder: read its AGENTS.md here, and your changes stay on this machine.\n\n`;
      yield* startRequest(marked.value, {
        ...(bundled ? { bundledCreate: createCommand } : {}),
        beforeFirstTurn,
        requireEmpty: !!beforeFirstTurn && possiblyDispatched,
        origin: "create",
        onDispatch: () => {
          attempt.sent = true;
        },
        recheckCaller,
        ...(input.home.machineId
          ? {
              placementHome: {
                machineId: input.home.machineId,
                projectId: ProjectId.make(record.homeProjectId),
              },
            }
          : {}),
        ...(input.projectContext ? { placementContext: input.projectContext } : {}),
        messageId: input.ids.messageId,
        text: `${preamble}${input.message}`,
        replyTo: input.creator.id,
        sender: input.creator,
        baselineTurnId: null,
        createdAt: input.createdAt,
      }).pipe(
        Effect.tapError(noteRefusal),
        Effect.catch((error) =>
          bundled && error.createRefused
            ? // Proven uncreated on the peer: drop the reservation so the caller can
              // place it elsewhere. A Stop or hold that arrived meanwhile wins.
              Effect.gen(function* () {
                const current = yield* store
                  .get(record.threadId)
                  .pipe(Effect.mapError(storeFailed));
                if (Option.isNone(current) || !pending(current.value))
                  return yield* placementChanged();
                yield* store.remove(record.threadId).pipe(Effect.mapError(storeFailed));
                return yield* new RemoteAgentError({
                  detail: error.detail,
                  stage: "create",
                  createRefused: true,
                });
              })
            : Effect.fail(error),
        ),
        Effect.mapError((error) =>
          error.createRefused
            ? error
            : new RemoteAgentError({
                detail:
                  error.detail === "capacity controller unavailable"
                    ? `${error.detail}. Thread ${record.threadId} was created but its first turn was deferred. Check that thread before retrying. Reuse the original clientRequestId if supplied.`
                    : error.detail,
                stage: "start",
                ...(error.capacityDeferred ? { capacityDeferred: error.capacityDeferred } : {}),
                ...(error.firstTurnUnsent ? { firstTurnUnsent: true } : {}),
              }),
        ),
      );
      // The peer workspace exists only once the bundled create landed. The bridge
      // refreshes it on its own, so this late reading applies only while nothing
      // changed since it was taken: no newer bridge observation, request, Stop,
      // hold or handoff. A failed (null) reading never erases an earlier one.
      if (bundled) {
        const before = Option.getOrNull(
          yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
        );
        const unchanged = (current: RemoteAgentRecord) =>
          before !== null &&
          samePlacement(current, record) &&
          current.state === "open" &&
          !current.stoppingAt &&
          !current.handoff &&
          !current.waitId &&
          (current.inFlight?.messageId ?? null) === (before.inFlight?.messageId ?? null) &&
          current.workspaceObservedFor === before.workspaceObservedFor &&
          (current.workspaceRoot ?? null) === (before.workspaceRoot ?? null);
        yield* observeWorkspace(unchanged, { keepObserved: true });
      }
      const started = Option.getOrNull(
        yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
      );
      if (
        !started ||
        !samePlacement(started, record) ||
        started.state !== "open" ||
        started.stoppingAt ||
        started.handoff ||
        started.waitId
      )
        return yield* placementChanged();
      return started;
    });

  const readView = (record: RemoteAgentRecord, turnLimit: number, decisionRequest?: string) =>
    machines.thread(record.machineId, record.threadId, turnLimit, undefined, decisionRequest).pipe(
      Effect.tapError((error) =>
        error.kind === "unauthorized" ? machines.markNeedsRelink(record.machineId) : Effect.void,
      ),
      Effect.mapError((error) => unavailable(record.machineLabel, error)),
    );

  const lostError = (record: RemoteAgentRecord) =>
    new RemoteAgentError({
      detail: `${record.title} is no longer on ${record.machineLabel}: the thread was deleted or archived there.`,
    });

  /** Why the machine has no thread for `record`. A pending launch can have moved on meanwhile. */
  const missingError = Effect.fnUntraced(function* (record: RemoteAgentRecord) {
    const { title, machineLabel } = record;
    const current =
      record.state === "pending"
        ? Option.getOrNull(yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)))
        : record;
    const failed = (detail: string) => new RemoteAgentError({ detail });
    // A start that failed before it sent anything gives up its record, and the same
    // request can be starting again.
    if (!current || !samePlacement(current, record))
      return failed(
        `${title} is no longer being launched on ${machineLabel} as it was. That launch was given up or placed again, there or on another machine. Check the agent list before launching it again.`,
      );
    if (current.state === "pending")
      return failed(
        current.createAttempted === false
          ? `${title} has not started on ${machineLabel} yet, and may still be starting. Do not launch it again. Read it again in a moment.`
          : `Control Plane does not know whether ${title} started. Its thread is not on ${machineLabel} now. Check ${machineLabel} before launching it again.`,
      );
    if (current.createAttempted === false)
      return failed(`${title} never started on ${machineLabel}: nothing was sent.`);
    if (record.state === "pending" && current.state === "open")
      return failed(`${title} started on ${machineLabel} while it was being read. Read it again.`);
    return lostError(current);
  });

  const viewOf = (thread: {
    readonly latestTurn: PeerThreadView["latestTurn"];
    readonly session: PeerThreadView["session"];
  }): PeerThreadView => ({
    latestTurn: thread.latestTurn,
    session: thread.session,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    latestUserMessageAt: null,
  });

  const read: RemoteAgentsShape["read"] = (record, turns) =>
    Effect.gen(function* () {
      const detail = yield* readView(record, turns);
      if (Option.isNone(detail)) return yield* yield* missingError(record);
      const thread = detail.value.thread;
      const view = viewOf(thread);
      const failedStart =
        record.failedStartRequestId !== undefined &&
        !record.inFlight &&
        thread.id === record.threadId &&
        thread.projectId === record.peerProjectId &&
        thread.createdAt === (record.peerCreatedAt ?? record.createdAt) &&
        thread.messages.at(-1)?.id === record.failedStartRequestId &&
        !thread.session?.activeTurnId &&
        thread.session?.status !== "running";
      const waiting =
        record.lastPhase === "waiting_for_approval" || record.lastPhase === "waiting_for_input";
      return {
        phase: failedStart
          ? "failed"
          : waiting
            ? record.lastPhase
            : remotePhase({
                thread: view,
                reachable: true,
                requestPending:
                  record.inFlight !== null &&
                  view.latestTurn?.turnId === record.inFlight.baselineTurnId,
              }),
        turns: remoteReadTurns({
          messages: thread.messages,
          latestTurnState: failedStart ? "error" : (thread.latestTurn?.state ?? null),
          limit: turns,
        }),
      };
    });

  const lifecycleTarget = Effect.fn("RemoteAgents.lifecycleTarget")(function* (
    record: RemoteAgentRecord,
    options: LifecycleOptions,
    settling: boolean,
    /** Without the thread list, only the machine's own check of the command applies. */
    listed = true,
  ) {
    if (options.oneOffOnly && record.manager)
      return yield* new RemoteAgentError({ detail: "Only the coordinator can manage this role." });
    let reconcileArchive = false;
    // A legacy record's peer thread carries its own creation time. Lifecycle
    // commands must name that time; the record's identity stays unchanged.
    let observedPeerCreatedAt: string | undefined;
    // The registry owns lineage. The peer owns current pins and live requests.
    if (
      listed &&
      options.oneOffOnly &&
      !(record.state === "pending" && record.createAttempted === false)
    ) {
      const shell = yield* machines
        .shell(record.machineId, { fresh: true })
        .pipe(Effect.mapError((error) => unavailable(record.machineLabel, error)));
      const thread = shell.threads.find(
        (t) => t.id === record.threadId && t.projectId === record.peerProjectId,
      );
      const project = shell.projects.find((p) => p.id === record.peerProjectId);
      if (
        !settling &&
        options.archive &&
        record.stoppingAt &&
        (!thread || thread.archivedAt != null)
      ) {
        // The active shell omits archived threads. Only a matching receipt
        // from the original destination can finish this attempt.
        reconcileArchive = true;
      } else if (
        !thread ||
        !matchesLifecyclePeerCreatedAt(record, thread.createdAt) ||
        !project ||
        thread.archivedAt !== null ||
        thread.pinnedAt != null ||
        project.assistant?.coordinatorThreadId === thread.id
      )
        return yield* new RemoteAgentError({
          detail: "This is no longer a managed one-off agent.",
        });
      if (thread && !reconcileArchive) observedPeerCreatedAt = thread.createdAt;
      if (
        settling &&
        thread &&
        (isThreadBusy(thread) ||
          thread.latestTurn?.state === "running" ||
          thread.backgroundLiveness != null)
      )
        return yield* new RemoteAgentError({
          detail: "The linked agent still has work in flight.",
        });
    }
    if (options.authorize) yield* options.authorize;
    const current = Option.getOrNull(
      yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
    );
    if (
      !current ||
      current.handoff ||
      current.threadId !== record.threadId ||
      current.machineId !== record.machineId ||
      current.peerProjectId !== record.peerProjectId ||
      current.peerCreatedAt !== record.peerCreatedAt ||
      current.homeProjectId !== record.homeProjectId ||
      current.creatorThreadId !== record.creatorThreadId ||
      current.manager !== record.manager ||
      current.createdAt !== record.createdAt ||
      current.lastRecoveredWaitId !== record.lastRecoveredWaitId ||
      current.lastResumedWaitId !== record.lastResumedWaitId
    )
      return yield* lostError(record);
    let peerSettled = false;
    if (settling && remoteSettlementBlocked(current)) {
      if (remoteSettlementBlockedByWork(current))
        return yield* new RemoteAgentError({ detail: "The linked agent is busy or on hold." });
      // Only an automatic hold or an outage-era phase remains. The original
      // machine must answer now with the same thread, idle.
      const shell = yield* machines
        .shell(current.machineId, { fresh: true })
        .pipe(Effect.mapError((error) => unavailable(current.machineLabel, error)));
      const thread = shell.threads.find((t) => t.id === current.threadId);
      if (
        !thread ||
        thread.projectId !== current.peerProjectId ||
        !matchesLifecyclePeerCreatedAt(current, thread.createdAt) ||
        thread.archivedAt !== null ||
        isThreadBusy(thread) ||
        thread.latestTurn?.state === "running" ||
        thread.backgroundLiveness != null
      )
        return yield* new RemoteAgentError({ detail: "The linked agent is busy or on hold." });
      peerSettled = thread.settledAt !== null;
      observedPeerCreatedAt = thread.createdAt;
    }
    if (reconcileArchive && current.stoppingAt !== record.stoppingAt)
      return yield* lostError(record);
    const lifecycle =
      current.peerCreatedAt == null &&
      observedPeerCreatedAt !== undefined &&
      observedPeerCreatedAt !== current.createdAt
        ? { ...current, peerCreatedAt: observedPeerCreatedAt }
        : current;
    return { current, lifecycle, reconcileArchive, peerSettled };
  });

  const sendLifecycle = (
    options: LifecycleOptions,
    command: Extract<
      PeerCommand,
      { type: "thread.turn.interrupt" | "thread.session.stop" | "thread.archive" | "thread.settle" }
    >,
    record: RemoteAgentRecord,
  ) =>
    Effect.gen(function* () {
      if (options.authorize)
        yield* options.authorize.pipe(
          Effect.mapError(
            (error) => new RemoteAgentError({ detail: error.detail, lifecycleRefused: true }),
          ),
        );
      yield* send(
        {
          ...command,
          agentLifecycle: {
            projectId: ProjectId.make(record.peerProjectId),
            createdAt: record.peerCreatedAt ?? record.createdAt,
            oneOffOnly: options.oneOffOnly === true,
          },
        },
        record,
      );
    });

  const stop = (record: RemoteAgentRecord, options: LifecycleOptions, listed: boolean) =>
    Effect.gen(function* () {
      const createdAt = yield* nowIso;
      if (record.state === "pending" && record.createAttempted === false) {
        yield* store
          .update(record.threadId, (current) => ({
            ...handOver(current, "stopped"),
            state: "settled",
            endedAt: createdAt,
            stoppingAt: null,
            inFlight: null,
          }))
          .pipe(Effect.mapError(storeFailed));
        return { stopped: true, archived: false };
      }
      const working = record.inFlight !== null && !record.inFlight.suppressed;
      const dropped = record.queuedSends.filter((send) => !isQueuedResult(record, send)).length;
      // Before the interrupt: the bridge must not push the cut-off request's result.
      yield* store
        .update(record.threadId, (current) => ({
          ...current,
          stoppingAt: current.stoppingAt ?? createdAt,
          ...(current.manager && { statusFollowUp: null }),
        }))
        .pipe(Effect.mapError(storeFailed));
      const key = `${record.threadId}:${record.stoppingAt ?? createdAt}`;
      // Only a refusal of the first step can release the queue. Later refusals
      // cannot undo an acknowledged interrupt or session stop. An earlier Stop is only
      // given up once the thread list was read: this one may be refused for its sender.
      const recoverFirstRefusal = (error: RemoteAgentError) =>
        error.lifecycleRefused && (!record.stoppingAt || (listed && error.turnRefused))
          ? store
              .update(record.threadId, (latest) => ({ ...latest, stoppingAt: null }))
              .pipe(Effect.mapError(storeFailed))
          : Effect.void;
      if (working) {
        yield* sendLifecycle(
          options,
          {
            type: "thread.turn.interrupt",
            commandId: CommandId.make(`cp-remote-stop:${key}`),
            threadId: ThreadId.make(record.threadId),
            createdAt,
          },
          record,
        ).pipe(Effect.tapError(recoverFirstRefusal));
      }
      yield* sendLifecycle(
        options,
        {
          type: "thread.session.stop",
          commandId: CommandId.make(`cp-remote-session-stop:${key}`),
          threadId: ThreadId.make(record.threadId),
          createdAt,
        },
        record,
      ).pipe(Effect.tapError((error) => (working ? Effect.void : recoverFirstRefusal(error))));
      if (options.archive) {
        yield* sendLifecycle(
          options,
          {
            type: "thread.archive",
            commandId: CommandId.make(`cp-remote-archive:${key}`),
            threadId: ThreadId.make(record.threadId),
          },
          record,
        );
        yield* store
          .update(record.threadId, (current) => ({
            ...handOver(current, "stopped"),
            stoppingAt: null,
            state: "settled",
            archiveConfirmed: true,
            endedAt: createdAt,
            inFlight: null,
          }))
          .pipe(Effect.mapError(storeFailed));
      } else {
        yield* store
          .update(record.threadId, (current) => ({
            ...handOver(current, "stopped"),
            ...(current.state === "pending"
              ? { state: "settled" as const, endedAt: createdAt }
              : {}),
            stoppingAt: null,
            inFlight: null,
          }))
          .pipe(Effect.mapError(storeFailed));
      }
      return {
        stopped: record.state === "pending" || working || dropped > 0,
        archived: options.archive,
      };
    });

  /** `peerSettled`: the original machine already settled the thread, so only the record changes. */
  const settle = (record: RemoteAgentRecord, options: LifecycleOptions, peerSettled = false) =>
    Effect.gen(function* () {
      const createdAt = yield* nowIso;
      const key = `${record.threadId}:${createdAt}`;
      if (!peerSettled)
        yield* sendLifecycle(
          options,
          {
            type: "thread.settle",
            commandId: CommandId.make(`cp-remote-settle:${key}`),
            threadId: ThreadId.make(record.threadId),
          },
          record,
        );
      if (options.archive) {
        yield* sendLifecycle(
          options,
          {
            type: "thread.archive",
            commandId: CommandId.make(`cp-remote-settle:archive:${key}`),
            threadId: ThreadId.make(record.threadId),
          },
          record,
        );
      }
      yield* store
        .update(record.threadId, (current) => ({
          ...handOver(current, "settled"),
          state: "settled",
          ...(options.archive ? { archiveConfirmed: true as const } : {}),
          endedAt: createdAt,
          ...(current.waitId ? { waitId: null } : {}),
        }))
        .pipe(Effect.mapError(storeFailed));
      return { archived: options.archive };
    });

  /**
   * True when the machine reports the thread gone, archived, or present with
   * nothing running or waiting on a decision. False when it is working, and
   * null when the machine cannot be read.
   */
  const peerIdleOrGone = (record: RemoteAgentRecord) =>
    machines.shell(record.machineId, { fresh: true }).pipe(
      Effect.map((shell) => {
        const thread = shell.threads.find(
          (t) => t.id === record.threadId && t.projectId === record.peerProjectId,
        );
        return (
          !thread ||
          thread.archivedAt != null ||
          !(
            isThreadBusy(thread) ||
            thread.latestTurn?.state === "running" ||
            thread.backgroundLiveness != null ||
            thread.hasPendingApprovals ||
            thread.hasPendingUserInput
          )
        );
      }),
      Effect.orElseSucceed(() => null),
    );

  const retireLost = (threadId: string) =>
    Effect.gen(function* () {
      const endedAt = yield* nowIso;
      yield* store
        .update(threadId, (current) => ({
          ...current,
          state: "lost",
          endedAt,
          stoppingAt: null,
          waitId: null,
          inFlight: null,
          queuedSends: [],
        }))
        .pipe(Effect.mapError(storeFailed));
    });

  /**
   * The machine refused a Stop or Settle for a thread it no longer runs (gone,
   * archived, replaced or idle). Its refusal repeats on every retry, so record
   * the agent as lost instead of leaving it stuck. Never with a request,
   * queued message or queued result outstanding: the bridge owns those.
   */
  const retireRefused = (record: RemoteAgentRecord, error: RemoteAgentError) =>
    Effect.gen(function* () {
      const current = error.turnRefused
        ? Option.getOrNull(yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)))
        : null;
      if (
        !current ||
        current.inFlight ||
        current.queuedSends.length > 0 ||
        current.handoff ||
        (yield* peerIdleOrGone(current)) !== true
      )
        return yield* error;
      yield* retireLost(current.threadId);
    });

  /**
   * A Stop marker the machine never confirmed clears once it reports the
   * thread idle or gone. Only the marker the caller saw: a Stop recorded
   * after its read still blocks.
   */
  const clearSettledStop = (record: RemoteAgentRecord) =>
    Effect.gen(function* () {
      const current = Option.getOrNull(
        yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
      );
      if (
        !current?.stoppingAt ||
        current.stoppingAt !== record.stoppingAt ||
        current.inFlight ||
        current.handoff ||
        current.waitId
      )
        return;
      if ((yield* peerIdleOrGone(current)) !== true) return;
      yield* store
        .update(record.threadId, (latest) =>
          latest.stoppingAt === current.stoppingAt ? { ...latest, stoppingAt: null } : latest,
        )
        .pipe(Effect.mapError(storeFailed));
    });

  const dismiss: RemoteAgentsShape["dismiss"] = (record, options) =>
    Effect.gen(function* () {
      if (options.oneOffOnly)
        return yield* new RemoteAgentError({
          detail: "Only the Project coordinator can dismiss a linked agent.",
        });
      if (options.authorize) yield* options.authorize;
      const current = Option.getOrNull(
        yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
      );
      if (
        !current ||
        current.homeProjectId !== record.homeProjectId ||
        current.machineId !== record.machineId ||
        current.createdAt !== record.createdAt
      )
        return yield* lostError(record);
      if (current.state === "settled" || current.state === "lost") return;
      if (current.handoff)
        return yield* new RemoteAgentError({
          detail: "The linked agent is moving between machines. Wait for the move to finish.",
        });
      if (current.inFlight || current.queuedSends.length > 0)
        return yield* new RemoteAgentError({
          detail:
            "The linked agent still has a request or result outstanding. Wait for it, or stop the agent first.",
        });
      if ((yield* peerIdleOrGone(current)) === false)
        return yield* new RemoteAgentError({
          detail: `${current.machineLabel} reports this agent still working. Stop it first.`,
        });
      yield* retireLost(current.threadId);
    });

  const reassign: RemoteAgentsShape["reassign"] = (record, managerId, options) =>
    Effect.gen(function* () {
      if (options.oneOffOnly)
        return yield* new RemoteAgentError({
          detail: "Only the Project coordinator can reassign a linked agent.",
        });
      if (options.authorize) yield* options.authorize;
      const current = Option.getOrNull(
        yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
      );
      if (!current || !samePlacement(current, record)) return yield* placementChanged();
      if (current.manager || managerId === current.threadId)
        return yield* new RemoteAgentError({ detail: "Only a linked worker can be reassigned." });
      if (current.state !== "open" && current.state !== "settled")
        return yield* new RemoteAgentError({
          detail: "This linked agent is not running. Settle or dismiss it instead.",
        });
      if (current.handoff || current.stoppingAt)
        return yield* new RemoteAgentError({
          detail: "The linked agent is moving or stopping. Retry once that finishes.",
        });
      let creatorPlacement: RemoteAgentRecord["creatorPlacement"];
      if (options.linked) {
        const next = Option.getOrNull(
          yield* store.get(managerId).pipe(Effect.mapError(storeFailed)),
        );
        if (
          !next ||
          next.homeProjectId !== current.homeProjectId ||
          !isActiveManager(next, options.coordinatorId)
        )
          return yield* new RemoteAgentError({
            detail: "The new manager is not an active manager in this Project.",
          });
        creatorPlacement = placementIdentity(next);
      }
      yield* store
        .update(current.threadId, (latest) => {
          if (!samePlacement(latest, current)) return latest;
          const { creatorPlacement: _previous, ...rest } = latest;
          return {
            ...rest,
            creatorThreadId: managerId,
            ...(latest.assignment && latest.creatorThreadId !== managerId
              ? {
                  assignment: {
                    ...latest.assignment,
                    version: (latest.assignment.version ?? 1) + 1,
                    transferred: true,
                  },
                }
              : {}),
            ...(creatorPlacement ? { creatorPlacement } : {}),
          };
        })
        .pipe(Effect.mapError(storeFailed));
      const saved = Option.getOrNull(
        yield* store.get(current.threadId).pipe(Effect.mapError(storeFailed)),
      );
      if (saved?.creatorThreadId !== managerId) return yield* placementChanged();
      return saved;
    });

  const sendMessage = (
    record: RemoteAgentRecord,
    input: Parameters<RemoteAgentsShape["send"]>[1],
    onDispatch: () => void,
    caller?: {
      readonly original: RemoteAgentRecord;
      readonly recheck: Effect.Effect<void, RemoteAgentError>;
    },
    attempt: SendAttempt = { id: NodeCrypto.randomUUID() },
  ) =>
    Effect.gen(function* () {
      const stored = Option.getOrNull(
        yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
      );
      const refused = (reason: string) =>
        new RemoteAgentError({ detail: reason + " Nothing was sent.", turnRefused: true });
      if (input.coordinatorInstruction) {
        if (!stored || !samePlacement(stored, record) || stored.creatorThreadId !== input.sender.id)
          return yield* refused("Linked agent ownership or placement changed.");
        if (stored.waitId) return yield* refused(onHold(stored).detail);
        // A new instruction from the owner may wake an agent that was settled.
        const settled = stored.state === "settled" && !stored.archiveConfirmed;
        if (!isActivePlacement(settled ? { ...stored, state: "open", endedAt: null } : stored))
          return yield* refused(
            stored.stoppingAt || stored.inFlight?.suppressed
              ? `A Stop is pending for "${stored.title}" on ${stored.machineLabel}. Wait for it to finish.`
              : stored.unreachableSince || stored.lastPhase === "stale"
                ? `${stored.machineLabel} is not reachable. Send this again when it is back online.`
                : `"${stored.title}" is closed or on hold. Check it in cp_agent_list, or start a new agent.`,
          );
      }
      if (caller) yield* caller.recheck;
      const managed = caller ? managedBinding(record, caller.original) : undefined;
      if (
        managed &&
        (input.replyTo !== input.sender.id ||
          !stored ||
          !sameManagedState(stored, record) ||
          !canManage(stored, input.sender.id, managed))
      )
        return yield* placementChanged();
      if (
        input.requiredAnswer &&
        (!stored || !samePlacement(stored, record) || !isActivePlacement(stored))
      )
        return yield* placementChanged();
      const settledPeer = (peer: RemoteAgentRecord) =>
        peer.creatorThreadId === input.sender.id
          ? `"${peer.title}" is settled. Send it with cp_thread_send to wake it.`
          : `"${peer.title}" is settled. Only its manager can wake it.`;
      const ownerAnswer = !input.revisionOf && input.text.startsWith(answerPrefix);
      const otherManager = `"${record.title}" has another manager now. Ask the coordinator to send it.`;
      if (ownerAnswer && stored?.creatorThreadId !== input.sender.id)
        return yield* refused(otherManager);
      if (
        input.revisionOf &&
        (!stored ||
          !samePlacement(stored, record) ||
          stored.firstMessageId !== record.firstMessageId ||
          stored.waitId)
      )
        return yield* placementChanged();
      const latest =
        stored?.waitId && stored.machineId === record.machineId
          ? yield* recoverOutageHold(machines, store, stored).pipe(Effect.mapError(storeFailed))
          : stored;
      let messageId = `${REMOTE_SEND_PREFIX}${record.threadId}:${input.peer === true ? REMOTE_PEER_SEGMENT : ""}${input.receiptId ?? attempt.id}`;
      if (input.peer && latest?.machineId === record.machineId) {
        const refused = latest.peerReceipts?.find(
          (item) =>
            item.refusal !== undefined &&
            item.senderThreadId === input.sender.id &&
            (item.messageId === messageId ||
              // An answer holds its own claim, so equal wording is a new attempt.
              (!input.revisionOf &&
                !isPeerAnswer(messageId) &&
                !item.refusalWindowClosed &&
                item.text === input.text)),
        );
        if (refused?.refusal !== undefined)
          return yield* new RemoteAgentError({ detail: refused.refusal, turnRefused: true });
      }
      if (
        !latest ||
        latest.handoff ||
        latest.machineId !== record.machineId ||
        latest.stoppingAt ||
        (input.peer && latest.state !== "open")
      )
        return yield* input.peer && latest?.state === "settled"
          ? refused(settledPeer(latest))
          : new RemoteAgentError({ detail: "This agent cannot receive messages." });
      if (latest.waitId) return yield* onHold(latest);
      const createdAt = yield* nowIso;
      const shell = yield* machines.shell(latest.machineId, { fresh: true }).pipe(
        Effect.tapError((error) =>
          error.kind === "unauthorized" ? machines.markNeedsRelink(latest.machineId) : Effect.void,
        ),
        Effect.mapError((error) => unavailable(latest.machineLabel, error)),
      );
      const view = shell.threads.find(
        (thread) => thread.id === latest.threadId && thread.projectId === latest.peerProjectId,
      );
      if (!view || view.archivedAt !== null) return yield* lostError(latest);
      const awaitsUser = view.hasPendingApprovals || view.hasPendingUserInput;
      const answerFirst = `"${latest.title}" awaits approval or user input. Ask the user to answer it on ${latest.machineLabel}, then send this again.`;
      if (
        input.revisionOf &&
        (view.settledAt !== null || view.createdAt !== (latest.peerCreatedAt ?? latest.createdAt))
      )
        return yield* placementChanged();
      if (
        input.revisionOf &&
        (input.text.startsWith(answerPrefix) || isContinuation(input.text)) &&
        (!isActivePlacement(latest) ||
          latest.inFlight ||
          latest.queuedSends.length ||
          isThreadBusy(view) ||
          view.latestTurn?.turnId !== input.revisionOf ||
          view.latestTurn.state !== "completed")
      )
        return yield* awaitsUser ? refused(answerFirst) : placementChanged();
      if ((managed || (input.requiredAnswer && latest.manager)) && !livePlacement(shell, latest))
        return yield* placementChanged();
      if (input.coordinatorInstruction) {
        if (!livePlacement(shell, latest)) return yield* refused("Linked agent placement changed.");
      }
      const halt = sessionHalt(view);
      if (halt) return yield* refused(haltDetail(halt, latest.title, latest.machineLabel));
      // Any other request waits in the queue for the decision instead.
      if ((input.coordinatorInstruction || ownerAnswer) && !managed && awaitsUser)
        return yield* refused(answerFirst);
      const request = latest.inFlight;
      const busy = request !== null || isThreadBusy(view);
      // Only the recipient of an outstanding worker message can answer it mid-turn.
      // This also finds messages that 0.0.107 delivered before the home updated.
      let answering: string | undefined;
      let answerTurnId: TurnId | undefined;
      let unverified = "The assignment is no longer the active running turn.";
      if (
        !input.coordinatorInstruction &&
        // This answers an earlier report, not a question from the running turn.
        !ownerAnswer &&
        // A claimed send is new work, which waits for the turn to end.
        (!input.receiptId || input.requiredAnswer) &&
        request &&
        !request.suppressed &&
        !request.noResult &&
        request.replyTo === input.sender.id &&
        input.replyTo === input.sender.id &&
        latest.state === "open"
      ) {
        if (view.hasPendingApprovals || view.hasPendingUserInput) {
          const action = view.hasPendingApprovals
            ? "respond to the approval request"
            : "answer the pending input request";
          return yield* new RemoteAgentError({
            detail: `Open "${latest.title}" on ${latest.machineLabel} to ${action}.`,
          });
        }
        if (
          view.settledAt === null &&
          view.latestTurn?.state === "running" &&
          view.latestTurn.turnId !== request.baselineTurnId
        ) {
          unverified = "No unanswered question matched this assignment.";
          const prefix = agentPeerMessageId(input.sender.id, latest.threadId, "");
          // Recovery can stamp sentAt after the question. An exact question is
          // bound to the assignment and guarded running turn below, irrespective of clocks.
          const [message] = yield* sql<{ message_id: string; assignment: string | null }>`
            SELECT message_id, json_extract(source_json, '$.clarificationOf') AS assignment
            FROM projection_thread_messages
            WHERE thread_id = ${input.sender.id} AND role = 'user'
              AND CASE WHEN ${input.requiredAnswer?.question ?? null} IS NULL
                THEN created_at >= ${request.sentAt} ELSE message_id = ${input.requiredAnswer?.question ?? null} END
              AND instr(message_id, ${prefix}) = 1 AND json_extract(source_json, '$.kind') = 'agent'
              AND json_extract(source_json, '$.threadId') = ${latest.threadId}
            ORDER BY created_at DESC, rowid DESC LIMIT 1
          `.pipe(
            Effect.mapError(
              () => new RemoteAgentError({ detail: "Could not read the worker's message." }),
            ),
          );
          if (
            message &&
            message.message_id !== request.answeredPeerMessageId &&
            ((!input.requiredAnswer && message.assignment === null) ||
              message.assignment === request.messageId)
          ) {
            // A running thread may already be on a later human turn. Only
            // convert ordinary work to a steer after proving ownership. If
            // detail is unavailable, leave the ordinary send in FIFO order.
            const detail = Option.getOrUndefined(
              yield* readView(latest, 2).pipe(Effect.orElseSucceed(() => Option.none())),
            );
            if (
              (input.revisionOf || input.requiredAnswer) &&
              detail &&
              (detail.thread.createdAt !== view.createdAt || detail.thread.settledAt !== null)
            )
              return yield* placementChanged();
            unverified = detail
              ? "The linked machine did not confirm this assignment on the guarded running turn."
              : "The linked machine did not return turn details.";
            const current = view.latestTurn.turnId;
            if (
              detail &&
              detail.thread.id === latest.threadId &&
              detail.thread.projectId === latest.peerProjectId &&
              detail.thread.archivedAt === null &&
              detail.thread.deletedAt === null &&
              detail.thread.latestTurn?.turnId === current &&
              detail.thread.latestTurn.state === "running" &&
              detail.page?.agentTurns?.some(
                (turn) =>
                  turn.requestId === request.messageId &&
                  turn.turnId === current &&
                  turn.state === "running" &&
                  turn.guardedAnswer === true,
              )
            ) {
              answering = message.message_id;
              answerTurnId = current;
            }
          }
        }
      }
      if (
        input.requiredAnswer &&
        (request?.messageId !== input.requiredAnswer.assignment ||
          answering !== input.requiredAnswer.question)
      )
        return yield* new RemoteAgentError({
          detail: `Could not verify the original worker turn. ${unverified} Nothing was sent or queued. Reconcile the original assignment before continuing.`,
        });
      if (answering) {
        // Retry the same command if the peer accepted the reply but the acknowledgment was lost.
        const digest = NodeCrypto.createHash("sha256")
          .update(yield* encodeJson([answering, input.text]))
          .digest("hex");
        messageId = `${REMOTE_SEND_PREFIX}${latest.threadId}:${input.peer ? REMOTE_PEER_SEGMENT : ""}reply:${digest}`;
      }
      // An earlier attempt may have answered it. Only the same reply may go out again.
      if (attempt.answered && attempt.answered !== (answering && messageId))
        return yield* attempt.doubt!;
      const userDecision =
        !answering &&
        !input.revisionOf &&
        !input.receiptId &&
        !input.assignmentContext &&
        input.replyTo === input.sender.id &&
        isActiveManager(latest, input.sender.id)
          ? yield* currentDecision(sql, latest, {
              text: input.text,
              sender: input.sender,
              messageId,
            }).pipe(Effect.mapError(storeFailed))
          : undefined;
      if (userDecision) {
        const digest = NodeCrypto.createHash("sha256")
          .update(
            yield* encodeJson([userDecision.status, userDecision.opened, userDecision.answer]),
          )
          .digest("hex");
        messageId =
          REMOTE_SEND_PREFIX +
          record.threadId +
          ":" +
          (input.peer ? REMOTE_PEER_SEGMENT : "") +
          digest;
        const prior = latest.queuedSends.find(
          (q) => q.decision?.answer === userDecision.answer && !q.failure,
        );
        if (
          prior ||
          latest.deliveredDecision === userDecision.answer ||
          latest.reconciledDecisions?.includes(messageId)
        ) {
          const { settledAt } = view;
          // Sent again after a settle, the waiting decision wakes the agent.
          if (prior && (settledAt !== null || latest.state === "settled") && !input.peer)
            yield* store
              .update(record.threadId, (current) =>
                closedSince(current, latest)
                  ? current
                  : reopened(settledAt === null ? current : supersede(current, latest, settledAt)),
              )
              .pipe(Effect.mapError(storeFailed));
          return {
            queued: !!prior,
            duplicate: true,
            ...(prior ? { messageId: prior.messageId } : {}),
          };
        }
      }
      const revision = input.revisionOf
        ? { revisionOf: input.revisionOf, revisionPlacement: placementIdentity(latest) }
        : {};
      const waking = view.settledAt === null ? {} : { wakes: view.settledAt };
      const requested = input.peerMessageLimits ?? DEFAULT_PEER_MESSAGE_LIMITS;
      const limits = linkedPeerLimits(requested, shell);
      const waiting = {
        ...managed,
        ...waking,
        ...(input.assignmentContext ? { assignmentContext: input.assignmentContext } : {}),
        messageId,
        text: input.text,
        replyTo: input.replyTo ?? input.sender.id,
        ...(input.replyPath ? { replyPath: input.replyPath } : {}),
        ...revision,
        queuedAt: createdAt,
        sender: input.sender,
      };
      // With a baseline, the queue first asks the machine whether it already arrived.
      const attempted = { ...waiting, baselineTurnId: view.latestTurn?.turnId ?? null };
      if (input.leaving)
        yield* input
          .leaving(
            messageId,
            answering
              ? undefined
              : userDecision
                ? { ...waiting, decision: userDecision }
                : input.peer
                  ? {
                      ...waiting,
                      ...(input.peerMessageLimits ? { peerMessageLimits: limits } : {}),
                      ...(input.replyTo === null ? { noResult: true as const } : {}),
                    }
                  : attempted,
          )
          .pipe(Effect.mapError(storeFailed));
      if (input.peer) {
        if (view.settledAt != null) return yield* refused(settledPeer(latest));
        if (input.revisionOf) yield* verifyRevisionTarget(latest);
        const receipt = { messageId, senderThreadId: input.sender.id, text: input.text };
        let decision: PeerBudgetDecision | undefined;
        const saved = yield* store
          .update(record.threadId, (current) => {
            if (input.revisionOf && !currentRevision(current, latest)) return current;
            if (current.state !== "open" || current.stoppingAt || current.waitId) return current;
            if (ownerAnswer && current.creatorThreadId !== input.sender.id) return current;
            const previous = current.peerReceipts ?? [];
            decision = decidePeerBudget({
              limits,
              window: previous
                .filter((entry) => entry.refusal === undefined)
                .map((entry) => ({ ...entry, role: "user" })),
              senderThreadId: receipt.senderThreadId,
              text: receipt.text,
              // A caller's receipt id is the delivery identity: its retry is a duplicate and a new
              // id repeating earlier wording is a new handoff. Generated ids and reply digests
              // carry no caller identity, so those keep matching by text.
              messageId:
                (input.receiptId !== undefined || userDecision) && !answering
                  ? receipt.messageId
                  : undefined,
            });
            if (decision.kind !== "send" || answering !== undefined) return current;
            // The bridge retries a saved entry, so its fate is no longer known here.
            onDispatch();
            return {
              ...current,
              peerReceipts: [...previous, receipt],
              queuedSends: enqueueDecision(current, {
                ...(userDecision ? { decision: userDecision } : {}),
                messageId,
                ...(input.peerMessageLimits ? { peerMessageLimits: limits } : {}),
                text: input.text,
                replyTo: input.replyTo ?? input.sender.id,
                ...(input.replyPath ? { replyPath: input.replyPath } : {}),
                ...revision,
                ...waking,
                sender: input.sender,
                queuedAt: createdAt,
                ...(input.replyTo === null ? { noResult: true as const } : {}),
              }),
            };
          })
          .pipe(Effect.mapError(storeFailed));
        if (ownerAnswer && Option.isSome(saved) && saved.value.creatorThreadId !== input.sender.id)
          return yield* refused(otherManager);
        if (!decision || Option.isNone(saved))
          return yield* new RemoteAgentError({ detail: "The peer cannot receive messages." });
        if (decision.kind === "duplicate") {
          const duplicateId = decision.messageId;
          const queued = saved.value.queuedSends.some((entry) => entry.messageId === duplicateId);
          if (!answering || !queued) return { queued, duplicate: true, messageId: duplicateId };
          // This matching reply was queued before the worker messaged its manager.
          messageId = duplicateId;
        } else if (decision.kind !== "send")
          return yield* new RemoteAgentError({
            detail: `Peer message budget exhausted (${decision.limit} ${decision.kind === "pair-exhausted" ? "per sender" : "total"}). Wait for a user or manager instruction.${limits.total < requested.total || limits.perSender < requested.perSender ? " Update Control Plane on " + latest.machineLabel + " for the configured limits." : ""}`,
          });
        if (!answering) {
          if (!saved.value.queuedSends.some((entry) => entry.messageId === messageId))
            return yield* placementChanged();
          if (busy || saved.value.queuedSends[0]?.messageId !== messageId)
            return { queued: true, messageId };
          // The queue and receipt are durable. Only the bridge retries a deferred head.
          const queued = yield* startQueued(saved.value, view, shell).pipe(
            Effect.as(false),
            Effect.catch((error) =>
              Effect.gen(function* () {
                // The entry stays in the queue, which sends it again under the same id.
                if (error.capacityDeferred || error.noAnswer) return true;
                // The caller hears this refusal now, so nothing may deliver it later.
                if (error.turnRefused || error.final)
                  yield* store
                    .update(record.threadId, (latest) =>
                      samePlacement(latest, record) && !latest.inFlight
                        ? {
                            ...latest,
                            peerReceipts: [
                              ...(latest.peerReceipts ?? []).filter(
                                (item) => item.messageId !== messageId,
                              ),
                              ...(error.turnRefused ? [{ ...receipt, refusal: error.detail }] : []),
                            ],
                            queuedSends: latest.queuedSends.filter(
                              (item) => item.messageId !== messageId,
                            ),
                          }
                        : latest,
                    )
                    .pipe(Effect.mapError(storeFailed));
                // A refusal is only final once its queue entry is gone.
                const latest = Option.getOrNull(
                  yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
                );
                return yield* latest?.queuedSends.some((entry) => entry.messageId === messageId)
                  ? new RemoteAgentError({ detail: error.detail })
                  : error;
              }),
            ),
          );
          return { queued, messageId };
        }
      }
      // Peer reads can outlive the coordinator or its adopted question.
      // Recheck immediately before dispatch, including after a workspace probe.
      const question = input.requiredAnswer?.question;
      const recheckCaller =
        input.coordinatorInstruction || (latest.manager && question)
          ? Effect.gen(function* () {
              const [owner] = yield* sql`
          SELECT 1 FROM projection_projects p
          JOIN projection_threads t ON t.project_id=p.project_id
          JOIN projection_thread_sessions s ON s.thread_id=t.thread_id
          JOIN projection_turns turn ON turn.thread_id=t.thread_id AND turn.turn_id=s.active_turn_id
          WHERE p.project_id=${latest.homeProjectId} AND p.deleted_at IS NULL
            AND json_extract(p.assistant_json,'$.coordinatorThreadId')=t.thread_id
            AND json_extract(p.assistant_json,'$.archivedAt') IS NULL
            AND t.thread_id=${latest.creatorThreadId} AND t.thread_id=${input.sender.id}
            AND t.deleted_at IS NULL AND t.archived_at IS NULL AND t.settled_at IS NULL
            AND t.pending_approval_count=0 AND t.pending_user_input_count=0
            AND s.status='running' AND turn.state='running' AND (${input.coordinatorInstruction ?? null} IS NULL OR s.active_turn_id=${input.coordinatorInstruction ?? null})
            AND (${question ?? null} IS NULL OR turn.pending_message_id=${question ?? null})
        `.pipe(Effect.mapError(placementChanged));
              if (!owner) return yield* placementChanged();
            })
          : caller?.recheck;
      // Completion clears inFlight before the next poll starts the queue.
      // During that gap a new manager request still joins behind the head.
      // Nothing queued may wake a settled agent, so its owner's new message goes
      // first and whatever waits follows it. Only a user's decision precedes it, or
      // an earlier message that wakes the agent from the same settle.
      const wakes = input.peer ? null : view.settledAt;
      if (
        (busy ||
          userDecision ||
          latest.queuedSends.some(
            (send) => wakes === null || send.decision || send.wakes === wakes,
          ) ||
          (input.revisionOf && isContinuation(input.text))) &&
        !answering
      ) {
        if (input.coordinatorInstruction && recheckCaller) yield* recheckCaller;
        if (managed) yield* verifyManagedSend(latest, input.sender.id, managed);
        if (caller) yield* caller.recheck;
        if (input.revisionOf) yield* verifyRevisionTarget(latest);
        const saved = yield* store
          .update(record.threadId, (current) => {
            if (closedSince(current, latest)) return current;
            if (input.revisionOf && !currentRevision(current, latest)) return current;
            if (
              input.coordinatorInstruction &&
              (!samePlacement(current, latest) || !isActivePlacement(current))
            )
              return current;
            if (
              managed &&
              (!sameManagedState(current, latest) || !canManage(current, input.sender.id, managed))
            )
              return current;
            // A failed registry write may have committed the queue entry.
            onDispatch();
            const enqueue = wakes ? enqueueWaking : enqueueDecision;
            return {
              ...reopened(current),
              queuedSends: enqueue(wakes ? supersede(current, latest, wakes) : current, {
                ...(userDecision ? { decision: userDecision } : {}),
                ...managed,
                ...waking,
                ...(input.assignmentContext ? { assignmentContext: input.assignmentContext } : {}),
                messageId,
                text: input.text,
                replyTo: input.replyTo ?? input.sender.id,
                ...(input.replyPath ? { replyPath: input.replyPath } : {}),
                ...revision,
                queuedAt: createdAt,
                sender: input.sender,
                ...(input.peer && input.replyTo === null ? { noResult: true as const } : {}),
              }),
            };
          })
          .pipe(Effect.mapError(storeFailed));
        if (
          Option.isNone(saved) ||
          !saved.value.queuedSends.some((entry) => entry.messageId === messageId)
        )
          return yield* placementChanged();
        return { queued: true, ...(wakes ? replaced(saved.value, attempts.inDoubt) : {}) };
      }
      let handedOver = false;
      const kept = yield* startRequest(latest, {
        onDispatch: () => {
          handedOver = true;
          onDispatch();
        },
        managed,
        recheckCaller,
        origin: input.peer ? "peer" : "follow-up",
        peerMessageLimits: input.peerMessageLimits ? limits : undefined,
        replyPath: input.replyPath,
        assignmentContext: input.assignmentContext,
        revisionOf: input.revisionOf,
        ...(answering ? { answering } : {}),
        ...(answerTurnId ? { answerTurnId } : {}),
        messageId,
        text: input.text,
        replyTo: input.replyTo ?? input.sender.id,
        sender: input.sender,
        ...(input.peer && input.replyTo === null ? { noResult: true as const } : {}),
        baselineTurnId: view.latestTurn?.turnId ?? null,
        createdAt,
      }).pipe(
        Effect.as(undefined),
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (!handedOver || error.noAnswer !== "unknown") return yield* error;
            if (answering) {
              attempt.answered = messageId;
              attempt.doubt = error;
              return yield* error;
            }
            // It may have arrived. The queue finds that out under the same id,
            // and tells the sender if it can never be delivered.
            const saved = yield* store
              .update(record.threadId, (current) =>
                !sameManagedState(current, latest) ||
                closedSince(current, latest) ||
                current.inFlight ||
                current.stoppingAt
                  ? current
                  : {
                      ...reopened(current),
                      queuedSends: [
                        attempted,
                        ...(wakes ? supersede(current, latest, wakes) : current).queuedSends,
                      ],
                    },
              )
              .pipe(Effect.mapError(storeFailed));
            const entry = Option.getOrUndefined(saved)?.queuedSends[0];
            return entry?.messageId === messageId ? saved : yield* error;
          }),
        ),
      );
      if (kept)
        return {
          queued: true,
          ...(wakes && Option.isSome(kept) ? replaced(kept.value, attempts.inDoubt) : {}),
        };
      if (wakes && latest.queuedSends.length) {
        const saved = yield* store
          .update(record.threadId, (current) => supersede(current, latest, wakes))
          .pipe(Effect.mapError(storeFailed));
        return {
          queued: false,
          ...(Option.isSome(saved) ? replaced(saved.value, attempts.inDoubt) : {}),
        };
      }
      return input.peer ? { queued: false, messageId } : { queued: false };
    });

  // When this server first saw a head it could not explain. A restart starts
  // over, and so does any poll that got a clear answer about the head.
  const unresolved = new Map<string, { since: number; seen: boolean }>();
  /** Whether the head stayed unexplained for 5 minutes in which the agent could run it. */
  const unresolvedTooLong = (messageId: string, record: RemoteAgentRecord, view: PeerThreadView) =>
    DateTime.now.pipe(
      Effect.map((time) => {
        const now = DateTime.toEpochMillis(time);
        // A settle does not hold back the message that wakes the agent.
        const woken =
          "settledAt" in view && record.queuedSends.some((send) => send.wakes === view.settledAt);
        const since = Math.max(
          unresolved.get(messageId)?.since ?? now,
          Math.min(now, ableSince(record, woken ? { ...view, settledAt: null } : view) ?? now),
        );
        unresolved.set(messageId, { since, seen: true });
        return now - since >= UNRESOLVED_HEAD_MS;
      }),
    );
  const isStuck = (messageId: string, now: number) => {
    const entry = unresolved.get(messageId);
    return entry !== undefined && now - entry.since >= UNRESOLVED_HEAD_MS;
  };
  /** A result or something the user wrote waits for as long as it takes. */
  const neverGivenUp = (record: RemoteAgentRecord, send: QueuedSend) =>
    send.decision !== undefined || isQueuedResult(record, send);

  /** Lets the messages behind a stuck head go first, unless they are all stuck too. */
  const letOthersPass = Effect.fnUntraced(function* (record: RemoteAgentRecord, head: QueuedSend) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    if (
      !record.queuedSends.some(
        (send) =>
          send.messageId !== head.messageId &&
          !send.superseded &&
          !send.handover &&
          !isStuck(send.messageId, now),
      )
    )
      return;
    yield* store
      .update(record.threadId, (latest) =>
        samePlacement(latest, record) &&
        !latest.inFlight &&
        latest.queuedSends[0]?.messageId === head.messageId
          ? {
              ...latest,
              queuedSends: [
                ...latest.queuedSends.slice(1).filter((send) => !send.superseded),
                latest.queuedSends[0],
                ...latest.queuedSends.filter((send) => send.superseded),
              ],
            }
          : latest,
      )
      .pipe(Effect.mapError(storeFailed));
  });

  /** The manager behind a queued request, or why that request can never start. */
  const queuedManager = Effect.fnUntraced(function* (child: RemoteAgentRecord, send: QueuedSend) {
    const manager = Option.getOrNull(
      yield* store.get(child.creatorThreadId).pipe(Effect.mapError(storeFailed)),
    );
    if (
      !manager?.manager ||
      manager.homeProjectId !== child.homeProjectId ||
      !sameIdentity(child.creatorPlacement, placementIdentity(manager)) ||
      !matchesManagerBinding(send, managerBinding(manager)) ||
      send.sender?.id !== child.creatorThreadId ||
      send.replyTo !== child.creatorThreadId
    )
      return yield* cannotStart("The agent has another manager now.");
    if (manager.state === "settled" || manager.state === "lost")
      return yield* cannotStart("The manager that sent this was settled or closed.");
    if (
      send.managedPeerCreatedAt !== (child.peerCreatedAt ?? child.createdAt) ||
      send.managedMachineId !== child.machineId ||
      send.managedPeerProjectId !== child.peerProjectId
    )
      return yield* cannotStart("The agent moved to another machine after this was queued.");
    if (!isActivePlacement(manager)) return yield* placementChanged();
    return manager;
  });

  /**
   * Runs the head once. A final refusal marks it, and whatever behind it can no
   * longer be delivered, in one registry write, and still fails so the caller can
   * log it. The bridge then tells the senders. A result or a user's message that
   * nobody can confirm stays queued behind the others instead.
   */
  const runQueued: RemoteAgentsShape["startQueued"] = (record, view, shell, unchecked) => {
    const id = record.queuedSends[0]?.messageId ?? "";
    const entry = unresolved.get(id);
    if (entry) entry.seen = false;
    return startQueued(record, view, shell, unchecked).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          const head = record.queuedSends[0];
          if (!head) return yield* error;
          // The poll just read this machine, so no answer here counts as well.
          const tooLong =
            (error.unexplained || error.uncertain || error.noAnswer) &&
            (yield* unresolvedTooLong(head.messageId, record, view));
          if (tooLong && neverGivenUp(record, head)) {
            yield* letOthersPass(record, head);
            return yield* new RemoteAgentError({ detail: error.detail, stuck: true });
          }
          const final = error.final || tooLong;
          if (!final) return yield* error;
          // Without an answer the message may not even have left. Its own mark tells.
          const latest = error.noAnswer
            ? Option.getOrUndefined(
                yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
              )?.queuedSends[0]
            : undefined;
          const unsent =
            latest?.messageId === head.messageId &&
            !attempts.inDoubt(latest) &&
            // An earlier run of this server may have tried it without leaving a mark.
            Date.parse(head.queuedAt) >= server.startedAt;
          yield* failHead(
            record,
            view,
            error.final
              ? { reason: error.detail, ...(error.uncertain ? { uncertain: true } : {}) }
              : unsent
                ? { reason: `${error.detail} It was not sent.` }
                : {
                    reason: `${error.detail} It may or may not have arrived.`,
                    uncertain: true,
                  },
            error.turnRefused ? error.detail : undefined,
          );
          return yield* error;
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (!unresolved.get(id)?.seen) unresolved.delete(id);
        }),
      ),
    );
  };

  const failHead = Effect.fnUntraced(function* (
    record: RemoteAgentRecord,
    view: PeerThreadView,
    failure: SendFailure,
    refusal?: string,
  ) {
    const current = Option.getOrNull(
      yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
    );
    // The attempt that just failed may have marked it as sent since `record` was read.
    const head = current?.queuedSends[0];
    if (!current || !head || head.messageId !== record.queuedSends[0]?.messageId) return;
    const manager = Option.getOrNull(
      yield* store.get(head.replyTo).pipe(Effect.mapError(storeFailed)),
    );
    const reasons = yield* failuresBehind(sql, current, view, manager, server);
    reasons.set(head.messageId, failure);
    // Only a recorded refusal proves that an earlier attempt did not arrive.
    for (const send of current.queuedSends) {
      const reason = reasons.get(send.messageId);
      if (reason && attempts.inDoubt(send) && (send !== head || refusal === undefined))
        reasons.set(send.messageId, { ...reason, uncertain: true });
    }
    yield* store
      .update(current.threadId, (latest) =>
        samePlacement(latest, current) &&
        !latest.inFlight &&
        latest.queuedSends[0]?.messageId === head.messageId
          ? markFailed(latest, head.messageId, reasons, refusal)
          : latest,
      )
      .pipe(Effect.mapError(storeFailed));
    unresolved.delete(head.messageId);
    attempts.delete(head.messageId);
  });

  const startQueued: RemoteAgentsShape["startQueued"] = (record, view, shell = {}, unchecked) =>
    Effect.gen(function* () {
      const expected = record.queuedSends[0];
      if (!expected || record.waitId || record.inFlight || isThreadBusy(view)) return;
      if (expected.superseded || expected.handover) return;
      const current = Option.getOrNull(
        yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed)),
      );
      const next = current?.queuedSends[0];
      if (!current || !next || current.inFlight || next.messageId !== expected.messageId) return;
      // A Stop may have ended it since the caller looked.
      if (next.handover || next.superseded) return;
      if (unchecked) return yield* unavailable(current.machineLabel, unchecked);
      if (!samePlacement(current, record) || next.managedOneOff !== expected.managedOneOff)
        return yield* placementChanged();
      const answer = next.text.startsWith(answerPrefix);
      if (
        next.revisionOf &&
        next.baselineTurnId === undefined &&
        (answer || isContinuation(next.text)) &&
        view.latestTurn &&
        view.latestTurn.turnId !== next.revisionOf
      ) {
        // Another turn ran while this waited, so its exact revision can never
        // match again. An answer still applies. A bare continuation does not.
        const { revisionOf: _turn, revisionPlacement: _placement, ...ordinary } = next;
        yield* store
          .update(current.threadId, (latest) =>
            samePlacement(latest, current) && latest.queuedSends[0]?.messageId === next.messageId
              ? {
                  ...latest,
                  queuedSends: [
                    answer ? ordinary : { ...next, superseded: true as const },
                    ...latest.queuedSends.slice(1),
                  ],
                }
              : latest,
          )
          .pipe(Effect.mapError(storeFailed));
        return;
      }
      if (
        next.revisionOf &&
        (("settledAt" in view && view.settledAt != null) ||
          ("createdAt" in view && view.createdAt !== (current.peerCreatedAt ?? current.createdAt)))
      )
        return yield* cannotStart("The agent was settled or replaced after this was queued.");
      if (
        next.revisionOf !== expected.revisionOf ||
        !sameIdentity(next.revisionPlacement, expected.revisionPlacement)
      )
        return yield* placementChanged();
      if (
        !sameIdentity(
          next.revisionPlacement,
          next.revisionOf ? placementIdentity(current) : undefined,
        )
      )
        return yield* cannotStart("The agent moved to another machine after this was queued.");
      const manager = next.managedOneOff ? yield* queuedManager(current, next) : undefined;
      const managed = manager ? managedBinding(current, manager) : undefined;
      if (
        managed
          ? !matchesManagerBinding(next, managed) ||
            !matchesManagerBinding(expected, managed) ||
            !next.sender ||
            next.noResult ||
            next.sender.id !== next.replyTo ||
            next.sender.id !== expected.sender?.id ||
            !canManage(current, next.sender.id, managed) ||
            next.managedPeerCreatedAt !== managed.managedPeerCreatedAt ||
            next.managedMachineId !== managed.managedMachineId ||
            next.managedPeerProjectId !== managed.managedPeerProjectId
          : next.managedManagerCreatedAt !== undefined ||
            next.managedManagerPeerCreatedAt !== undefined ||
            next.managedManagerMachineId !== undefined ||
            next.managedManagerPeerProjectId !== undefined ||
            next.managedPeerCreatedAt !== undefined ||
            next.managedMachineId !== undefined ||
            next.managedPeerProjectId !== undefined
      )
        return yield* placementChanged();
      const claim = instructionClaim(current, next);
      const instruction = claim !== null;
      const attempted = next.baselineTurnId !== undefined && !next.decisionPrepared;
      const lookedUp = instruction || (attempted && followsTurn(next));
      if (
        (instruction || next.decision) &&
        !attempted &&
        (current.creatorThreadId !== next.replyTo || next.sender?.id !== next.replyTo)
      )
        return yield* cannotStart("The agent has another manager now.");
      // Whether the owner wrote again after this settle.
      const woken = (down: string | null | undefined) =>
        down != null && current.queuedSends.some((send) => send.wakes === down);
      const settledAt =
        "settledAt" in view && typeof view.settledAt === "string" ? view.settledAt : null;
      const recheck = Effect.gen(function* () {
        if (!isActivePlacement(current))
          return yield* new RemoteAgentError({
            detail: "The agent is on hold. Nothing was sent.",
          });
        const fresh = yield* machines
          .shell(current.machineId, { fresh: true })
          .pipe(Effect.mapError((error) => unavailable(current.machineLabel, error)));
        const live = livePlacement(fresh, current);
        // A missing thread or an archived Project is judged by the bridge, which
        // needs proof before it gives an agent up.
        if (!live)
          return yield* new RemoteAgentError({
            detail: "The linked agent was closed. Nothing was sent.",
          });
        if (live.settledAt !== null && !woken(live.settledAt))
          return yield* cannotStart("The agent was settled after this was queued.");
        const halt = sessionHalt(live);
        if (halt)
          return yield* new RemoteAgentError({
            detail: haltDetail(halt, current.title, current.machineLabel) + " Nothing was sent.",
          });
        if (isThreadBusy(live))
          return yield* new RemoteAgentError({
            detail: "The linked agent is busy or awaits approval or user input. Nothing was sent.",
          });
        const refusal = yield* instructionRefusal(
          sql,
          claim!,
          next.replyTo,
          current.threadId,
          true,
          current.homeProjectId,
        ).pipe(Effect.mapError(storeFailed));
        if (refusal)
          return yield* refusal.final
            ? cannotStart(refusal.detail)
            : new RemoteAgentError({ detail: refusal.detail + " Nothing was sent." });
      });
      // An attempt that may have arrived is reconciled below. That sends nothing.
      if (instruction && !attempted) yield* recheck;
      const own = managerClaim(current, next);
      if (own !== null && !attempted) {
        const undone = yield* managerTurnUndone(sql, own, next.replyTo).pipe(
          Effect.mapError(storeFailed),
        );
        if (undone) return yield* cannotStart(undone.detail);
      }
      // A queued request waits behind a Stop or a settle. Only a message sent
      // after a settle wakes the agent.
      if (!isQueuedResult(current, next)) {
        if (sessionHalt(view)) return;
        if (settledAt !== null && !woken(settledAt)) return;
      }
      if (next.decision || lookedUp) {
        if (
          (!lookedUp && !isActiveManager(current, next.sender?.id ?? "")) ||
          current.creatorThreadId !== next.replyTo ||
          (settledAt === null && view.session?.status === "stopped" && !isAsleep(view)) ||
          (settledAt !== null && !woken(settledAt))
        )
          return;
        if (attempted) {
          const detail = Option.getOrUndefined(
            yield* readView(
              current,
              16,
              next.decisionClaimed || lookedUp ? next.messageId : undefined,
            ),
          );
          if (
            (next.decisionClaimed || lookedUp) &&
            detail?.page?.uncommittedDecision === next.messageId &&
            detail.thread.id === current.threadId &&
            detail.thread.projectId === current.peerProjectId &&
            detail.thread.createdAt === (current.peerCreatedAt ?? current.createdAt) &&
            !detail.thread.deletedAt &&
            !detail.thread.archivedAt &&
            !detail.thread.settledAt &&
            (detail.thread.session?.status !== "stopped" || isAsleep(view)) &&
            !detail.thread.messages.some((m) => m.id === next.messageId) &&
            !detail.page.agentTurns?.some((t) => t.requestId === next.messageId)
          ) {
            // Restore preparation only for a post-upgrade claim. The next poll
            // revalidates scope and dispatches with the original command id.
            // Its machine still never took it, so the time it has left goes on.
            const waiting = unresolved.get(next.messageId);
            if (waiting) waiting.seen = true;
            attempts.add(next.messageId);
            yield* store
              .update(current.threadId, (latest) => {
                const head = latest.queuedSends[0];
                if (lookedUp) {
                  // The machine has no trace of it. The next poll checks authority
                  // again and sends it under the same command id.
                  if (!sameManagedState(latest, current) || head?.messageId !== next.messageId)
                    return latest;
                  const { baselineTurnId: _attempt, ...waiting } = head;
                  return { ...latest, queuedSends: [waiting, ...latest.queuedSends.slice(1)] };
                }
                if (
                  !sameManagedState(latest, current) ||
                  !head?.decisionClaimed ||
                  head.messageId !== next.messageId ||
                  !isActiveManager(latest, next.replyTo)
                )
                  return latest;
                const { decisionClaimed: _claimed, ...prepared } = head;
                return {
                  ...latest,
                  queuedSends: [
                    { ...prepared, decisionPrepared: true },
                    ...latest.queuedSends.slice(1),
                  ],
                };
              })
              .pipe(Effect.mapError(storeFailed));
            return;
          }
          if (
            !detail ||
            detail.thread.id !== current.threadId ||
            detail.thread.projectId !== current.peerProjectId ||
            detail.thread.createdAt !== (current.peerCreatedAt ?? current.createdAt) ||
            detail.thread.deletedAt ||
            detail.thread.archivedAt ||
            detail.thread.settledAt ||
            detail.page?.agentTurns?.filter((t) => t.requestId === next.messageId).length !== 1 ||
            !detail.page.agentTurns.some(
              (t) => t.requestId === next.messageId && t.turnId !== next.baselineTurnId,
            ) ||
            !detail.thread.messages.some(
              (m) =>
                m.id === next.messageId &&
                m.role === "user" &&
                m.source?.kind === "agent" &&
                m.source.threadId === next.replyTo &&
                (m.source.replyTo === undefined || m.source.replyTo === next.replyTo) &&
                m.text === next.text,
            )
          ) {
            // Keep the attempt as a barrier for dependent work. Only an
            // unrelated immediate peer may advance, through normal admission.
            if (yield* unresolvedTooLong(next.messageId, current, view))
              return yield* new RemoteAgentError({
                detail:
                  "It may or may not have arrived, and the agent's machine cannot confirm it.",
                final: true,
                uncertain: true,
              });
            if (lookedUp) return;
            const peer = current.queuedSends[1];
            if (peer && independentPeer(current, next, peer)) {
              yield* store
                .update(current.threadId, (latest) =>
                  sameManagedState(latest, current) &&
                  isActiveManager(latest, next.replyTo) &&
                  latest.queuedSends[1]?.messageId === peer.messageId &&
                  independentPeer(latest, next, latest.queuedSends[1])
                    ? {
                        ...latest,
                        queuedSends: [
                          latest.queuedSends[1],
                          latest.queuedSends[0]!,
                          ...latest.queuedSends.slice(2),
                        ],
                      }
                    : latest,
                )
                .pipe(Effect.mapError(storeFailed));
            }
            return;
          }
        }
        const repeated = next.decision && current.deliveredDecision === next.decision.answer;
        const outdated =
          next.decision &&
          !repeated &&
          !(yield* currentDecision(sql, current, next, next.decision).pipe(
            Effect.mapError(storeFailed),
          ));
        if (outdated && !attempted)
          return yield* cannotStart(decisionEnded(current, next.decision!));
        if (repeated || outdated) {
          yield* store
            .update(current.threadId, (latest) =>
              sameManagedState(latest, current) && isActiveManager(latest, next.replyTo)
                ? reconcileDecision(latest, next, attempted)
                : latest,
            )
            .pipe(Effect.mapError(storeFailed));
          return;
        }
      }
      // After an attempt without an answer, its machine may already have the message. Then
      // it is taken from there, even if that machine never answers a repeated send.
      const arrived =
        attempted &&
        !lookedUp &&
        !next.decision &&
        !isPeerAnswer(next.messageId) &&
        unresolved.has(next.messageId) &&
        (yield* findAttempt(machines, current, next).pipe(Effect.orElseSucceed(() => null))) ===
          "arrived";
      const createdAt = yield* nowIso;
      yield* startRequest(current, {
        origin: "queue",
        recheckCaller: instruction && !attempted ? recheck : undefined,
        ...(arrived ||
        ((next.decision || lookedUp) && next.baselineTurnId !== undefined && !next.decisionPrepared)
          ? { adoptedQueueId: next.messageId }
          : {}),
        managed,
        peerMessageLimits: next.peerMessageLimits
          ? linkedPeerLimits(next.peerMessageLimits, shell)
          : undefined,
        replyPath: next.replyPath,
        assignmentContext: next.assignmentContext,
        revisionOf: next.revisionOf,
        messageId: next.messageId,
        text: next.text,
        replyTo: next.replyTo,
        ...(next.noResult ? { noResult: true as const } : {}),
        sender: next.sender ?? { id: next.replyTo, title: "Project thread" },
        baselineTurnId: view.latestTurn?.turnId ?? null,
        snapshotSequence: shell.snapshotSequence,
        latestMessageRan: latestMessageRan(view),
        createdAt,
      });
    });

  const settleCut = Effect.fnUntraced(function* (
    threadId: ThreadId,
    messageId: string,
    unqueued: boolean,
  ): Effect.fn.Return<CutSend, RemoteAgentError> {
    const record = Option.getOrUndefined(
      yield* store.get(threadId).pipe(Effect.mapError(storeFailed)),
    );
    if (!record) return "unknown";
    if (record.inFlight?.messageId === messageId) return "arrived";
    const entry = record.queuedSends.find((send) => send.messageId === messageId);
    if (!entry && !unqueued) return "gone";
    const detail = Option.getOrUndefined(
      yield* readView(record, 16, messageId).pipe(Effect.orElseSucceed(() => Option.none())),
    );
    if (
      !detail ||
      detail.thread.projectId !== record.peerProjectId ||
      detail.thread.createdAt !== (record.peerCreatedAt ?? record.createdAt)
    )
      return "unknown";
    if (
      detail.thread.messages.some((message) => message.id === messageId) ||
      detail.page?.agentTurns?.some((turn) => turn.requestId === messageId)
    )
      return "arrived";
    if (detail.page?.uncommittedDecision !== messageId) {
      // It may be older than the turns above, or its machine cannot prove absence.
      const found = entry
        ? yield* findAttempt(machines, record, entry).pipe(Effect.orElseSucceed(() => null))
        : null;
      return found === "arrived" ? "arrived" : "unknown";
    }
    if (!entry) return "absent";
    // The queue keeps the id, so even a request that is still on its way arrives once.
    const { settledAt } = detail.thread;
    const claim = instructionClaim(record, entry);
    const own = managerClaim(record, entry);
    const refusal = yield* (
      claim !== null
        ? instructionRefusal(sql, claim, entry.replyTo, threadId, true, record.homeProjectId)
        : own !== null
          ? managerTurnUndone(sql, own, entry.replyTo)
          : Effect.succeed(null)
    ).pipe(Effect.mapError(storeFailed));
    if (
      !entry.failure &&
      !entry.superseded &&
      !entry.handover &&
      !refusal?.final &&
      (settledAt === null || record.queuedSends.some((send) => send.wakes === settledAt))
    )
      return "waits";
    const saved = yield* store
      .update(threadId, (latest) => ({
        ...latest,
        queuedSends: latest.queuedSends.filter((send) => send.messageId !== messageId),
        ...(latest.peerReceipts
          ? { peerReceipts: latest.peerReceipts.filter((item) => item.messageId !== messageId) }
          : {}),
      }))
      .pipe(Effect.mapError(storeFailed));
    return Option.isSome(saved) ? "absent" : "unknown";
  });

  return {
    plan,
    launching,
    recoverStart,
    homeLabel: machines.homeLabel,
    reserve: (input) => write(input.home.project.id, reserve(input)),
    start: (input, record, recheckLocalCaller, beforeFirstTurn) =>
      write(
        record.homeProjectId,
        Effect.gen(function* () {
          const caller = yield* captureCaller(record);
          return yield* lockedSend(
            record.threadId,
            Effect.gen(function* () {
              const current = yield* store.get(record.threadId).pipe(Effect.mapError(storeFailed));
              if (
                Option.isNone(current) ||
                !samePlacement(current.value, record) ||
                (record.inFlight && current.value.inFlight?.messageId !== record.inFlight.messageId)
              )
                return yield* placementChanged();
              const latest = current.value;
              if (!caller) {
                if (latest.creatorPlacement) return yield* placementChanged();
                const creator = yield* store
                  .get(latest.creatorThreadId)
                  .pipe(Effect.mapError(storeFailed));
                if (Option.isSome(creator) && creator.value.manager)
                  return yield* placementChanged();
              }
              return yield* start(
                input,
                latest,
                caller?.recheck ?? recheckLocalCaller,
                beforeFirstTurn,
              );
            }),
          );
        }),
      ),
    get: (threadId) => store.get(threadId).pipe(Effect.orDie),
    find: ({ projectId, ref }) =>
      list.pipe(
        Effect.map((records) => {
          const trimmed = ref.trim();
          const byId = records.find((record) => record.threadId === trimmed);
          if (byId !== undefined) return [byId];
          return records.filter(
            (record) =>
              record.homeProjectId === projectId &&
              record.title.localeCompare(trimmed, undefined, { sensitivity: "accent" }) === 0,
          );
        }),
      ),
    list: (projectId) =>
      Effect.gen(function* () {
        const records = (yield* list).filter((record) => record.homeProjectId === projectId);
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        return yield* Effect.forEach(records, (record) => {
          const inGrace =
            record.unreachableSince != null &&
            now - Date.parse(record.unreachableSince) < REMOTE_AGENT_OUTAGE_GRACE_MS;
          return machines.isReachable(record.machineId).pipe(
            Effect.map((reachable) => ({
              record,
              phase:
                reachable || record.state !== "open" || inGrace
                  ? record.lastPhase
                  : ("stale" as const),
            })),
          );
        });
      }),
    read,
    verifyRevision: (record, binding, resume) =>
      Effect.gen(function* () {
        if (
          record.state !== "open" ||
          record.handoff ||
          record.stoppingAt ||
          record.waitId ||
          (resume &&
            (!isActivePlacement(record) ||
              record.inFlight ||
              record.queuedSends.length ||
              record.creatorThreadId !== binding.recipient)) ||
          !binding.peerCreatedAt ||
          binding.peerCreatedAt !== (record.peerCreatedAt ?? record.createdAt) ||
          binding.machineId !== record.machineId ||
          binding.projectId !== record.peerProjectId
        )
          return false;
        const detail = Option.getOrUndefined(yield* readView(record, 16));
        if (
          !detail ||
          detail.thread.id !== record.threadId ||
          detail.thread.projectId !== binding.projectId ||
          detail.thread.settledAt !== null ||
          detail.thread.createdAt !== (record.peerCreatedAt ?? record.createdAt) ||
          detail.thread.archivedAt !== null ||
          detail.thread.deletedAt !== null ||
          (resume &&
            (record.manager
              ? detail.thread.pinnedAt !== detail.thread.createdAt
              : detail.thread.pinnedAt != null))
        )
          return false;
        // Thread detail does not say why a session stopped. Only the shell does.
        if (resume && detail.thread.session && detail.thread.session.status !== "ready") {
          const shell = yield* machines
            .shell(record.machineId, { fresh: true })
            .pipe(Effect.mapError((error) => unavailable(record.machineLabel, error)));
          const live = livePlacement(shell, record);
          if (!live || !isAsleep(live)) return false;
        }
        const request = detail.thread.messages.find(
          (m) => m.id === binding.requestId && m.role === "user",
        );
        const child = resume && managerReport(record, binding.requestId);
        return (
          request?.source?.kind === "agent" &&
          (child
            ? request.source.threadId === child &&
              request.source.replyPath?.at(-1) === child &&
              request.source.replyPath.at(-2) === record.threadId
            : request.source.threadId === binding.recipient) &&
          detail.page?.agentTurns?.some(
            (t) =>
              t.requestId === binding.requestId &&
              t.turnId === binding.turnId &&
              t.state === "completed" &&
              (resume
                ? detail.thread.latestTurn?.turnId === t.turnId &&
                  detail.thread.latestTurn.state === "completed" &&
                  detail.thread.messages.findLast((m) => m.role === "user")?.id ===
                    binding.requestId
                : t.verifiedEdit === true),
          ) === true
        );
      }).pipe(
        Effect.mapError(
          (error) =>
            new RemoteAgentError({
              detail: couldNotCheck(record.title, error.detail),
              turnRefused: true,
            }),
        ),
      ),
    stop: (record, options) => {
      const attempt = (listed: boolean) =>
        lifecycleTarget(record, options, false, listed).pipe(
          Effect.flatMap(({ current, lifecycle, reconcileArchive }) => {
            if (reconcileArchive)
              return Effect.gen(function* () {
                yield* sendLifecycle(
                  options,
                  {
                    type: "thread.archive",
                    archiveReceiptOnly: true,
                    commandId: CommandId.make(
                      `cp-remote-archive:${current.threadId}:${current.stoppingAt}`,
                    ),
                    threadId: ThreadId.make(current.threadId),
                  },
                  current,
                );
                const endedAt = yield* nowIso;
                yield* store
                  .update(current.threadId, (latest) => ({
                    ...handOver(latest, "stopped"),
                    stoppingAt: null,
                    state: "settled",
                    archiveConfirmed: true,
                    endedAt,
                    inFlight: null,
                  }))
                  .pipe(Effect.mapError(storeFailed));
                return { stopped: true, archived: true };
              });
            return stop(lifecycle, options, listed).pipe(
              Effect.catch((error) =>
                !listed
                  ? Effect.fail(error)
                  : retireRefused(current, error).pipe(
                      Effect.as({ stopped: true, archived: false }),
                    ),
              ),
            );
          }),
        );
      // The machine checks placement, pin and role again before it stops anything, so a
      // manager's Stop does not wait for the thread list. A refusal is looked into with it.
      return write(
        record.homeProjectId,
        withRemoteAgentLock(
          record.threadId,
          options.oneOffOnly && !options.archive
            ? attempt(false).pipe(
                Effect.catch((error) => (error.turnRefused ? attempt(true) : Effect.fail(error))),
              )
            : attempt(true),
        ),
      );
    },
    settle: (record, options) =>
      write(
        record.homeProjectId,
        withRemoteAgentLock(
          record.threadId,
          clearSettledStop(record).pipe(
            Effect.andThen(lifecycleTarget(record, options, true)),
            Effect.flatMap(({ current, lifecycle, peerSettled }) =>
              settle(lifecycle, options, peerSettled).pipe(
                Effect.catch((error) =>
                  retireRefused(current, error).pipe(Effect.as({ archived: false })),
                ),
              ),
            ),
          ),
        ),
      ),
    dismiss: (record, options) =>
      write(record.homeProjectId, withRemoteAgentLock(record.threadId, dismiss(record, options))),
    reassign: (record, managerId, options) =>
      write(
        record.homeProjectId,
        withRemoteAgentLock(record.threadId, reassign(record, managerId, options)),
      ),
    send: (record, input) =>
      Effect.gen(function* () {
        const attempt: SendAttempt = { id: NodeCrypto.randomUUID() };
        let caller: Effect.Success<ReturnType<typeof captureCaller>>;
        let captured = false;
        let dispatched = false;
        const markDispatched = () => {
          dispatched = true;
        };
        // One attempt, with every check of the sender, the agent and its queue.
        // The locks are free between attempts, so a Stop is never held up.
        const once = Effect.suspend(() => {
          dispatched = false;
          return write(
            record.homeProjectId,
            Effect.gen(function* () {
              if (!captured) caller = yield* captureCaller(record);
              captured = true;
              if ((input.managedOneOff === true) !== (caller !== undefined))
                return yield* placementChanged();
              return yield* lockedSend(
                record.threadId,
                sendMessage(record, input, markDispatched, caller, attempt),
              );
            }),
          );
        });
        // The last attempt still has to fit before the sending tool must answer.
        const lastStart = Math.min(
          yield* sendDeadline(STALL_BUDGET_MS),
          (yield* sendDeadline(Number.POSITIVE_INFINITY)) - ATTEMPT_MS,
        );
        const sender = readSenderTurn(sql, input.sender.id).pipe(Effect.mapError(storeFailed));
        // A machine already known to be away is not waited for.
        const wait = yield* machines.isReachable(record.machineId);
        const turn = yield* sender;
        const repeat = (tries: number): ReturnType<typeof sendMessage> =>
          once.pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                const delay = stallDelayMs(tries);
                if (
                  !wait ||
                  !error.noAnswer ||
                  // Handed over and unanswered: only a reply is known by its own id.
                  (dispatched && error.noAnswer === "unknown" && !attempt.answered) ||
                  (yield* epochMs) + delay >= lastStart
                )
                  return yield* error;
                yield* Effect.sleep(delay);
                // Without proof that the turn goes on, nothing is sent again.
                const latest = yield* Effect.option(sender);
                if (Option.isNone(latest) || !isSameSender(turn, latest.value)) return yield* error;
                return yield* repeat(tries + 1);
              }),
            ),
          );
        return yield* repeat(0).pipe(
          Effect.mapError((error) =>
            attempt.doubt
              ? new RemoteAgentError({ detail: attempt.doubt.detail })
              : // Nothing left this machine, so the caller may send again.
                (dispatched && error.noAnswer !== "not-sent") || error.turnRefused
                ? error
                : new RemoteAgentError({
                    detail: error.detail,
                    ...(error.capacityDeferred ? { capacityDeferred: true } : {}),
                    turnRefused: true,
                  }),
          ),
        );
      }),
    startQueued: (...args) =>
      write(args[0].homeProjectId, lockedSend(args[0].threadId, runQueued(...args))),
    failQueued: (record, view, reason) =>
      write(
        record.homeProjectId,
        withRemoteAgentLock(record.threadId, failHead(record, view, { reason })),
      ),
    settleCut: (threadId, messageId, unqueued) =>
      withRemoteAgentLock(threadId, settleCut(threadId, messageId, unqueued)),
  } satisfies RemoteAgentsShape;
});

export const RemoteAgentsLive = Layer.effect(RemoteAgents, make);
