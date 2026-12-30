import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Queue from "effect/Queue";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { makePlacedAgentContextLoader } from "../provider/placedAgentContext.ts";
import { linkedBacklog } from "./linkedBacklog.ts";
/**
 * Collects the results of agents running on linked machines. One poll per
 * machine reads its shell snapshot; a finished request is appended into the
 * home thread that asked for it, as a `cp-push:` message with the same id the
 * local reactor would use, and the reactor is nudged to start it. Command
 * receipts make each step idempotent across restarts. Fork-owned; see
 * docs/internals/multi-machine-agents.md.
 *
 * @module RemoteAgentBridge
 */
import {
  CommandId,
  EventId,
  MessageId,
  REMOTE_AGENT_OUTAGE_GRACE_MS,
  ProjectId,
  ThreadId,
  type TurnId,
  canManageAgent,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThread,
  type OrchestrationThreadDetailSnapshot,
  type OrchestrationThreadShell,
  type RemoteAgentQueuedSend,
} from "@cp/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as Stream from "effect/Stream";
import * as Random from "effect/Random";
import type * as Scope from "effect/Scope";

import {
  AgentCompletionReactor,
  linkedManager,
  managerResultBlocked,
  queueManagerResult,
  sameManager,
} from "../orchestration/AgentCompletionReactor.ts";
import {
  blockedHandoff,
  droppedNotice,
  handOverResults,
  supersededId,
} from "../orchestration/resultHandover.ts";
import { haltDetail, sessionHalt } from "../orchestration/sessionStop.ts";
import {
  isOrchestrationCommandRejection,
  OrchestrationCommandIdConflictError,
  OrchestrationCommandPreviouslyRejectedError,
  OrchestrationCommandRejection,
} from "../orchestration/Errors.ts";
import { agentDeliveryStartId, agentPushId, answerPrefix } from "../orchestration/agentProtocol.ts";
import { formatAgentResult, type AgentResultOutcome } from "../orchestration/agentPushes.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import type { OrchestrationDispatchError } from "../orchestration/Errors.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { forkParked } from "../serverActivation.ts";
import { linkedQuestions as readLinkedQuestions } from "./linkedQuestions.ts";
import { AgentMachines } from "./AgentMachines.ts";
import { PEER_REQUEST_TIMEOUT, PeerError } from "./AgentMachineClient.ts";
import {
  failedNotice,
  instructionClaim,
  markFailed,
  attemptsLeft,
  userNotice,
} from "./failedSends.ts";
import { writtenBody } from "../orchestration/undeliveredSends.ts";
import { findAttempt } from "./attemptedResult.ts";
import { withSendDeadline } from "./patientShell.ts";
import { observedWorkspaceRoot, recoverOutageHold } from "./recoverOutageHold.ts";
import { mayBeRepeated } from "../orchestration/cutSends.ts";
import { withRemoteAgentLock } from "./remoteAgentLock.ts";
import { isRemotePeerRequestId, RemoteAgents } from "./RemoteAgents.ts";
import {
  assignedStartRefusal,
  isThreadBusy,
  judgeRequest,
  latestMessageRan,
  UNRECORDED_START_FAILURE_MS,
  UNRECORDED_START_LIMIT_MS,
  remotePhase,
  remoteResultText,
  resumedResult,
  remoteStartFailureDetail,
  startError,
} from "./remoteAgentState.ts";
import {
  RemoteAgentStore,
  type RemoteAgentRecord,
  type RemoteAgentStoreError,
} from "./RemoteAgentStore.ts";

export const BRIDGE_ACTIVE_INTERVAL = Duration.seconds(3);
export const BRIDGE_IDLE_INTERVAL = Duration.seconds(15);
const BACKOFF_MAX_MS = 60_000;
/** One pass waits this long for a machine's poll. A slower one goes on beside it, so other machines are polled on time. */
const PASS_POLL_WAIT = Duration.seconds(5);
/** An answer older than this judges what changed on this machine meanwhile. */
const LATE_ANSWER_MS = Duration.toMillis(PEER_REQUEST_TIMEOUT);
/** No agent is judged by an older answer. Longer than any read takes, so every read serves someone. */
const ANSWER_MAX_AGE_MS = 25_000;
/** A record whose start never landed is dropped after this. */
const PENDING_LIMIT_MS = 2 * 60 * 1000;

/** The engine will never accept this command id for this thread. Anything else may pass later. */
const isFinalRefusal = Schema.is(
  Schema.Union([
    OrchestrationCommandRejection,
    OrchestrationCommandPreviouslyRejectedError,
    OrchestrationCommandIdConflictError,
  ]),
);

export class RemoteAgentBridge extends Context.Service<
  RemoteAgentBridge,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** One pass over every machine with open agents. Exposed for tests. */
    readonly wakeBacklog?: Effect.Effect<void>;
    readonly pollOnce: Effect.Effect<void>;
  }
>()("t3/agentMachines/RemoteAgentBridge") {}

/**
 * How long a finished request whose reply stays unverifiable may hold the
 * queue, counted from the first failed read. The notice goes out at one minute.
 */
export const UNVERIFIED_RELEASE_MS = 5 * 60_000;

const reportedKind = (outcome: AgentResultOutcome) =>
  outcome.kind === "finished" || outcome.kind === "stopped"
    ? outcome.kind
    : outcome.kind === "failed"
      ? ("failed" as const)
      : null;

const WORKING_PHASES = new Set<RemoteAgentRecord["lastPhase"]>([
  "starting",
  "running",
  "waiting_for_approval",
  "waiting_for_input",
  "stale",
]);

const isBusyRecord = (record: RemoteAgentRecord) =>
  record.state === "pending" || record.state === "open";

const peerCreatedAt = (record: RemoteAgentRecord) => record.peerCreatedAt ?? record.createdAt;

const samePlacement = (a: RemoteAgentRecord, b: RemoteAgentRecord) =>
  a.threadId === b.threadId &&
  a.machineId === b.machineId &&
  a.peerProjectId === b.peerProjectId &&
  a.homeProjectId === b.homeProjectId &&
  a.creatorThreadId === b.creatorThreadId &&
  a.createdAt === b.createdAt &&
  peerCreatedAt(a) === peerCreatedAt(b) &&
  a.requiredModel === b.requiredModel &&
  a.manager === b.manager;

/**
 * Whether an answer that began when the agent was `before` may still judge it
 * as `now`. Anything the answer cannot know about counts: a send, start, Stop,
 * settle, dismissal, hold, handoff or move. These change again only after a poll
 * or a deliberate act, so an agent cannot be passed over for good. Later messages
 * behind the same first one, receipts and display fields do not count.
 */
const answerFits = (before: RemoteAgentRecord | undefined, now: RemoteAgentRecord) =>
  before !== undefined &&
  samePlacement(before, now) &&
  before.state === now.state &&
  (before.waitId ?? null) === (now.waitId ?? null) &&
  (before.stoppingAt ?? null) === (now.stoppingAt ?? null) &&
  before.createAttempted === now.createAttempted &&
  before.firstMessageId === now.firstMessageId &&
  before.firstMessageAccepted === now.firstMessageAccepted &&
  before.queuedSends[0]?.messageId === now.queuedSends[0]?.messageId &&
  Equal.equals(before.inFlight, now.inFlight) &&
  Equal.equals(before.handoff ?? null, now.handoff ?? null);

export const makeRemoteAgentBridge = Effect.gen(function* () {
  const machines = yield* AgentMachines;
  const remote = yield* RemoteAgents;
  const store = yield* RemoteAgentStore;
  const attempts = attemptsLeft(store);
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const reactor = yield* AgentCompletionReactor;
  const sql = Option.getOrNull(yield* Effect.serviceOption(SqlClient.SqlClient));
  const environment = Option.getOrNull(yield* Effect.serviceOption(ServerEnvironment));
  const context = yield* makePlacedAgentContextLoader;
  // Coalesce wakes without blocking result collection on linked placement.
  const wakes = yield* Queue.sliding<void>(1);
  const wakeBacklog = Effect.asVoid(Queue.offer(wakes, undefined));
  const drainBacklog = Effect.gen(function* () {
    if (!sql || !environment) return;
    const homeId = (yield* environment.getDescriptor).environmentId;
    yield* linkedBacklog(sql, machines, remote, snapshots, homeId, context);
  }).pipe(Effect.catch(() => Effect.logWarning("Linked backlog waiting for reconciliation")));

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const nowMs = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
  const toMs = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

  // Per machine: when it may be polled again.
  const nextPollAt = new Map<string, number>();
  const backoffMs = new Map<string, number>();
  const scope = yield* Effect.scope;
  // Per machine: the poll under way. It is started, and its agents tidied, only by a pass that found none.
  const polls = new Map<string, { reading: boolean; fiber?: Fiber.Fiber<void> }>();
  // Per machine: the first agent the last answer was too old for.
  const resumeAt = new Map<string, string>();

  const update = (
    record: RemoteAgentRecord,
    change: (current: RemoteAgentRecord) => RemoteAgentRecord,
  ) =>
    store
      .update(record.threadId, (current) =>
        samePlacement(current, record) && !current.handoff ? change(current) : current,
      )
      .pipe(Effect.ignore);

  /** Saves what a check observed. `observed` is applied first, in the same save as the phase. */
  const setPhase = (
    record: RemoteAgentRecord,
    phase: RemoteAgentRecord["lastPhase"],
    at: string | null,
    observed: ((current: RemoteAgentRecord) => RemoteAgentRecord) | null,
  ) => {
    if (phase === record.lastPhase && (at === null || at === record.lastActivityAt))
      return observed ? update(record, observed) : Effect.void;
    return nowIso.pipe(
      Effect.flatMap((now) =>
        update(record, (latest) => {
          const current = observed ? observed(latest) : latest;
          return {
            ...current,
            // Background work ends without a turn time, so note when it was seen to end.
            ...(WORKING_PHASES.has(current.lastPhase) && !WORKING_PHASES.has(phase)
              ? { availableSince: now }
              : {}),
            lastPhase: phase,
            lastActivityAt: at ?? current.lastActivityAt,
          };
        }),
      ),
    );
  };

  /** The recipient the reactor would pick: the asker if live and allowed, else the coordinator. */
  const resolveRecipient = Effect.fn("RemoteAgentBridge.resolveRecipient")(function* (
    record: RemoteAgentRecord,
    replyTo: string,
    peer = false,
    result = false,
  ) {
    const project = Option.getOrUndefined(
      yield* snapshots.getProjectShellById(record.homeProjectId as OrchestrationProjectShell["id"]),
    );
    const assistant = project?.assistant;
    // Archive holds everything; Unarchive delivers.
    if (
      project === undefined ||
      assistant == null ||
      assistant.archivedAt != null ||
      assistant.retiredAt != null
    )
      return null;
    const coordinatorId = assistant.coordinatorThreadId;
    const owner =
      !peer && assistant.scope !== "global" && record.creatorThreadId !== coordinatorId
        ? record.creatorThreadId
        : undefined;
    const requested = replyTo === coordinatorId && owner !== undefined ? owner : replyTo;
    const recipient = Option.getOrNull(
      yield* snapshots.getThreadShellById(ThreadId.make(requested)),
    );
    const manager =
      recipient === null &&
      owner !== undefined &&
      requested === owner &&
      owner !== record.threadId &&
      record.manager !== true
        ? yield* linkedManager(store, { id: project.id, assistant }, owner)
        : null;
    const usable =
      recipient !== null &&
      recipient.archivedAt === null &&
      recipient.projectId === project.id &&
      (recipient.id === coordinatorId ||
        // A peer's message is answered to that peer, which does not manage the agent.
        // A stopped or settled manager cannot act on a result, so the coordinator takes it.
        (recipient.settledAt === null &&
          !(result && sessionHalt(recipient) === "stopped") &&
          (peer ||
            canManageAgent(project, recipient, {
              id: ThreadId.make(record.threadId),
              projectId: project.id,
              pinnedAt: null,
              createdByThreadId: ThreadId.make(record.creatorThreadId),
            }))));
    return {
      project,
      manager,
      target: usable ? recipient.id : coordinatorId,
      blockedManagerId: usable ? undefined : owner,
    };
  });

  const notifyWait = Effect.fn("RemoteAgentBridge.notifyWait")(function* (
    record: RemoteAgentRecord,
    waitId: string,
  ) {
    if (record.preservedMoveWaitId === waitId) return;
    const project = Option.getOrNull(
      yield* snapshots.getProjectShellById(ProjectId.make(record.homeProjectId)),
    );
    if (!project?.assistant || project.assistant.archivedAt != null) return;
    const coordinatorId = project.assistant.coordinatorThreadId;
    // Older records store only the wait ID. A coordinator-created agent already sent
    // this receipt to the right thread. Standing creators previously received it themselves.
    if (
      record.notifiedWaitId === waitId &&
      (record.notifiedCoordinatorId ?? record.creatorThreadId) === coordinatorId
    )
      return;
    const createdAt = yield* nowIso;
    const id =
      record.creatorThreadId === coordinatorId
        ? `cp-agent-wait:${waitId}`
        : `cp-agent-wait-coordinator:${encodeURIComponent(coordinatorId)}:${waitId}`;
    yield* engine.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make(id),
      threadId: coordinatorId,
      activity: {
        id: EventId.make(id),
        tone: "info",
        kind: "agent.machine.waiting",
        summary: `${record.title} is waiting for ${record.machineLabel}`,
        payload: {
          detail:
            "Wake or reconnect the machine. An outage hold clears when the original thread and workspace are verified. Otherwise open Settings > Connections > Agent machines > Waiting agents to inspect its workspace.",
          agentThreadId: record.threadId,
        },
        turnId: null,
        createdAt,
      },
      createdAt,
    });
    yield* update(record, (current) =>
      current.waitId === waitId
        ? { ...current, notifiedWaitId: waitId, notifiedCoordinatorId: coordinatorId }
        : current,
    );
  });

  /**
   * 0.0.135 and earlier synthesized `:unverified` and `:lost` notices under an
   * id without placement. A crash after that append but before the record
   * update leaves the request in flight. Reuse the old id only when a durable
   * receipt proves the notice landed for this placement: the manager registry
   * recorded it against this child placement, or the target thread's accepted
   * append came from this agent strictly after this record was created here.
   * Both times are this server's clock. A moved placement's start is the
   * destination's clock, so an old thread receipt cannot be tied to it, and an
   * equal time is ambiguous. Neither counts: the new id appends instead.
   * A failed lookup is `unknown`, never `absent`: the caller defers and the
   * next poll looks again, so a temporary error cannot send a second notice.
   */
  const legacyNoticeLanded = Effect.fn("RemoteAgentBridge.legacyNoticeLanded")(function* (
    record: RemoteAgentRecord,
    resolved: NonNullable<Effect.Success<ReturnType<typeof resolveRecipient>>>,
    legacyId: string,
  ) {
    if (resolved.manager) {
      const found = yield* store.get(resolved.manager.threadId).pipe(
        Effect.map(Option.getOrNull),
        Effect.map((manager) => ({ manager })),
        Effect.orElseSucceed(() => null),
      );
      if (!found) return "unknown" as const;
      const placement = found.manager?.resultPlacements?.[legacyId];
      return found.manager?.resultReceipts?.includes(legacyId) === true &&
        placement !== undefined &&
        placement.threadId === record.threadId &&
        placement.machineId === record.machineId &&
        placement.peerProjectId === record.peerProjectId &&
        placement.createdAt === record.createdAt &&
        placement.peerCreatedAt === peerCreatedAt(record)
        ? ("landed" as const)
        : ("absent" as const);
    }
    if (!sql) return "absent" as const;
    const rows = yield* sql<{ readonly sequence: number }>`
      SELECT result_sequence AS sequence FROM orchestration_command_receipts
      WHERE command_id = ${legacyId} AND status = 'accepted'
    `.pipe(Effect.orElseSucceed(() => null));
    if (rows === null) return "unknown" as const;
    const sequence = rows[0]?.sequence;
    if (typeof sequence !== "number") return "absent" as const;
    const read = yield* engine.readEvents(sequence - 1, 1).pipe(
      Stream.runHead,
      Effect.map((event) => ({ event: Option.getOrNull(event) })),
      Effect.orElseSucceed(() => null),
    );
    // A failed read is not proof of absence. A missing event proves nothing landed here.
    if (read === null) return "unknown" as const;
    const event = read.event;
    if (
      event?.type !== "thread.message-sent" ||
      event.sequence !== sequence ||
      event.commandId !== legacyId ||
      event.payload.threadId !== resolved.target ||
      event.payload.messageId !== legacyId ||
      event.payload.role !== "user"
    )
      return "absent" as const;
    const source = event.payload.source;
    const moved = record.peerCreatedAt !== undefined && record.peerCreatedAt !== record.createdAt;
    const at = Date.parse(event.occurredAt);
    const start = Date.parse(record.createdAt);
    return source?.kind === "agent" &&
      source.threadId === record.threadId &&
      !source.linkedResult &&
      !moved &&
      Number.isFinite(at) &&
      Number.isFinite(start) &&
      at > start
      ? ("landed" as const)
      : ("absent" as const);
  });

  const deliver = Effect.fn("RemoteAgentBridge.deliver")(function* (
    record: RemoteAgentRecord,
    request: NonNullable<RemoteAgentRecord["inFlight"]>,
    resolved: NonNullable<Effect.Success<ReturnType<typeof resolveRecipient>>>,
    outcome: AgentResultOutcome,
    text: string | null,
    idSuffix = "",
    resultTurnId?: TurnId,
    detail?: OrchestrationThreadDetailSnapshot,
  ) {
    const createdAt = yield* nowIso;
    // A synthesized notice (`:unverified`, `:lost`) has no turn to prove its
    // placement, so its id carries the placement. A restart that replays the
    // same append can then acknowledge it instead of holding the queue forever.
    // The suffix stays last: callers recognize these ids by it.
    const legacyId = `${agentPushId(record.threadId, request.messageId)}${idSuffix}`;
    const legacy = idSuffix ? yield* legacyNoticeLanded(record, resolved, legacyId) : null;
    // Unknown is not absent. Send nothing; the request stays in flight and the
    // next poll looks again.
    if (legacy === "unknown") {
      yield* Effect.logWarning("legacy agent notice lookup failed, deferring", {
        agentThreadId: record.threadId,
        legacyId,
      });
      return false;
    }
    const pushId =
      legacy === "absent"
        ? `${agentPushId(record.threadId, request.messageId)}:${record.machineId}@${peerCreatedAt(record)}${idSuffix}`
        : legacy === "landed"
          ? legacyId
          : agentPushId(record.threadId, request.messageId);
    if (resolved.manager && !managerResultBlocked(resolved.manager, pushId)) {
      const title = `${record.title} (on ${record.machineLabel})`;
      return yield* queueManagerResult(store, engine, resolved.manager, {
        pushId,
        linkedChild: record,
        completed:
          outcome.kind === "finished" &&
          !!resultTurnId &&
          !idSuffix &&
          request.replyTo === resolved.manager.threadId &&
          !request.answeredPeerMessageId &&
          !isRemotePeerRequestId(request.messageId),
        replyPath: [
          ...(request.replyPath ??
            (resolved.manager.threadId === request.replyTo && !idSuffix
              ? [ThreadId.make(request.replyTo)]
              : [])),
          ThreadId.make(record.threadId),
        ],
        sender: { id: record.threadId, title },
        text: formatAgentResult({
          agentTitle: title,
          agentThreadId: record.threadId,
          outcome,
          text,
          questions: [],
          statusNote: undefined,
        }),
        createdAt,
      });
    }
    const destination =
      resolved.target === request.replyTo &&
      !isRemotePeerRequestId(request.messageId) &&
      !request.answeredPeerMessageId
        ? {
            peerCreatedAt: peerCreatedAt(record),
            machineId: record.machineId,
            projectId: ProjectId.make(record.peerProjectId),
            requestId: MessageId.make(request.messageId),
            recipient: resolved.target,
          }
        : undefined;
    const linkedResult =
      destination && resultTurnId ? { ...destination, turnId: resultTurnId } : undefined;
    const result = formatAgentResult({
      agentTitle: `${record.title} (on ${record.machineLabel})`,
      agentThreadId: record.threadId,
      outcome,
      text,
      questions: [],
      blockedManagerId: resolved.blockedManagerId,
      statusNote: undefined,
    });
    const questions =
      linkedResult &&
      detail &&
      outcome.kind === "finished" &&
      !resolved.blockedManagerId &&
      !resolved.manager
        ? readLinkedQuestions(record.threadId, linkedResult, detail)
        : [];
    const linkedQuestions = questions.length
      ? {
          workerCreatedAt: record.createdAt,
          creator: ThreadId.make(record.creatorThreadId),
          resultLength: result.length,
        }
      : undefined;
    // A legacy result has no placement evidence. Only a new append can acknowledge it.
    const before = linkedResult ? undefined : yield* engine.latestSequence;
    const matches = (event: OrchestrationEvent | null, sequence: number) => {
      if (
        event?.type !== "thread.message-sent" ||
        event.sequence !== sequence ||
        event.commandId !== pushId ||
        event.payload.threadId !== resolved.target ||
        event.payload.messageId !== pushId ||
        event.payload.role !== "user"
      )
        return false;
      const source = event.payload.source;
      if (source?.kind !== "agent" || source.threadId !== record.threadId) return false;
      const prior = source.linkedResult;
      if (!linkedResult)
        return !prior && (idSuffix !== "" || (before !== undefined && sequence > before));
      if (!prior) return false;
      return (
        prior.machineId === linkedResult.machineId &&
        prior.projectId === linkedResult.projectId &&
        prior.peerCreatedAt === linkedResult.peerCreatedAt &&
        prior.requestId === linkedResult.requestId &&
        prior.turnId === linkedResult.turnId &&
        prior.recipient === linkedResult.recipient
      );
    };
    const appended = yield* engine
      .dispatch({
        type: "thread.message.user.append",
        commandId: CommandId.make(pushId),
        threadId: resolved.target,
        message: {
          messageId: MessageId.make(pushId),
          text: questions.length
            ? [
                result,
                "Questions for the user:\n" + questions.map((q) => "- " + q).join("\n"),
              ].join("\n\n")
            : result,
          attachments: [],
          // No replyTo: a pushed turn never owes a result of its own.
          source: {
            kind: "agent",
            threadId: ThreadId.make(record.threadId),
            ...(linkedResult ? { linkedResult } : {}),
            ...(linkedQuestions ? { linkedQuestions } : {}),
            replyPath: [
              ...(request.replyPath ??
                (resolved.target === request.replyTo &&
                !isRemotePeerRequestId(request.messageId) &&
                !idSuffix
                  ? [resolved.target]
                  : [])),
              ThreadId.make(record.threadId),
            ],
            threadTitle: `${record.title} (on ${record.machineLabel})`,
          },
        },
        createdAt,
      })
      .pipe(
        // The engine returns the original sequence on replay. A push id alone
        // cannot distinguish two placements with the same thread and request.
        Effect.flatMap(({ sequence }) =>
          engine.readEvents(sequence - 1, 1).pipe(
            Stream.runHead,
            Effect.map(Option.getOrNull),
            Effect.flatMap((event) => {
              // It reached the manager before a restart, and the manager was then
              // stopped or settled. Pass that copy on instead of adding another.
              const earlier =
                event?.type === "thread.message-sent" &&
                event.commandId === pushId &&
                event.payload.threadId === resolved.blockedManagerId &&
                event.payload.source?.kind === "agent"
                  ? event.payload
                  : undefined;
              const binding = earlier?.source?.kind === "agent" && earlier.source.linkedResult;
              if (
                !earlier?.source ||
                !binding ||
                binding.requestId !== request.messageId ||
                binding.machineId !== record.machineId ||
                binding.projectId !== record.peerProjectId ||
                binding.peerCreatedAt !== peerCreatedAt(record)
              )
                return Effect.succeed(matches(event, sequence));
              return Effect.gen(function* () {
                // The manager may have started it before it was closed.
                const taken = sql
                  ? yield* sql`SELECT 1 FROM orchestration_command_receipts
                      WHERE command_id = ${agentDeliveryStartId(earlier.messageId)}
                        AND status = 'accepted'`
                  : [];
                if (taken.length > 0) return true;
                const manager = yield* snapshots.getThreadShellById(earlier.threadId);
                yield* handOverResults(
                  engine,
                  resolved.project.assistant!,
                  [
                    {
                      threadId: earlier.threadId,
                      messageId: earlier.messageId,
                      text: earlier.text,
                      source: earlier.source!,
                      started: false,
                      deferredSequence: null,
                    },
                  ],
                  Option.getOrNull(manager)?.settledAt != null ? "settled" : "stopped",
                );
                return true;
              });
            }),
          ),
        ),
        Effect.catchIf(isOrchestrationCommandRejection, (error) =>
          Effect.logWarning("remote agent result append rejected", {
            agentThreadId: record.threadId,
            targetThreadId: resolved.target,
            detail: error.message,
          }).pipe(Effect.as(false)),
        ),
      );
    if (appended) yield* reactor.enqueueProject(resolved.project.id);
    return appended;
  });

  // Start the grace period at the first missed read, even for a long-running turn.
  const detailWaits = new Map<string, { since: number; notified: boolean; cursor?: string }>();
  /**
   * By agent: since when its request looks as if it failed to start, with nothing recorded.
   * `since` begins again at the first answer after a failed poll, `first` only after an outage.
   */
  const startWaits = new Map<string, { messageId: string; first: number; since: number | null }>();

  const finishRequest = Effect.fn("RemoteAgentBridge.finishRequest")(function* (
    record: RemoteAgentRecord,
    view: OrchestrationThreadShell,
    verdict: Extract<ReturnType<typeof judgeRequest>, { kind: "done" }>,
    refusalDetail?: OrchestrationThreadDetailSnapshot,
  ) {
    const request = record.inFlight;
    if (request === null) return;
    let unverified = false;
    const complete = update(record, (current) =>
      current.stoppingAt || current.inFlight?.messageId !== request.messageId
        ? current
        : {
            ...current,
            inFlight: null,
            ...(verdict.startFailure && !request.suppressed && !request.noResult
              ? { failedStartRequestId: request.messageId }
              : {}),
            ...(!unverified && current.assignment?.requestId === request.messageId
              ? {
                  assignment: {
                    ...current.assignment,
                    outcome:
                      request.suppressed || verdict.outcome.kind === "stopped"
                        ? ("stopped" as const)
                        : verdict.startFailure || verdict.outcome.kind !== "finished"
                          ? ("failed" as const)
                          : ("completed" as const),
                  },
                }
              : {}),
            lastPhase:
              verdict.outcome.kind === "finished"
                ? remotePhase({ thread: view, reachable: true, requestPending: false })
                : "failed",
          },
    );
    if (!request.suppressed && !request.noResult) {
      let outcome = verdict.outcome;
      let idSuffix = "";
      const key = agentPushId(record.threadId, request.messageId);
      const wait = detailWaits.get(key);
      // Resume one bounded older page per poll. Keep only the opaque cursor,
      // never a transcript. A restart simply begins again at the newest page.
      const cursor = verdict.startFailure ? undefined : wait?.cursor;
      const read = (limit: number) =>
        machines
          .thread(record.machineId, record.threadId, limit, cursor)
          .pipe(Effect.orElseSucceed(() => Option.none()));
      const matchesView = (thread: OrchestrationThread) =>
        thread.id === view.id &&
        thread.projectId === view.projectId &&
        thread.createdAt === view.createdAt &&
        thread.deletedAt === null &&
        thread.archivedAt === null;
      let detail = refusalDetail ? Option.some(refusalDetail) : yield* read(cursor ? 16 : 2);
      if (Option.isSome(detail) && !matchesView(detail.value.thread)) return;
      // A busy peer may have moved beyond the two-turn window. Widen once
      // only when the peer actually advertises older history.
      if (
        !cursor &&
        !verdict.startFailure &&
        Option.isSome(detail) &&
        detail.value.page?.hasMore &&
        !detail.value.thread.messages.some((m) => m.id === request.messageId)
      ) {
        detail = yield* read(16);
        if (Option.isSome(detail) && !matchesView(detail.value.thread)) return;
      }
      const thread = Option.getOrNull(detail)?.thread;
      const recipient = yield* resolveRecipient(
        record,
        request.replyTo,
        isRemotePeerRequestId(request.messageId),
        true,
      );
      if (!recipient) return;
      // A linked assignment carries its sender on the peer. Its return
      // destination lives in the home registry, not necessarily on the wire.
      const original = thread?.messages.find(
        (m) => m.id === request.messageId && m.role === "user",
      );
      const verified =
        !recipient.manager ||
        (original?.source?.kind === "agent" &&
          original.source.threadId === request.replyTo &&
          (original.source.replyTo === undefined || original.source.replyTo === request.replyTo));
      let text: string | null | undefined;
      let resultTurnId: TurnId | undefined;
      let nextCursor: string | undefined;
      let split = request.quarantined === true;
      if (split) {
        text = undefined;
      } else if (verdict.startFailure && verified) {
        const failure = remoteStartFailureDetail({
          activities: thread?.activities ?? [],
          requestMessageId: request.messageId,
        });
        outcome = { kind: "failed-to-start", detail: failure ?? startError(view) };
        text = null;
      } else if (
        thread &&
        thread.latestTurn?.turnId === view.latestTurn?.turnId &&
        thread.latestTurn?.state === view.latestTurn?.state
      ) {
        const page = Option.getOrNull(detail)?.page;
        if (
          page?.hasMore &&
          page.beforeCursor &&
          page.beforeCursor !== cursor &&
          !thread.messages.some((m) => m.id === request.messageId)
        ) {
          nextCursor = page.beforeCursor;
        }
        const evidence = page?.agentTurns;
        const own = evidence?.find((turn) => turn.requestId === request.messageId);
        // Checkpoints can arrive after this poll. Persist the attribution,
        // release the queue, and check progress only if a revision is requested.
        if (own?.state === "completed") resultTurnId = own.turnId;
        const end = thread.latestTurn;
        const tail = original && thread.messages.slice(thread.messages.indexOf(original) + 1);
        // Prefixes can identify an ambiguous split, never authorize the join.
        split = !!(
          end?.state === "completed" &&
          !cursor &&
          tail &&
          tail.some((m) => m.role === "assistant" && m.turnId === end.turnId && !m.streaming) &&
          (own?.resumedTurnId ||
            (tail.some((m) => m.role === "assistant" && m.turnId && m.turnId !== end.turnId) &&
              tail.every(
                (m) =>
                  m.role !== "user" ||
                  m.id.startsWith("cp-remote-send:" + record.threadId + ":peer:reply:") ||
                  m.id.startsWith("cp-remote-send:" + record.threadId + ":reply:"),
              )))
        );
        if (split) {
          if (
            verified &&
            own?.resumedTurnId &&
            (own.state === "completed" || own.state === "interrupted") &&
            evidence?.filter((t) => t.requestId === request.messageId).length === 1 &&
            !evidence.some((t) => t.turnId === own.resumedTurnId)
          ) {
            text = resumedResult({
              thread,
              request,
              previous: own.turnId,
              resumed: own.resumedTurnId,
            });
            resultTurnId = own.resumedTurnId;
          }
        } else if (
          verified &&
          ((!cursor && evidence === undefined) || (own && own.state !== "running"))
        ) {
          text = remoteResultText({
            messages: thread.messages,
            requestMessageId: request.messageId,
            latestTurn: view.latestTurn,
            requestTurnId: own?.turnId,
            answers: request.answers,
          });
          if (own && own.turnId !== view.latestTurn?.turnId) {
            switch (own.state) {
              case "completed":
                outcome = { kind: "finished" };
                break;
              case "interrupted":
                outcome = { kind: "stopped" };
                break;
              case "error":
                outcome = { kind: "failed", lastError: null };
                break;
            }
          } else if (own && own.state !== view.latestTurn?.state) {
            text = undefined;
          }
        }
      }
      if (text === undefined && !split) {
        // Warn without consuming the result receipt or starting queued work.
        const now = yield* nowMs;
        const pending = wait ?? { since: now, notified: false };
        detailWaits.set(key, pending);
        if (nextCursor) pending.cursor = nextCursor;
        else if (thread) delete pending.cursor;
        if (!wait) return;
        if (now - wait.since < REMOTE_AGENT_OUTAGE_GRACE_MS) return;
      }
      if (text === undefined && (split || wait?.notified)) {
        // The peer keeps answering but never proves this reply. Report it once
        // as unverified, under its own push ID, so queued sends can go on. It is
        // not a task failure: keep what the peer's shell reported about the turn.
        if (!split && (!thread || !wait || (yield* nowMs) - wait.since < UNVERIFIED_RELEASE_MS))
          return;
        if (!request.quarantined) {
          yield* update(record, (current) =>
            current.inFlight?.messageId === request.messageId &&
            !current.stoppingAt &&
            current.inFlight.answeredPeerMessageId === request.answeredPeerMessageId
              ? { ...current, inFlight: { ...current.inFlight, quarantined: true } }
              : current,
          );
        }
        unverified = true;
        resultTurnId = undefined;
        outcome = {
          kind: "unverified",
          reported: reportedKind(verdict.outcome),
          detail: `The reply could not be verified on ${record.machineLabel}. Read the agent's thread before acting on it.`,
        };
        text = null;
        idSuffix = ":unverified";
      } else if (text === undefined && wait) {
        const id = `cp-detail-wait:${key}`;
        const createdAt = yield* nowIso;
        yield* engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(id),
          threadId: recipient.target,
          activity: {
            id: EventId.make(id),
            tone: "error",
            kind: "agent.result.unavailable",
            summary: `Waiting for ${record.title}'s reply from ${record.machineLabel}`,
            payload: {
              agentThreadId: record.threadId,
              detail:
                "The reply could not be verified. Control Plane will retry for a few minutes, then report it as unverified and continue with queued messages. If the linked machine is on an older version, update it to verify earlier replies.",
            },
            turnId: null,
            createdAt,
          },
          createdAt,
        });
        wait.notified = true;
        return;
      }
      if (text === undefined) return;
      // Holds block starting queued work. Manual resume needs the current result collected.
      // A replacement may retain both request and turn ids while detail is in flight.
      const latest = Option.getOrNull(yield* store.get(record.threadId));
      if (
        !latest ||
        !samePlacement(latest, record) ||
        latest.state !== record.state ||
        latest.stoppingAt ||
        latest.handoff ||
        latest.inFlight?.messageId !== request.messageId ||
        (unverified && !latest.inFlight.quarantined) ||
        latest.inFlight.baselineTurnId !== request.baselineTurnId ||
        latest.inFlight.suppressed ||
        latest.inFlight.replyTo !== request.replyTo ||
        latest.inFlight.noResult ||
        latest.inFlight.answeredPeerMessageId !== request.answeredPeerMessageId ||
        latest.inFlight.answers?.length !== request.answers?.length
      )
        return;
      const delivery = deliver(
        record,
        request,
        recipient,
        outcome,
        text,
        idSuffix,
        resultTurnId,
        Option.getOrUndefined(detail),
      );
      // Return the effect to the caller so the child lock is released before
      // waiting for its manager. Admission rechecks both records under lock.
      if (recipient.manager && !managerResultBlocked(recipient.manager, key)) {
        return delivery.pipe(Effect.flatMap((accepted) => (accepted ? complete : Effect.void)));
      }
      if (!(yield* delivery)) return;
    }
    yield* complete;
  });

  /**
   * Call it under the agent's lock: a Stop or Settle in progress archives the thread
   * first and saves the close after. Does nothing if the agent changed since `record`.
   * Returns what is left to run once the lock is released, as `finishRequest` does.
   */
  const markLost = Effect.fn("RemoteAgentBridge.markLost")(function* (
    record: RemoteAgentRecord,
    outcome: AgentResultOutcome,
  ) {
    const createdAt = yield* nowIso;
    const request = record.inFlight;
    const unchanged = (current: RemoteAgentRecord) =>
      samePlacement(current, record) &&
      current.state === record.state &&
      !current.stoppingAt &&
      !current.handoff &&
      current.inFlight?.messageId === request?.messageId;
    const save = update(record, (current) => {
      if (!unchanged(current)) return current;
      // The next poll passes results it never read to the coordinator and tells
      // every other sender that its message was not delivered.
      const unsent = current.queuedSends.filter(
        (send) => !send.messageId.startsWith(resultPrefix(current)) && !send.superseded,
      );
      const marked = markFailed(
        current,
        unsent[0]?.messageId ?? "",
        new Map(
          unsent.map((send) => [
            send.messageId,
            {
              reason: `The agent's thread is gone from ${current.machineLabel}.`,
              ...(attempts.inDoubt(send) ? { uncertain: true as const } : {}),
            },
          ]),
        ),
      );
      return {
        ...marked,
        state: "lost",
        endedAt: createdAt,
        inFlight: null,
        lastPhase: "failed",
      };
    });
    const latest = Option.getOrNull(yield* store.get(record.threadId));
    if (!latest || !unchanged(latest)) return;
    if (request !== null && !request.suppressed && !request.noResult) {
      // Its own id: a real result that arrives if the machine returns still lands.
      const recipient = yield* resolveRecipient(
        record,
        request.replyTo,
        isRemotePeerRequestId(request.messageId),
        true,
      );
      if (!recipient) return;
      // Sent before the save, so a restart in between repeats it under the same id.
      const delivery = deliver(record, request, recipient, outcome, null, ":lost");
      // Queueing for a linked manager takes both locks itself and checks this agent again.
      if (recipient.manager)
        return delivery.pipe(Effect.flatMap((delivered) => (delivered ? save : Effect.void)));
      if (!(yield* delivery)) return;
    }
    yield* save;
  });

  /**
   * Tells the launcher once that a start got no answer in time. The record stays
   * pending, so a thread or first message that shows up later is still adopted by
   * `recoverStart` and its result follows. Records from before `startUnconfirmedAt`
   * existed stay silent. A failure here never ends the poll: a temporary one is
   * tried again on the next pass, and a refused report goes to the coordinator once.
   */
  const reportUnconfirmedStart = Effect.fn("RemoteAgentBridge.reportUnconfirmedStart")(
    function* (record: RemoteAgentRecord, waitMs: number) {
      const since = record.startUnconfirmedAt;
      if (since === undefined || (yield* nowMs) - toMs(since) < waitMs) return;
      const route = yield* resolveRecipient(record, record.creatorThreadId, false, true);
      if (!route) return;
      const createdAt = yield* nowIso;
      const pushId = `${agentPushId(record.threadId, record.firstMessageId ?? "start")}:${record.machineId}@${peerCreatedAt(record)}:${since}:start-unconfirmed`;
      const title = `${record.title} (on ${record.machineLabel})`;
      const text = `Launch of agent "${title}" (threadId ${record.threadId}) is not confirmed. Control Plane does not know whether it started. Check ${record.machineLabel} before launching it again, or the same work may run twice. If it did start, you can still use it and its result will still arrive.`;
      const replyPath = [ThreadId.make(record.threadId)];
      const holds = store.get(record.threadId).pipe(
        Effect.map((found) => {
          const current = Option.getOrNull(found);
          return (
            current !== null &&
            samePlacement(current, record) &&
            current.state === "pending" &&
            current.startUnconfirmedAt === since &&
            !current.stoppingAt &&
            !current.waitId &&
            !current.handoff &&
            !current.preservedMoveWaitId
          );
        }),
      );
      const reported = update(record, (current) =>
        current.startUnconfirmedAt === since
          ? Struct.omit(current, ["startUnconfirmedAt"])
          : current,
      );
      const refused = (targetThreadId: string) => (error: { readonly message: string }) =>
        Effect.logWarning("unconfirmed launch report refused", {
          agentThreadId: record.threadId,
          targetThreadId,
          detail: error.message,
        });
      if (route.manager && !managerResultBlocked(route.manager, pushId)) {
        const queued = yield* queueManagerResult(store, engine, route.manager, {
          pushId,
          condition: { threadId: record.threadId, holds },
          replyPath,
          sender: { id: record.threadId, title },
          text,
          createdAt,
        }).pipe(
          // The manager's queue already has it. Only the coordinator's notice was refused.
          Effect.catchIf(isFinalRefusal, (error) =>
            refused(route.manager!.creatorThreadId)(error).pipe(Effect.as(true)),
          ),
        );
        if (queued) yield* reported;
        return;
      }
      const send = (threadId: ThreadId, id: string) =>
        engine
          .dispatch({
            type: "thread.message.user.append",
            commandId: CommandId.make(id),
            threadId,
            message: {
              messageId: MessageId.make(id),
              text,
              attachments: [],
              source: {
                kind: "agent",
                threadId: ThreadId.make(record.threadId),
                threadTitle: title,
                replyPath,
              },
            },
            createdAt,
          })
          .pipe(Effect.asVoid);
      const coordinatorId = route.project.assistant!.coordinatorThreadId;
      yield* withRemoteAgentLock(
        record.threadId,
        Effect.gen(function* () {
          if (!(yield* holds)) return;
          yield* send(route.target, pushId).pipe(
            // The receiver closed, now or before a restart, so the coordinator takes it.
            Effect.catchIf(isFinalRefusal, (error) =>
              refused(route.target)(error).pipe(
                Effect.andThen(send(coordinatorId, `${pushId}:coordinator`)),
              ),
            ),
            Effect.catchIf(isFinalRefusal, refused(coordinatorId)),
          );
          yield* reported;
          yield* reactor.enqueueProject(route.project.id);
        }),
      );
    },
    (effect, record) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("unconfirmed launch not reported", {
                agentThreadId: record.threadId,
                cause: Cause.pretty(cause),
              }),
        ),
      ),
  );

  // A settle or the owner's later message ended these. Tell each sender once.
  const dropSuperseded = (record: RemoteAgentRecord) =>
    withRemoteAgentLock(
      record.threadId,
      Effect.gen(function* () {
        const current = Option.getOrNull(yield* store.get(record.threadId));
        for (const send of current?.queuedSends.filter(
          (item) => item.superseded && !item.failure,
        ) ?? []) {
          const sender = Option.getOrNull(
            yield* snapshots.getThreadShellById(ThreadId.make(send.replyTo)),
          );
          const route = sender ? null : yield* resolveRecipient(record, send.replyTo);
          const threadId = sender?.id ?? route?.project.assistant?.coordinatorThreadId;
          if (!threadId) continue;
          const id = supersededId(send.messageId);
          const createdAt = yield* nowIso;
          const { summary, detail } = droppedNotice(record.title, send.text);
          if (attempts.inDoubt(send))
            yield* recordFailed(
              record,
              send,
              threadId,
              `"${record.title}" took on newer work while Control Plane was confirming this message, so it may have arrived. Check with cp_agent_read before you send it again: ${writtenBody(send.text)}`,
            );
          else
            yield* engine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(id),
              threadId,
              activity: {
                id: EventId.make(id),
                tone: "error",
                kind: "agent-send.dropped",
                summary,
                payload: {
                  detail,
                  agentThreadId: record.threadId,
                  messageId: send.messageId,
                },
                turnId: null,
                createdAt,
              },
              createdAt,
            });
          yield* update(record, (latest) => ({
            ...latest,
            queuedSends: latest.queuedSends.filter((item) => item.messageId !== send.messageId),
          }));
        }
      }),
    );

  /**
   * Reports messages that can never be delivered, one report per sender, and
   * only then removes them. Every id follows from the queue entry, so repeating this after a restart
   * tells nobody twice. The report starts the sender's next turn like a result.
   */
  const reportFailed = Effect.fn("RemoteAgentBridge.reportFailed")(function* (
    record: RemoteAgentRecord,
  ) {
    const groups = Map.groupBy(
      record.queuedSends.filter((send) => send.failure),
      (send) => `${send.failure!.notice}\n${send.replyTo}`,
    );
    for (const failed of groups.values()) {
      const { replyTo, failure, queuedAt } = failed[0]!;
      const local = Option.isSome(yield* snapshots.getThreadShellById(ThreadId.make(replyTo)));
      const cut = failed.map((send) => send.messageId);
      if (local && sql && (yield* mayBeRepeated(sql, cut))) continue;
      // A local sender hears it itself, even after it stopped managing the agent.
      const route = yield* resolveRecipient(record, replyTo, local, true);
      if (!route) continue;
      const createdAt = yield* nowIso;
      for (const send of failed) {
        if (!send.decision) continue;
        // The user wrote this one. Coordinator chats hide agent messages and
        // agent activity, so it is shown under a kind of its own.
        const id = `cp-user-message-undelivered:${send.messageId}:${send.queuedAt}`;
        const { summary, detail } = userNotice(record, send);
        yield* engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(id),
          threadId: local ? ThreadId.make(replyTo) : route.target,
          createdAt,
          activity: {
            id: EventId.make(id),
            kind: "user-message.undelivered",
            tone: "error",
            summary,
            payload: { detail, agentThreadId: record.threadId, messageId: send.messageId },
            turnId: null,
            createdAt,
          },
        });
      }
      for (const send of failed) {
        if (!send.decision)
          yield* recordFailed(
            record,
            send,
            local ? ThreadId.make(replyTo) : route.target,
            send.failure!.reason,
          );
        const claim = instructionClaim(record, send);
        // Releasing a claim lets the same instruction go out again, so one that
        // may have arrived keeps it. Its failure is recorded above either way.
        if (claim === null || send.failure!.uncertain) continue;
        const id = `cp-instruction-refused:${claim}`;
        yield* engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(id),
          threadId: ThreadId.make(replyTo),
          createdAt,
          activity: {
            id: EventId.make(id),
            kind: "agent-instruction.refused",
            tone: "info",
            summary: "Queued instruction could not be delivered",
            payload: { claim, detail: send.failure!.reason },
            turnId: null,
            createdAt,
          },
        });
      }
      const pushId = `${agentPushId(record.threadId, failure!.notice)}:undelivered:${replyTo}:${queuedAt}`;
      const title = `${record.title} (on ${record.machineLabel})`;
      // A settle already told the sender that these may or may not have arrived.
      const known = new Set(
        sql
          ? (yield* sql<{ id: string }>`SELECT command_id AS id FROM orchestration_command_receipts
              WHERE status='accepted' AND ${sql.in(
                "command_id",
                failed
                  .filter((send) => send.failure!.uncertain && !send.decision)
                  .map((send) => `cp-queued-waiting:${send.messageId}`),
              )}`).map((row) => row.id)
          : [],
      );
      const news = failed.filter((send) => !known.has(`cp-queued-waiting:${send.messageId}`));
      const text = news.length ? failedNotice(record, news) : "";
      const sender = { id: record.threadId, title };
      const replyPath = [ThreadId.make(record.threadId)];
      if (!news.length) {
        // Nothing new to say.
      } else if (route.manager && !managerResultBlocked(route.manager, pushId)) {
        const queued = yield* queueManagerResult(store, engine, route.manager, {
          pushId,
          replyPath,
          sender,
          text,
          createdAt,
        });
        if (!queued) continue;
      } else {
        yield* engine.dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make(pushId),
          threadId: route.target,
          message: {
            messageId: MessageId.make(pushId),
            text,
            attachments: [],
            source: {
              kind: "agent",
              threadId: ThreadId.make(record.threadId),
              threadTitle: title,
              replyPath,
            },
          },
          createdAt,
        });
        yield* reactor.enqueueProject(route.project.id);
      }
      const ids = new Set(failed.map((send) => send.messageId));
      yield* update(record, (latest) => ({
        ...latest,
        queuedSends: latest.queuedSends.filter((send) => !send.failure || !ids.has(send.messageId)),
      }));
    }
  });

  /**
   * Nothing that waited through a settle may wake the agent, so it is dropped
   * and its sender told. A user's decision and an attempt that may have arrived
   * stay queued, and their sender hears once that they wait.
   */
  const closeSettledQueue = Effect.fn("RemoteAgentBridge.closeSettledQueue")(function* (
    record: RemoteAgentRecord,
    settledAt: string,
    readAt: number,
  ) {
    const ended = record.queuedSends.filter(
      (send) =>
        send.wakes !== settledAt &&
        !send.messageId.startsWith(resultPrefix(record)) &&
        // One queued since the read began may follow a newer settle or wake.
        toMs(send.queuedAt) <= readAt,
    );
    if (!ended.length) return record;
    const keeps = (send: (typeof ended)[number]) =>
      send.decision !== undefined || send.baselineTurnId !== undefined;
    // The owner's newer message already decides what follows it.
    if (!record.queuedSends.some((send) => send.wakes === settledAt))
      for (const send of ended.filter(keeps)) {
        const sender = Option.getOrNull(
          yield* snapshots.getThreadShellById(ThreadId.make(send.replyTo)),
        );
        const route = sender ? null : yield* resolveRecipient(record, send.replyTo);
        const threadId = sender?.id ?? route?.project.assistant?.coordinatorThreadId;
        if (!threadId) continue;
        const id = `cp-queued-waiting:${send.messageId}`;
        const createdAt = yield* nowIso;
        yield* engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(id),
          threadId,
          activity: {
            id: EventId.make(id),
            tone: "error",
            kind: send.decision ? "user-message.waiting" : "agent-send.waiting",
            summary: send.decision
              ? `Your message waits: ${record.title} was settled`
              : `Message waiting: ${record.title} was settled`,
            payload: {
              detail: send.decision
                ? `"${record.title}" was settled before it took the user's decision, so the decision waits. Send it again to wake the agent: ${send.text}`
                : `"${record.title}" was settled while Control Plane was confirming this message, so it may or may not have arrived. Check with cp_agent_read, then send it again if it did not: ${send.text}`,
              agentThreadId: record.threadId,
              messageId: send.messageId,
            },
            turnId: null,
            createdAt,
          },
          createdAt,
        });
      }
    if (ended.every(keeps)) return record;
    yield* update(record, (current) =>
      samePlacement(current, record)
        ? {
            ...current,
            queuedSends: current.queuedSends.map((send) =>
              !send.superseded &&
              !keeps(send) &&
              ended.some((old) => old.messageId === send.messageId)
                ? { ...send, superseded: true as const }
                : send,
            ),
          }
        : current,
    );
    yield* dropSuperseded(record);
    return Option.getOrNull(yield* store.get(record.threadId));
  });

  const shownStuck = new Set<string>();
  /** Says once that a result or a user's message waits, because nobody can confirm it. */
  const showStuck = Effect.fn("RemoteAgentBridge.showStuck")(function* (
    record: RemoteAgentRecord,
    send: RemoteAgentQueuedSend,
    reason: string,
  ) {
    const route = yield* resolveRecipient(record, send.replyTo);
    const threadId = send.decision
      ? ThreadId.make(send.replyTo)
      : route?.project.assistant?.coordinatorThreadId;
    if (!threadId) return;
    const id = `cp-queued-waiting:${send.messageId}`;
    const createdAt = yield* nowIso;
    yield* engine.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make(id),
      threadId,
      activity: {
        id: EventId.make(id),
        tone: "error",
        kind: send.decision ? "user-message.waiting" : "agent-send.waiting",
        summary: send.decision
          ? `Your message to ${record.title} is not confirmed yet`
          : `Result waiting for ${record.title}`,
        payload: {
          detail: `${reason} Control Plane keeps it and keeps trying.${
            send.decision
              ? `\n\nYour message: ${writtenBody(send.text)}`
              : send.sender
                ? ` Read the result of "${send.sender.title}" (${send.sender.id}) with cp_agent_read.`
                : ""
          }`,
          agentThreadId: record.threadId,
          messageId: send.messageId,
        },
        turnId: null,
        createdAt,
      },
      createdAt,
    });
    shownStuck.add(send.messageId);
  });

  /**
   * Records that Control Plane gave up on a message between agents. It says
   * nothing about whether the message arrived, unlike `agent-send.dropped`.
   */
  const recordFailed = Effect.fnUntraced(function* (
    record: RemoteAgentRecord,
    send: RemoteAgentQueuedSend,
    threadId: ThreadId,
    detail: string,
  ) {
    const id = `cp-queued-failed:${send.messageId}`;
    const createdAt = yield* nowIso;
    yield* engine.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make(id),
      threadId,
      activity: {
        id: EventId.make(id),
        tone: "error",
        kind: "agent-send.failed",
        summary:
          send.failure?.uncertain || attempts.inDoubt(send)
            ? `A message to ${record.title} may not have arrived`
            : `A message to ${record.title} was not delivered`,
        payload: { detail, agentThreadId: record.threadId, messageId: send.messageId },
        turnId: null,
        createdAt,
      },
      createdAt,
    });
  });

  // Dismiss marks an agent lost but leaves its queue so each sender hears
  // that its message was dropped. One notice per message, then dequeue.
  const dropDismissedQueue = (record: RemoteAgentRecord) =>
    withRemoteAgentLock(
      record.threadId,
      Effect.gen(function* () {
        yield* update(record, (latest) =>
          latest.state === "lost"
            ? {
                ...latest,
                queuedSends: latest.queuedSends.map((send) =>
                  send.messageId.startsWith(resultPrefix(latest)) &&
                  !isAttemptedResult(latest, send)
                    ? { ...send, handover: send.handover ?? "settled" }
                    : send,
                ),
              }
            : latest,
        );
        const current = yield* handOverQueued(record.threadId);
        if (!current || current.state !== "lost") return;
        for (const send of current.queuedSends) {
          if (send.failure || send.handover || isAttemptedResult(current, send)) continue;
          const sender = Option.getOrNull(
            yield* snapshots.getThreadShellById(ThreadId.make(send.replyTo)),
          );
          if (sender && sender.archivedAt === null && attempts.inDoubt(send)) {
            yield* recordFailed(
              current,
              send,
              sender.id,
              `"${current.title}" was dismissed while Control Plane was confirming this message, so it may have arrived: ${writtenBody(send.text)}`,
            );
          } else if (sender && sender.archivedAt === null) {
            const id = `cp-remote-dismissed:${send.messageId}`;
            const createdAt = yield* nowIso;
            yield* engine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(id),
              threadId: sender.id,
              activity: {
                id: EventId.make(id),
                tone: "error",
                kind: "agent-send.dropped",
                summary: `Queued message dropped: ${current.title} was dismissed`,
                payload: { agentThreadId: current.threadId, messageId: send.messageId },
                turnId: null,
                createdAt,
              },
              createdAt,
            });
          }
          yield* update(current, (latest) =>
            latest.state === "lost"
              ? {
                  ...latest,
                  queuedSends: latest.queuedSends.filter((s) => s.messageId !== send.messageId),
                }
              : latest,
          );
        }
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("dismissed agent queue not cleared", {
          agentThreadId: record.threadId,
          cause: String(cause),
        }),
      ),
    );

  const resultPrefix = (record: RemoteAgentRecord) => `cp-remote-send:${record.threadId}:result:`;

  const nextResult = (record: RemoteAgentRecord) =>
    record.queuedSends.find((send) => send.messageId.startsWith(resultPrefix(record)));

  // The head each idle agent was last offered. One that is still there a poll
  // later is held, whatever holds it.
  const heldHeads = new Map<string, string>();

  /**
   * Whether a result may pass a held head. A plain attempt that may have
   * arrived is recognised by the turn that follows it, so nothing passes that.
   */
  const resultMayPass = (record: RemoteAgentRecord, head: RemoteAgentQueuedSend) =>
    nextResult(record) !== undefined &&
    !head.messageId.startsWith(resultPrefix(record)) &&
    !head.capacityDeferred &&
    (head.baselineTurnId === undefined ||
      head.decision !== undefined ||
      head.revisionOf !== undefined ||
      head.messageId.startsWith(`cp-remote-send:${record.threadId}:instruction-`));

  const resultFirst = (record: RemoteAgentRecord) => {
    const result = nextResult(record);
    return result
      ? [result, ...record.queuedSends.filter((send) => send !== result)]
      : record.queuedSends;
  };

  /** The coordinator, when it can take over this manager's results now. */
  const handoverTarget = Effect.fnUntraced(function* (record: RemoteAgentRecord) {
    const project = Option.getOrNull(
      yield* snapshots.getProjectShellById(ProjectId.make(record.homeProjectId)),
    );
    const assistant = project?.assistant;
    if (
      !project ||
      !assistant ||
      assistant.archivedAt != null ||
      assistant.retiredAt != null ||
      assistant.scope === "global"
    )
      return null;
    const coordinator = Option.getOrNull(
      yield* snapshots.getThreadShellById(assistant.coordinatorThreadId),
    );
    return coordinator &&
      coordinator.projectId === project.id &&
      coordinator.archivedAt === null &&
      coordinator.settledAt === null &&
      coordinator.id !== record.threadId
      ? coordinator
      : null;
  });

  const machineChecks = new Map<string, number>();

  /**
   * Asks the manager's machine something that decides who gets a result. While
   * it gives no answer the result stays where it is, the coordinator is told
   * once, and the machine is asked again every 30 seconds.
   */
  const askMachine = <A, E>(
    record: RemoteAgentRecord,
    send: RemoteAgentQueuedSend,
    question: Effect.Effect<A | null, E>,
  ) =>
    Effect.gen(function* () {
      const now = yield* nowMs;
      if (now < (machineChecks.get(send.messageId) ?? 0)) return null;
      const answer = yield* question.pipe(Effect.orElseSucceed(() => null));
      if (answer !== null) {
        machineChecks.delete(send.messageId);
        return answer;
      }
      machineChecks.set(send.messageId, now + 30_000);
      const coordinator = yield* handoverTarget(record);
      const { sender } = send;
      if (!coordinator || !sender) return null;
      const id = `cp-result-unconfirmed:${send.messageId}`;
      const createdAt = yield* nowIso;
      yield* engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(id),
        threadId: coordinator.id,
        activity: {
          id: EventId.make(id),
          tone: "error",
          kind: "agent-send.waiting",
          summary: `Result waiting: ${record.title} cannot be checked`,
          payload: {
            detail: `Control Plane could not confirm on ${record.machineLabel} whether "${record.title}" already has the result of "${sender.title}" (${sender.id}), so it was not passed on. It keeps checking. Read the result now with cp_agent_read. If ${record.machineLabel} runs an older Control Plane, update it.`,
            agentThreadId: record.threadId,
            messageId: send.messageId,
          },
          turnId: null,
          createdAt,
        },
        createdAt,
      });
      return null;
    });

  /**
   * True once the machine confirms the manager is archived. A thread can also be
   * missing for another reason, such as a Project move, and then come back.
   */
  const isArchived = (record: RemoteAgentRecord, send: RemoteAgentQueuedSend) =>
    askMachine(
      record,
      send,
      machines.thread(record.machineId, record.threadId, 1, undefined, undefined, true).pipe(
        Effect.map((detail) => {
          const thread = Option.getOrNull(detail)?.thread;
          return thread?.archivedAt &&
            thread.projectId === record.peerProjectId &&
            thread.createdAt === peerCreatedAt(record)
            ? true
            : null;
        }),
      ),
    ).pipe(Effect.map((answer) => answer === true));

  /** A send whose reply was lost, so it may have arrived. */
  const isAttemptedResult = (record: RemoteAgentRecord, send: RemoteAgentQueuedSend) =>
    send.baselineTurnId !== undefined && send.messageId.startsWith(resultPrefix(record));

  /**
   * Settles an attempted result of a closed manager. If it arrived it is done.
   * If it never did, it is marked for the coordinator.
   */
  const confirmAttempt = Effect.fnUntraced(function* (
    record: RemoteAgentRecord,
    send: RemoteAgentQueuedSend,
    reason: "stopped" | "settled",
  ) {
    const found = yield* askMachine(record, send, findAttempt(machines, record, send));
    if (found === null) return;
    yield* update(record, (latest) => ({
      ...latest,
      queuedSends: latest.queuedSends.flatMap((item) => {
        if (item.messageId !== send.messageId) return [item];
        return found === "arrived"
          ? []
          : [{ ...Struct.omit(item, ["baselineTurnId"]), handover: reason }];
      }),
    }));
  });

  /**
   * Sends each result marked for handover to the coordinator, then drops it
   * from the queue. The push id is fixed, so repeating this after a restart
   * delivers nothing twice. Works from the home record alone, so a manager that
   * is closed or on an unreachable machine still hands over. Returns the record.
   */
  const handOverQueued = Effect.fn("RemoteAgentBridge.handOverQueued")(function* (
    threadId: string,
  ) {
    const seen = Option.getOrNull(yield* store.get(threadId));
    if (seen && !isBusyRecord(seen))
      for (const send of seen.queuedSends)
        if (isAttemptedResult(seen, send)) yield* confirmAttempt(seen, send, "settled");
    const record = Option.getOrNull(yield* store.get(threadId));
    if (!record?.queuedSends.some((send) => send.handover)) return record;
    const target = yield* handoverTarget(record);
    if (!target) return record;
    for (const send of record.queuedSends) {
      const sender = send.sender;
      if (!send.handover || !sender) continue;
      const id = agentPushId(sender.id, send.messageId);
      // A worker that became the coordinator has no one to report to.
      if (sender.id !== target.id)
        yield* engine.dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make(id),
          threadId: target.id,
          message: {
            messageId: MessageId.make(id),
            text: `${send.text}\n\n${blockedHandoff(record.threadId, send.handover)}`,
            attachments: [],
            source: {
              kind: "agent",
              threadId: ThreadId.make(sender.id),
              ...(sender.title.trim() ? { threadTitle: sender.title } : {}),
              replyPath: send.replyPath ?? [ThreadId.make(sender.id)],
            },
          },
          createdAt: send.queuedAt,
        });
      yield* reactor.enqueueProject(target.projectId);
      yield* store.update(threadId, (latest) => ({
        ...latest,
        queuedSends: latest.queuedSends.filter((item) => item.messageId !== send.messageId),
      }));
    }
    return Option.getOrNull(yield* store.get(threadId));
  });

  // The coordinator takes over the results of a stopped or settled manager.
  // A lost settle acknowledgement can leave a receipted result on an open
  // home record. Confirm the peer again after acquiring the lifecycle lock.
  const reconcileClosedResult = (record: RemoteAgentRecord) =>
    withRemoteAgentLock(
      record.threadId,
      Effect.gen(function* () {
        const current = Option.getOrNull(yield* store.get(record.threadId));
        if (
          !current ||
          !sameManager(record, current) ||
          current.state !== "open" ||
          current.inFlight ||
          current.waitId ||
          current.handoff ||
          current.stoppingAt
        )
          return;
        const head = nextResult(current);
        const sender = head?.sender;
        if (
          !head ||
          !sender ||
          head.noResult ||
          head.messageId !== nextResult(record)?.messageId ||
          head.replyTo !== current.creatorThreadId ||
          !current.resultReceipts?.some(
            (id) =>
              id.startsWith(agentPushId(sender.id, "")) &&
              head.messageId === resultPrefix(current) + encodeURIComponent(id),
          )
        )
          return;
        const shell = yield* machines.shell(current.machineId, { fresh: true });
        const peer = shell.threads.find((t) => t.id === current.threadId);
        if (
          peer &&
          (peer.projectId !== current.peerProjectId ||
            peer.createdAt !== (current.peerCreatedAt ?? current.createdAt) ||
            (peer.archivedAt === null &&
              ((peer.settledAt == null && sessionHalt(peer) !== "stopped") || isThreadBusy(peer))))
        )
          return;
        const target = yield* handoverTarget(current);
        if (!target || target.id === sender.id) return;
        if (!peer && !(yield* isArchived(current, head))) return;
        const reason = !peer || peer.archivedAt || peer.settledAt ? "settled" : "stopped";
        if (isAttemptedResult(current, head)) yield* confirmAttempt(current, head, reason);
        // Mark it first: from here on only the coordinator can receive it, even
        // if this server restarts or the manager is resumed before it arrives.
        yield* store.update(current.threadId, (latest) =>
          sameManager(current, latest) &&
          latest.state === "open" &&
          !latest.inFlight &&
          !latest.waitId &&
          !latest.handoff &&
          !latest.stoppingAt
            ? {
                ...latest,
                queuedSends: latest.queuedSends.map((send) =>
                  send.messageId === head.messageId && !isAttemptedResult(latest, send)
                    ? { ...send, handover: reason }
                    : send,
                ),
              }
            : latest,
        );
        const left = yield* handOverQueued(current.threadId);
        if (peer?.settledAt != null && left?.queuedSends.length === 0)
          yield* store.update(current.threadId, (latest) =>
            sameManager(current, latest) &&
            latest.state === "open" &&
            !latest.inFlight &&
            !latest.waitId &&
            !latest.handoff &&
            !latest.stoppingAt &&
            latest.queuedSends.length === 0
              ? { ...latest, state: "settled", endedAt: peer.settledAt }
              : latest,
          );
      }),
    );

  // Each save rewrites the whole registry on the main thread. A machine that drops or
  // returns changes every agent on it, so other work runs between two agents.
  const pollMachine = Effect.fn("RemoteAgentBridge.pollMachine")(function* (
    machineId: string,
    listed: ReadonlyArray<RemoteAgentRecord>,
    poll: { reading: boolean },
  ) {
    const now = yield* nowMs;
    const snapshot = yield* Effect.result(
      machines.shell(machineId, { fresh: true, patient: true }),
    );
    poll.reading = false;
    // Agents can have changed, come or gone while a slow answer was under way.
    const late = (yield* nowMs) - now > LATE_ANSWER_MS;
    const records = late
      ? (yield* store.list).filter(
          (record) => record.machineId === machineId && isBusyRecord(record),
        )
      : listed;
    if (snapshot._tag === "Failure") {
      const error: PeerError = snapshot.failure;
      const unauthorized = error.kind === "unauthorized";
      // One slow or missed answer, or a timeout while this machine stalled, is
      // not an outage. Retry on the next pass until the link is judged down.
      if (!unauthorized && (yield* machines.isReachable(machineId))) return;
      const unreachableSince = yield* nowIso;
      const wait = unauthorized
        ? BACKOFF_MAX_MS
        : Math.min((backoffMs.get(machineId) ?? 3_000) * 2, BACKOFF_MAX_MS);
      backoffMs.set(machineId, wait);
      nextPollAt.set(machineId, now + wait);
      for (const record of records) {
        // It may come back from a restart, with the request still to start.
        const wait = startWaits.get(record.threadId);
        if (wait) wait.since = null;
        if (
          record.unreachableSince &&
          now - toMs(record.unreachableSince) >= REMOTE_AGENT_OUTAGE_GRACE_MS
        )
          startWaits.delete(record.threadId);
        if (record.handoff || record.stoppingAt) continue;
        yield* Effect.yieldNow;
        const outageConfirmed = (current: RemoteAgentRecord) =>
          !unauthorized &&
          current.unreachableSince != null &&
          now - toMs(current.unreachableSince) >= REMOTE_AGENT_OUTAGE_GRACE_MS;
        const holdDue = (current: RemoteAgentRecord) =>
          current.state === "open" && !current.waitId && outageConfirmed(current);
        let held = record;
        if (
          !record.unreachableSince ||
          (outageConfirmed(record) && record.lastPhase !== "stale") ||
          holdDue(record)
        ) {
          const saved = yield* store.update(record.threadId, (current) => {
            if (
              current.machineId !== machineId ||
              current.peerProjectId !== record.peerProjectId ||
              current.handoff ||
              current.stoppingAt ||
              !isBusyRecord(current)
            )
              return current;
            return {
              ...current,
              unreachableSince: current.unreachableSince ?? unreachableSince,
              ...(outageConfirmed(current) ? { lastPhase: "stale" as const } : {}),
              ...(holdDue(current) ? { waitId: `${current.threadId}:${now}` } : {}),
            };
          });
          if (Option.isNone(saved)) continue;
          held = saved.value;
        }
        if (
          !unauthorized &&
          held.machineId === machineId &&
          held.state === "open" &&
          !held.handoff &&
          !held.stoppingAt &&
          held.waitId
        )
          yield* notifyWait(held, held.waitId);
        // One missed answer proves nothing, so wait until the outage is confirmed.
        if (
          held.unreachableSince &&
          now - toMs(held.unreachableSince) >= REMOTE_AGENT_OUTAGE_GRACE_MS
        )
          yield* reportUnconfirmedStart(held, PENDING_LIMIT_MS);
      }
      return;
    }
    backoffMs.delete(machineId);
    nextPollAt.delete(machineId);

    const before = new Map(listed.map((record) => [record.threadId, record]));
    const judged = late
      ? records.filter((record) => answerFits(before.get(record.threadId), record))
      : listed;
    const first = Math.max(
      judged.findIndex((record) => record.threadId === resumeAt.get(machineId)),
      0,
    );
    resumeAt.delete(machineId);
    for (const observed of [...judged.slice(first), ...judged.slice(0, first)]) {
      let record = observed;
      if ((yield* nowMs) - now > ANSWER_MAX_AGE_MS) {
        resumeAt.set(machineId, record.threadId);
        return;
      }
      if (record.stoppingAt || record.handoff) continue;
      yield* Effect.yieldNow;
      const candidate = snapshot.success.threads.find((t) => t.id === record.threadId);
      if (
        candidate &&
        (candidate.projectId !== record.peerProjectId ||
          candidate.createdAt !== peerCreatedAt(record))
      ) {
        // The authenticated shell proves machine reachability only. A reused
        // thread ID cannot clear the wait or authorize any work on that thread.
        if (record.unreachableSince && record.waitId && record.lastPhase === "stale")
          yield* update(record, (current) =>
            current.waitId === record.waitId &&
            current.unreachableSince === record.unreachableSince &&
            current.lastPhase === "stale" &&
            !current.stoppingAt
              ? Struct.omit(current, ["unreachableSince"])
              : current,
          );
        continue;
      }
      const thread = candidate?.archivedAt === null ? candidate : undefined;
      if (record.unreachableSince) {
        // On its own and first: the agent refuses instructions until this is saved.
        const availableSince = yield* nowIso;
        yield* update(record, (current) => ({
          ...Struct.omit(current, ["unreachableSince"]),
          availableSince,
        }));
      }
      if (thread?.settledAt != null) {
        const current = yield* closeSettledQueue(record, thread.settledAt, now);
        if (!current || !samePlacement(current, record)) continue;
        record = current;
      }
      if (record.manager && nextResult(record)) {
        // Its owner's newer message reopens it, and the result then follows.
        const reopens =
          thread !== undefined &&
          record.queuedSends.some((send) => send.wakes === thread.settledAt);
        const closed =
          thread === undefined ||
          thread.settledAt !== null ||
          (sessionHalt(thread) === "stopped" && !isThreadBusy(thread));
        if (closed && !record.inFlight && !record.waitId && !reopens) {
          // One manager's trouble leaves the machine's other agents alone. It is tried again next poll.
          yield* reconcileClosedResult(record).pipe(
            Effect.catch((error: OrchestrationDispatchError | PeerError | RemoteAgentStoreError) =>
              Effect.logWarning("closed manager's result not passed on yet", {
                threadId: record.threadId,
                error: error._tag,
                detail: error.message,
              }),
            ),
          );
          continue;
        }
        // Calling it lost would pass its results on, so that needs proof too.
        if (!candidate && !(yield* isArchived(record, nextResult(record)!))) continue;
      }
      // A settled thread is idle and wakes on a follow-up, so it can clear a hold too.
      if (record.waitId && thread) {
        const recovered = yield* withRemoteAgentLock(
          record.threadId,
          recoverOutageHold(machines, store, record),
        );
        if (
          !recovered ||
          recovered.handoff ||
          recovered.stoppingAt ||
          !samePlacement(recovered, record) ||
          recovered.state !== "open"
        )
          continue;
        record = recovered;
        if (record.waitId) yield* notifyWait(record, record.waitId);
      }
      if (record.createAttempted !== false && record.state === "pending") {
        const recovered =
          thread && thread.latestUserMessageAt !== null && record.firstMessageId
            ? yield* remote
                .recoverStart(record, record.firstMessageId, snapshot.success)
                .pipe(Effect.orElseSucceed(() => "unread" as const))
            : null;
        if (recovered === null || recovered === "unread") {
          // The first message may be there. Give a failed read longer to succeed.
          yield* reportUnconfirmedStart(
            record,
            recovered ? UNVERIFIED_RELEASE_MS : PENDING_LIMIT_MS,
          );
          continue;
        }
        record = recovered;
      }
      const age = now - toMs(record.createdAt);
      if (record.state === "pending" && record.inFlight === null) {
        // Nothing was sent, and no retry finished it. A retry may be under way.
        if (age >= PENDING_LIMIT_MS)
          yield* withRemoteAgentLock(
            record.threadId,
            Effect.gen(function* () {
              const current = Option.getOrNull(yield* store.get(record.threadId));
              if (
                current?.state === "pending" &&
                current.createAttempted === false &&
                samePlacement(current, record)
              )
                yield* markLost(current, {
                  kind: "failed-to-start",
                  detail: "The agent never started.",
                });
            }),
          );
        continue;
      }
      if (thread === undefined) {
        if (record.state === "pending" && age < PENDING_LIMIT_MS) continue;
        // The thread vanished with a request in flight: its outcome is unknown.
        const deferredDelivery = yield* withRemoteAgentLock(
          record.threadId,
          markLost(record, {
            kind: "unverified",
            reported: null,
            detail: `${record.title} is gone from ${record.machineLabel}.`,
          }),
        );
        if (deferredDelivery) yield* deferredDelivery;
        continue;
      }
      // Saved together with the phase below. Nothing in between saves, sends or waits.
      let observation: ((current: RemoteAgentRecord) => RemoteAgentRecord) | null = null;
      if (
        record.state === "open" &&
        !record.waitId &&
        record.workspaceObservedFor !== thread.updatedAt
      ) {
        const checkpoint = yield* machines
          .workspace(record.machineId, record.peerProjectId, record.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (checkpoint)
          observation = (current) =>
            current.waitId ||
            current.stoppingAt ||
            current.state !== "open" ||
            current.peerProjectId !== record.peerProjectId
              ? current
              : {
                  ...current,
                  workspaceRoot:
                    observedWorkspaceRoot(checkpoint) ??
                    current.workspaceRoot ??
                    current.workspacePosition?.root ??
                    current.workspaceCheckpoint?.root ??
                    null,
                  workspacePosition: checkpoint.position ?? checkpoint.workspace,
                  workspaceCheckpoint: checkpoint.workspace,
                  workspaceObservedFor: thread.updatedAt,
                };
      }
      const request = record.inFlight;
      const verdict =
        request === null
          ? null
          : judgeRequest({
              baselineTurnId: request.baselineTurnId,
              thread,
              sentAgeMs: now - toMs(request.sentAt),
              repeated: request.repeated,
            });
      const unstarted =
        verdict?.kind === "done" &&
        verdict.startFailure &&
        !request?.suppressed &&
        !request?.noResult;
      // Older peers can restart ready with only the manager message persisted.
      // Its presence rules out resending, but does not prove a provider turn.
      const unresolved =
        verdict?.kind === "waiting" &&
        record.manager &&
        request &&
        isRemotePeerRequestId(request.messageId) &&
        !request.startWarningSent &&
        !request.suppressed &&
        !request.noResult &&
        !request.quarantined &&
        !request.answers?.length &&
        !request.answeredPeerMessageId &&
        !thread.hasPendingApprovals &&
        !thread.hasPendingUserInput &&
        !thread.session?.activeTurnId &&
        (thread.session?.status === "ready" || thread.session?.status === "idle") &&
        thread.latestTurn?.state !== "running" &&
        (thread.latestTurn?.turnId ?? null) === request.baselineTurnId &&
        !latestMessageRan(thread);
      const startWait = startWaits.get(record.threadId);
      if ((!unstarted && !unresolved) || !request) startWaits.delete(record.threadId);
      else if (startWait?.messageId !== request.messageId)
        startWaits.set(record.threadId, { messageId: request.messageId, first: now, since: now });
      else startWait.since ??= now;
      const wait = startWaits.get(record.threadId);
      const expired =
        now - (wait?.since ?? now) >= UNRECORDED_START_FAILURE_MS ||
        now - (wait?.first ?? now) >= UNRECORDED_START_LIMIT_MS;
      // The shell just answered, so the machine is reachable. A reply that cannot
      // be verified yet stays in flight and is reported to the recipient by
      // finishRequest; it must not read as "stale", which every client shows as Offline.
      yield* setPhase(
        record,
        !request &&
          record.failedStartRequestId &&
          record.lastPhase === "failed" &&
          record.lastActivityAt === thread.updatedAt
          ? "failed"
          : remotePhase({
              thread,
              reachable: true,
              requestPending: verdict !== null && (verdict.kind === "waiting" || unstarted),
            }),
        thread.updatedAt,
        observation,
      );
      // Session events can overwrite the error with "starting". Probe just
      // the newest page for assigned requests without a provider turn.
      const probe =
        verdict?.kind === "waiting" &&
        record.requiredModel &&
        request &&
        !request.suppressed &&
        !request.noResult &&
        !request.quarantined &&
        !thread.hasPendingApprovals &&
        !thread.hasPendingUserInput &&
        !thread.session?.activeTurnId &&
        thread.session?.status !== "running" &&
        (thread.latestTurn?.turnId ?? null) === request.baselineTurnId;
      if (verdict?.kind === "done" || probe || (unresolved && expired)) {
        const deferredDelivery = yield* withRemoteAgentLock(
          record.threadId,
          Effect.gen(function* () {
            const current = Option.getOrNull(yield* store.get(record.threadId));
            if (
              !current ||
              !request ||
              !samePlacement(current, record) ||
              current.handoff ||
              current.stoppingAt ||
              current.inFlight?.messageId !== request.messageId ||
              current.inFlight.replyTo !== request.replyTo ||
              current.inFlight.baselineTurnId !== request.baselineTurnId
            )
              return;
            if (
              verdict?.kind === "done" &&
              (!verdict.startFailure || current.inFlight.suppressed || current.inFlight.noResult)
            )
              return yield* finishRequest(current, thread, verdict);
            const detail = Option.getOrNull(
              yield* machines
                .thread(current.machineId, current.threadId, 2)
                .pipe(Effect.orElseSucceed(() => Option.none())),
            );
            const own = detail?.page?.agentTurns?.find((t) => t.requestId === request.messageId);
            // A failed start can be listed as a turn that ended in an error.
            if (own && (own.state !== "error" || !unstarted)) return;
            const refusal = detail && !own && assignedStartRefusal(current, detail.thread);
            if (!refusal) {
              if (unresolved && expired && detail) {
                const fresh = detail.thread;
                const original = fresh.messages.at(-1);
                if (
                  fresh.id !== thread.id ||
                  fresh.projectId !== thread.projectId ||
                  fresh.createdAt !== thread.createdAt ||
                  fresh.archivedAt ||
                  fresh.deletedAt ||
                  fresh.updatedAt !== thread.updatedAt ||
                  fresh.session?.activeTurnId ||
                  fresh.session?.status !== thread.session?.status ||
                  (fresh.latestTurn?.turnId ?? null) !== request.baselineTurnId ||
                  fresh.latestTurn?.state === "running" ||
                  original?.id !== request.messageId ||
                  original.role !== "user" ||
                  original.turnId != null ||
                  current.inFlight.startWarningSent ||
                  current.inFlight.suppressed ||
                  current.inFlight.noResult ||
                  current.inFlight.answers?.length ||
                  current.inFlight.answeredPeerMessageId
                )
                  return;
                const recipient = yield* resolveRecipient(current, request.replyTo, true);
                if (!recipient) return;
                const id = `cp-start-unconfirmed:${request.messageId}`;
                const createdAt = yield* nowIso;
                yield* engine.dispatch({
                  type: "thread.activity.append",
                  commandId: CommandId.make(id),
                  threadId: recipient.target,
                  activity: {
                    id: EventId.make(id),
                    tone: "error",
                    kind: "agent-send.unconfirmed",
                    summary: `Could not confirm that ${current.title} started your message`,
                    payload: {
                      detail: `${current.machineLabel} stored your message but has not confirmed a turn. Check the thread before sending it again.`,
                      agentThreadId: current.threadId,
                      messageId: request.messageId,
                    },
                    turnId: null,
                    createdAt,
                  },
                  createdAt,
                });
                yield* update(current, (latest) =>
                  latest.inFlight?.messageId === request.messageId && !latest.stoppingAt
                    ? { ...latest, inFlight: { ...latest.inFlight, startWarningSent: true } }
                    : latest,
                );
                return;
              }
              if (verdict?.kind !== "done") return;
              const recorded =
                sessionHalt(thread) === "stopped" ||
                (detail &&
                  !current.requiredModel &&
                  remoteStartFailureDetail({
                    activities: detail.thread.activities,
                    requestMessageId: request.messageId,
                  }) !== null);
              if (!recorded && !expired) return;
              return yield* finishRequest(current, thread, verdict, detail ?? undefined);
            }
            return yield* finishRequest(
              current,
              thread,
              {
                kind: "done",
                startFailure: true,
                outcome: { kind: "failed-to-start", detail: refusal },
              },
              detail,
            );
          }),
        );
        if (deferredDelivery) yield* deferredDelivery;
        if (
          !record.queuedSends.length ||
          !request?.answeredPeerMessageId ||
          request.suppressed ||
          request.noResult
        )
          continue;
        const released = Option.getOrNull(yield* store.get(record.threadId));
        if (
          !released ||
          !samePlacement(released, record) ||
          released.inFlight ||
          released.state !== "open" ||
          released.waitId ||
          released.handoff ||
          released.stoppingAt ||
          !released.queuedSends.length
        )
          continue;
        record = released;
      }
      if (!record.waitId && record.inFlight === null && record.queuedSends.length > 0) {
        // A message whose sender is still to be told never holds up the others.
        if (record.queuedSends[0]!.superseded) {
          if (record.queuedSends.every((send) => send.superseded)) continue;
          yield* update(record, (current) => ({
            ...current,
            queuedSends: [
              ...current.queuedSends.filter((send) => !send.superseded),
              ...current.queuedSends.filter((send) => send.superseded),
            ],
          }));
          const current = Option.getOrNull(yield* store.get(record.threadId));
          if (!current || !samePlacement(current, record) || current.inFlight) continue;
          record = current;
        }
        if (thread.settledAt === null && !isThreadBusy(thread)) {
          const head = record.queuedSends[0]!;
          if (heldHeads.get(record.threadId) === head.messageId && resultMayPass(record, head)) {
            yield* update(record, (current) =>
              current.queuedSends[0]?.messageId === head.messageId && !current.inFlight
                ? { ...current, queuedSends: resultFirst(current) }
                : current,
            );
            const current = Option.getOrNull(yield* store.get(record.threadId));
            if (!current || !samePlacement(current, record) || current.inFlight) continue;
            record = current;
          }
          heldHeads.set(record.threadId, record.queuedSends[0]!.messageId);
        }
        const next = record.queuedSends[0]!;
        // An answer to a finished report belongs to the manager who got the report.
        const answer = next.text.startsWith(answerPrefix);
        if (!next.noResult && (answer || !isRemotePeerRequestId(next.messageId))) {
          const route = yield* resolveRecipient(record, next.replyTo);
          if (!route) continue;
          const result = next.messageId.startsWith(resultPrefix(record));
          const halt = result ? sessionHalt(thread) : null;
          const manager = route.manager;
          // A held assignment still belongs to its linked creator. Wait for
          // temporary holds, but never let the coordinator skip that creator.
          if (
            manager &&
            next.replyTo === manager.threadId &&
            (manager.waitId ||
              manager.handoff ||
              manager.state === "pending" ||
              // An unconfirmed Stop decides nothing yet, so the message keeps its place.
              (manager.stoppingAt && manager.state === "open"))
          )
            continue;
          const permitted = manager
            ? manager.state === "open" && next.replyTo === manager.threadId
            : route.target === next.replyTo && route.blockedManagerId === undefined;
          // Keep the result until the manager's machine can say why it is down.
          if (halt) {
            const id = "cp-queued-result-waiting:" + next.messageId;
            const createdAt = yield* nowIso;
            yield* engine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(id),
              threadId: route.project.assistant!.coordinatorThreadId,
              activity: {
                id: EventId.make(id),
                tone: "error",
                kind: "agent-send.waiting",
                summary: "Result waiting for the manager",
                payload: {
                  detail:
                    haltDetail(halt, record.title, record.machineLabel) +
                    (next.sender
                      ? ` The result of "${next.sender.title}" (${next.sender.id}) waits for it. Read it with cp_agent_read.`
                      : ""),
                  agentThreadId: record.threadId,
                  messageId: next.messageId,
                },
                turnId: null,
                createdAt,
              },
              createdAt,
            });
            continue;
          }
          if (
            (result &&
              (record.manager !== true ||
                route.project.assistant?.scope === "global" ||
                thread.settledAt !== null ||
                thread.pinnedAt === null ||
                next.replyTo !== route.project.assistant?.coordinatorThreadId)) ||
            (route.project.assistant?.scope !== "global" &&
              (next.replyTo !== record.creatorThreadId || !permitted))
          ) {
            // A stale pin or changed route cannot prove settlement.
            if (result) continue;
            const reason =
              next.replyTo !== record.creatorThreadId
                ? "The agent has another manager now."
                : "The manager that sent this was settled or closed.";
            yield* remote.failQueued(record, thread, reason).pipe(
              Effect.catch((error) =>
                Effect.logWarning("undeliverable message not marked", {
                  agentThreadId: record.threadId,
                  detail: error.detail,
                }),
              ),
            );
            continue;
          }
        }
        // A slow answer can predate a settle or a turn there, and a message would wake or
        // steer the agent. Ask again first. Without an answer the message stays queued,
        // and its sender hears so after the time that any failing message gets.
        const unchanged =
          (yield* nowMs) - now <= LATE_ANSWER_MS
            ? Effect.succeed(true)
            : machines.thread(record.machineId, record.threadId, 1).pipe(
                Effect.map((latest) => {
                  const seen = Option.getOrNull(latest)?.thread;
                  return (
                    seen !== undefined &&
                    seen.settledAt === thread.settledAt &&
                    seen.latestTurn?.turnId === thread.latestTurn?.turnId
                  );
                }),
              );
        const start = (unchecked?: PeerError) =>
          remote.startQueued(record, thread, snapshot.success, unchecked).pipe(
            Effect.catch((error) =>
              Effect.logWarning("queued send to a remote agent was not started", {
                agentThreadId: record.threadId,
                detail: error.detail,
              }).pipe(
                Effect.andThen(
                  error.stuck && !shownStuck.has(next.messageId)
                    ? showStuck(record, next, error.detail)
                    : Effect.void,
                ),
              ),
            ),
          );
        // The time of a sending tool, so a slow link that delayed the answer lets these through.
        yield* withSendDeadline(
          Effect.matchEffect(unchanged, {
            onSuccess: (same) => (same ? start() : Effect.void),
            onFailure: start,
          }),
        );
      }
    }
  });

  // A placement lives outside the orchestration log. Give existing shell subscribers
  // a new Project sequence when a linked agent changes, including stop/settle calls
  // made outside this bridge. Do not rewrite the row or reset its stall clock.
  const published = new Map<string, Map<string, string>>();
  const refreshProjectShells = Effect.fn("RemoteAgentBridge.refreshProjectShells")(function* (
    records: readonly RemoteAgentRecord[],
  ) {
    const groups = Map.groupBy(records, (record) => record.homeProjectId);
    for (const id of new Set([...published.keys(), ...groups.keys()])) {
      const before = published.get(id);
      const after = new Map(
        (groups.get(id) ?? []).map(
          (record) =>
            [
              record.threadId,
              JSON.stringify([
                record.machineId,
                record.machineLabel,
                record.title,
                record.state,
                record.lastPhase,
                record.unreachableSince,
                !!record.waitId,
                record.endedAt,
                record.lastPhase === "idle" ? record.lastActivityAt : null,
              ]),
            ] as const,
        ),
      );
      const changed = (agent: string) => before?.get(agent) !== after.get(agent);
      if (before?.size === after.size && ![...after.keys()].some(changed)) continue;
      const projectId = ProjectId.make(id);
      const refreshed = yield* Effect.gen(function* () {
        const project = Option.getOrUndefined(yield* snapshots.getProjectShellById(projectId));
        if (project?.assistant) {
          yield* engine.dispatch({
            type: "project.meta.update",
            projectId,
            commandId: CommandId.make(
              `remote-status:${projectId}:${yield* nowMs}:${yield* Random.nextInt}`,
            ),
          });
        }
      }).pipe(
        Effect.as(true),
        Effect.tapError((error) =>
          Effect.logWarning("Could not refresh linked Project agents", error),
        ),
        Effect.orElseSucceed(() => false),
      );
      if (refreshed) {
        if (after.size) published.set(id, after);
        else published.delete(id);
      }
    }
  });

  // Clearing a lost Stop response updates the registry without a local
  // orchestration event. Recheck owed local results once when it resolves.
  let pendingStops = new Set<string>();
  // Whether there were agents to watch when a pass last read the list. The loop picks its
  // pace from it, so one failed read does not slow it down.
  let busy = false;
  const pollOnce = Effect.gen(function* () {
    // An agent whose machine is still being polled is left to that poll.
    const polled = new Set(polls.keys());
    let records = yield* store.list;
    busy = records.some(isBusyRecord);
    // Read the list again only when this pass may have changed it.
    let changed = false;
    if (pendingStops.size) {
      const projects = new Set(
        records
          .filter((r) => pendingStops.has(r.threadId) && r.manager === true && !r.stoppingAt)
          .map((r) => r.homeProjectId),
      );
      for (const id of projects) yield* reactor.enqueueProject(ProjectId.make(id));
      changed = projects.size > 0;
    }
    pendingStops = new Set(
      records.filter((r) => r.manager === true && r.stoppingAt).map((r) => r.threadId),
    );
    yield* refreshProjectShells(records);
    for (const record of records) {
      if (polled.has(record.machineId)) continue;
      if (
        record.queuedSends.some(
          (send) => send.handover || (!isBusyRecord(record) && isAttemptedResult(record, send)),
        )
      ) {
        changed = true;
        yield* handOverQueued(record.threadId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("waiting results not handed over", {
              agentThreadId: record.threadId,
              cause: String(cause),
            }),
          ),
        );
      }
      if (record.queuedSends.some((send) => send.failure)) {
        changed = true;
        yield* reportFailed(record).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("undeliverable messages not reported", {
              agentThreadId: record.threadId,
              cause: String(cause),
            }),
          ),
        );
      }
      if (record.queuedSends.some((send) => send.superseded && !send.failure)) {
        changed = true;
        yield* dropSuperseded(record).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("replaced messages not reported", {
              agentThreadId: record.threadId,
              cause: String(cause),
            }),
          ),
        );
      }
      if (record.state === "lost" && record.queuedSends.length > 0) {
        changed = true;
        yield* dropDismissedQueue(record);
      }
    }
    if (changed) records = yield* store.list;
    const open = records.filter(isBusyRecord);
    busy = open.length > 0;
    if (detailWaits.size > 0) {
      const pending = new Set(
        open.flatMap((r) => (r.inFlight ? [agentPushId(r.threadId, r.inFlight.messageId)] : [])),
      );
      for (const key of detailWaits.keys()) if (!pending.has(key)) detailWaits.delete(key);
    }
    const byMachine = Map.groupBy(open, (record) => record.machineId);
    for (const [machineId, poll] of polls)
      if (poll.reading && poll.fiber && !byMachine.has(machineId))
        yield* Fiber.interrupt(poll.fiber);
    yield* Effect.forEach(
      [...byMachine],
      ([machineId, records]) =>
        Effect.gen(function* () {
          if (polled.has(machineId) || (nextPollAt.get(machineId) ?? 0) > (yield* nowMs)) return;
          // The slot and its fiber go together, also when this pass is interrupted here.
          const fiber = yield* Effect.uninterruptibleMask((restore) => {
            const poll: { reading: boolean; fiber?: Fiber.Fiber<void> } = { reading: true };
            polls.set(machineId, poll);
            return restore(pollMachine(machineId, records, poll)).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("remote agent poll failed", { machineId, cause: String(cause) }),
              ),
              Effect.ensuring(Effect.sync(() => polls.delete(machineId))),
              Effect.forkIn(scope),
              Effect.tap((fiber) => Effect.sync(() => void (poll.fiber = fiber))),
            );
          });
          yield* Fiber.await(fiber).pipe(Effect.timeoutOption(PASS_POLL_WAIT));
        }),
      { concurrency: 4, discard: true },
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("remote agent bridge pass failed", { cause: String(cause) }),
    ),
  );

  const loop = Effect.gen(function* () {
    while (true) {
      yield* wakeBacklog;
      yield* pollOnce;
      const base = busy ? BRIDGE_ACTIVE_INTERVAL : BRIDGE_IDLE_INTERVAL;
      // Jitter, so several homes do not poll a machine in step.
      const jitter = yield* Random.next;
      const delay = Duration.toMillis(base) * (0.8 + jitter * 0.4);
      yield* Effect.sleep(Duration.millis(delay));
    }
  });

  return {
    wakeBacklog,
    start: () =>
      Effect.gen(function* () {
        yield* forkParked(Queue.take(wakes).pipe(Effect.andThen(drainBacklog), Effect.forever));
        yield* forkParked(loop);
      }),
    pollOnce,
  } satisfies Context.Service.Shape<typeof RemoteAgentBridge>;
});

/** Starts polling when built, parked behind server activation like the reactors. */
export const RemoteAgentBridgeLive = Layer.effect(
  RemoteAgentBridge,
  Effect.gen(function* () {
    const bridge = yield* makeRemoteAgentBridge;
    yield* bridge.start();
    return bridge;
  }),
);
