import { hasProgressOrigin } from "../../progressAuthority.ts";
import { isProgressQuestion } from "../../../orchestration/progressClarification.ts";
import {
  assignmentEvidence,
  assignmentDecision,
  receiptResult,
} from "../../../orchestration/assignmentReceipts.ts";
import { AgentMachines } from "../../../agentMachines/AgentMachines.ts";
import { RemoteAgentBridge } from "../../../agentMachines/RemoteAgentBridge.ts";
import { AgentCompletionReactor } from "../../../orchestration/AgentCompletionReactor.ts";
import {
  completedAssignment,
  reportedTurn,
  recoveredDelivery,
} from "../../../orchestration/managedContinuation.ts";
import {
  AgentCapacityDeferred,
  isOrchestrationCommandRejection,
} from "../../../orchestration/Errors.ts";
import { haltDetail, sessionHalt } from "../../../orchestration/sessionStop.ts";
import { verifyManagedAnswer, answerClaim } from "../../../orchestration/managedClarification.ts";
import {
  managerPhases,
  decodeRoute,
  encodePhaseValue,
} from "../../../orchestration/managerPhases.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import {
  assistantThreadRole,
  CommandId,
  EventId,
  MessageId,
  agentManagerRole,
  canManageAgent,
  isAssistantChannel,
  isAgentPushMessageId,
  isScheduleMessageId,
  isTaskHandoffDeliveryId,
  isStandingAgent,
  type ProjectId,
  type OrchestrationAgentMessageSource,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  ThreadId,
  TurnId,
} from "@cp/contracts";
import { projectThreadAwareness } from "@cp/shared/agentAwareness";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { hasCheckpointedEdit } from "../../../orchestration/ActivityPayloadProjection.ts";
import { isActiveManager, managerReport } from "../../../agentMachines/remoteAgentState.ts";
import { verifiedRemoteManager } from "../../../agentMachines/remoteManager.ts";
import { withSendDeadline } from "../../../agentMachines/patientShell.ts";
import { writeDeliveryReport } from "../../../orchestration/deliveryReport.ts";
import { callManagerHome } from "../agents/placedManagerClient.ts";
import { PlacedManagerAuthority } from "../agents/placedManagerAuthority.ts";
import { readLocalPeer } from "../../../reach/placedAgentPeers.ts";
import { UNBOUND_ANSWER } from "../../../reach/placedManagerProtocol.ts";
import { AgentListResult, AgentReadResult } from "../agents/tools.ts";
import { capAgentReadTurns } from "../agents/agentScope.ts";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import type { AgentPhase } from "../../../agentMachines/agentPhase.ts";
import type { RemoteAgentRecord } from "../../../agentMachines/RemoteAgentStore.ts";
import { isRemotePeerRequestId, RemoteAgents } from "../../../agentMachines/RemoteAgents.ts";
import { Reach, type ReachError, type ReachMachine } from "../../../reach/Reach.ts";
import { reachSentId } from "../../../reach/reachOutbox.ts";
import {
  ThreadFindResult as ReachFindResult,
  ThreadSendResult as ReachSendResult,
} from "../../../reach/reachProtocol.ts";
import {
  gaveUpPeerAnswer,
  heldPeerAnswer,
  peerAnswerAttempt,
} from "../../../orchestration/peerAnswerAttempt.ts";
import { AgentLineage } from "../../../orchestration/agentLineage.ts";
import { sendRows } from "../../../orchestration/cutSends.ts";
import {
  AGENT_PEER_FYI_KIND,
  decidePeerBudget,
  formatPeerAnswer,
  formatPeerMessage,
  isPeerAnswer,
  peerAnswerId,
  peerQuestionKind,
  droppingAnswerDetail,
  peerAnswerBody,
  refusedAnswerDetail,
  unconfirmedAnswerDetail,
  peerFyiPreview,
  peerFyiSummary,
  peerWindow,
} from "../../../orchestration/agentPeers.ts";
import {
  AGENT_CONTINUATION_PREFIX,
  assignmentAnswer,
  agentCreateIds,
  agentDeliveryStartId,
  agentPushId,
  agentPeerFyiId,
  agentPeerMessageId,
  agentSendId,
  followUpMessage,
  observationLine,
  isContinuation,
  relayedReportId,
  resumeAssignment,
  MANAGER_PHASE_PREFIX,
} from "../../../orchestration/agentProtocol.ts";
import { isDeliveryIdle } from "../../../orchestration/agentPushes.ts";
import {
  answerStillReturns,
  displacedQuestionReturns,
  formatProjectQuestion,
  isProjectQuestion,
} from "../../../orchestration/projectQuestions.ts";
import { threadHasQueuedTurnStart } from "../../../orchestration/ThreadSettlementPolicy.ts";
import * as OrchestrationEngine from "../../../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectionThreadMessageRepositoryLive } from "../../../persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionTurnRepositoryLive } from "../../../persistence/Layers/ProjectionTurns.ts";
import { ProjectionThreadMessageRepository } from "../../../persistence/Services/ProjectionThreadMessages.ts";
import { ProjectionTurnRepository } from "../../../persistence/Services/ProjectionTurns.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  claimedAnswerReceipt,
  claimedCommandId,
  alreadySaid,
  claimedMessageId,
  lastUserMessage,
} from "./instructionWindow.ts";
import {
  ALREADY_CLAIMED,
  claimInstruction,
  instructionDigest,
  type InstructionRequest,
  releaseInstruction,
} from "./instructionClaim.ts";
import { makeInstructionLookup } from "./instructionLookup.ts";
import { ServerShutdown } from "../../../serverShutdown.ts";
import { type OpenSend, openSend, untrackedSend } from "./openSends.ts";
import {
  PeerAmbiguousError,
  PeerBudgetExhaustedError,
  PeerMessagingUnavailableError,
  PeerNotFoundError,
  ThreadSendFailedError,
  ThreadSendSelfError,
  ThreadSendTargetAmbiguousError,
  ThreadSendTargetMissingError,
  ThreadSendTargetNotFoundError,
  ThreadsToolkit,
  PhaseEvidence,
  AgentMessageResult,
  type DeliveredAs,
  AgentPeer,
  type AgentPeerRole,
  type ThreadSendInput,
  type BacklogItem,
  ThreadSendResult,
} from "./tools.ts";

/** How long finding a recipient on linked machines may take, so the send itself still has time. */
const FIND_BUDGET_MS = 10_000;

/** A thread in a Project with a live coordinator, and that Project. */
interface PeerScope {
  readonly sender: OrchestrationThreadShell;
  readonly project: OrchestrationProjectShell;
  readonly coordinatorId: ThreadId;
  readonly homeOnly?: boolean;
}

type DirectHome = {
  origin: string;
  home: string;
  destination: string;
  target: string;
  move_id: string;
};
interface HomePeer {
  readonly managerPhases?: typeof PhaseEvidence.Type;
  readonly direct?: DirectHome;
  readonly kind: "home";
  readonly manager?: boolean;
  /** Its machine can deliver an answer to another agent's question. */
  readonly answers?: boolean;
  readonly machine: ReachMachine;
  readonly peer: AgentPeer;
}

type PeerTarget =
  | HomePeer
  | { readonly kind: "local"; readonly thread: OrchestrationThreadShell }
  | { readonly kind: "remote"; readonly record: RemoteAgentRecord };

/**
 * New work for an agent the sender created. `text` is what the sender wrote.
 * A "placed" manager runs here while its Project, and so the real claim, is on a linked machine.
 */
type Instruction = { readonly text: string } & (
  | { readonly by: "coordinator" | "placed" }
  | ({ readonly by: "manager" } & NonNullable<InstructionRequest["manager"]>)
);

const revisionClaim = (
  target: ThreadId,
  proof: { editTurn: TurnId } | { result: MessageId } | { step: string },
): string =>
  "editTurn" in proof
    ? `cp-revision:${target}:${proof.editTurn}`
    : "step" in proof
      ? `cp-step:${proof.step}`
      : `cp-resume:${proof.result}`;

/** A claim on words said to an agent. `retry` is set once an earlier claim was refused. */
interface Spoken {
  readonly id: EventId;
  readonly turnId: TurnId;
  readonly retry: boolean;
}

const isDeferred = Schema.is(AgentCapacityDeferred);

/** A message to an agent that awaits the user is held until the answer. */
const awaitsUser = (project: OrchestrationProjectShell, thread: OrchestrationThreadShell) =>
  project.assistant?.coordinatorThreadId !== thread.id &&
  (thread.hasPendingApprovals || thread.hasPendingUserInput);

/** Only a refusal recorded before anything was accepted proves the message was not sent. */
const provenUnsent = (error: object) =>
  ("turnRefused" in error && error.turnRefused === true) ||
  ("capacityDeferred" in error && error.capacityDeferred === true) ||
  ("unsent" in error && error.unsent === true) ||
  ("_tag" in error &&
    (error._tag === "AgentCapacityDeferred" ||
      error._tag === "OrchestrationCommandInvariantError" ||
      // The call to the manager's home was never made.
      error._tag === "AgentsUnavailableError"));

const encodeManagedSendKey = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const isOpenRemote = (record: RemoteAgentRecord) =>
  record.state === "open" || record.state === "pending";

const make = Effect.gen(function* () {
  const engine = yield* OrchestrationEngine.OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  const turns = yield* ProjectionTurnRepository;
  const messageRows = yield* ProjectionThreadMessageRepository;
  const lineage = yield* AgentLineage;
  const crypto = yield* Crypto.Crypto;
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const remote = yield* RemoteAgents;
  const reach = yield* Reach;
  const workerSql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const phaseDb = Option.getOrNull(workerSql);
  const completion = yield* Effect.serviceOption(AgentCompletionReactor);
  const bridge = Option.getOrNull(yield* Effect.serviceOption(RemoteAgentBridge));

  const randomUuid = crypto.randomUUIDv4.pipe(Effect.orDie);
  const mintId = (tag: string, threadId: ThreadId) =>
    randomUuid.pipe(Effect.map((uuid) => `${tag}:${threadId}:${uuid}`));

  // Claim each edit or outstanding question once, even across concurrent tool calls and restarts.
  // Dispatch returns the original sequence on replay. Only the call whose
  // activity landed may send. Reconcile a crash before send against delivery receipts.
  const claimReply = Effect.fn("ThreadsToolkit.claimReply")(function* (
    sender: ThreadId,
    target: ThreadId,
    turnId: TurnId,
    proof:
      | { editTurn: TurnId; resume?: boolean; key?: string }
      | { question: MessageId; key?: string }
      | { result: MessageId; key?: string }
      | { step: string },
    refusal?: string,
  ) {
    const continuing = "result" in proof || ("resume" in proof && proof.resume);
    const id = EventId.make(yield* randomUuid);
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const receipt = yield* toSendFailure(
      engine.dispatch({
        type: "thread.activity.append",
        threadId: sender,
        commandId: CommandId.make(
          "question" in proof
            ? refusal
              ? `cp-clarification-retry:${refusal}`
              : answerClaim(target, proof.question)
            : refusal
              ? `cp-reply-retry:${refusal}`
              : revisionClaim(target, proof),
        ),
        activity: {
          id,
          kind: continuing
            ? "agent-reply.resume"
            : "editTurn" in proof
              ? "agent-reply.revision"
              : "step" in proof
                ? "agent-instruction.sent"
                : "agent-reply.clarification",
          tone: "info",
          summary: continuing
            ? "Claimed an assignment continuation"
            : "editTurn" in proof
              ? "Revision requested after a verified edit"
              : "step" in proof
                ? "Sent an instruction to the manager's home"
                : "Answering a worker clarification",
          payload: { target, ...proof },
          turnId,
          createdAt,
        },
        createdAt,
      }),
    );
    const event = Option.getOrUndefined(
      yield* toSendFailure(engine.readEvents(receipt.sequence - 1, 1).pipe(Stream.runHead)),
    );
    return event?.type === "thread.activity-appended" && event.payload.activity.id === id
      ? id
      : null;
  });

  // Every path that answers one report competes for the same claim. A refusal
  // proven to precede delivery grants exactly one new claim, so an uncertain
  // send still blocks a repeat.
  const claimRevision = Effect.fn("ThreadsToolkit.claimRevision")(function* (
    sender: ThreadId,
    target: ThreadId,
    turnId: TurnId,
    proof:
      | { editTurn: TurnId; resume?: boolean; key?: string }
      | { result: MessageId; key?: string }
      | { step: string },
  ) {
    let refusal: string | undefined;
    while (true) {
      if (!sql) break;
      const [refused] = yield* toSendFailure(sql<{ id: string }>`
        SELECT json_extract(e.payload_json,'$.activity.id') AS id
        FROM orchestration_command_receipts r
        JOIN orchestration_events e ON e.sequence=r.result_sequence AND e.command_id=r.command_id
        JOIN orchestration_command_receipts refused
          ON refused.command_id='cp-reply-refused:' || json_extract(e.payload_json,'$.activity.id')
          AND refused.aggregate_id=r.aggregate_id AND refused.status='accepted'
        WHERE r.command_id=${refusal ? `cp-reply-retry:${refusal}` : revisionClaim(target, proof)}
          AND r.aggregate_id=${sender} AND r.status='accepted'`);
      if (!refused) break;
      refusal = refused.id;
    }
    const id = yield* claimReply(sender, target, turnId, proof, refusal);
    return id ? { id, turnId, retry: refusal !== undefined } : null;
  });

  const releaseRevision = (sender: ThreadId, claim: { id: EventId; turnId: TurnId }) =>
    Effect.gen(function* () {
      const id = "cp-reply-refused:" + claim.id;
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      yield* toSendFailure(
        engine.dispatch({
          type: "thread.activity.append",
          threadId: sender,
          commandId: CommandId.make(id),
          createdAt,
          activity: {
            id: EventId.make(id),
            kind: "agent-reply.refused",
            tone: "info",
            summary: "Answer refused before delivery",
            payload: { claim: claim.id },
            turnId: claim.turnId,
            createdAt,
          },
        }),
      );
    });

  const followUpDenied = () =>
    new ThreadSendFailedError({
      detail:
        "Nothing was sent. Check delivery receipts and holds. Send the follow-up content to the exact managed thread on an unused verified report, or start a new user turn.",
      cause: new Error("Unverified follow-up"),
    });

  const checkReceipts = (reason: string) => {
    const detail = reason + " Check delivery receipts before continuing.";
    return new ThreadSendFailedError({ detail, cause: new Error(detail) });
  };
  const instructionDenied = (reason: string) => checkReceipts(reason + " Nothing was sent.");

  const shutdown = yield* ServerShutdown;
  const lookup =
    sql &&
    makeInstructionLookup(
      sql,
      remote,
      Option.getOrUndefined(yield* Effect.serviceOption(AgentMachines)),
    );
  const claimedInstruction = (request: InstructionRequest) =>
    sql
      ? claimInstruction(sql, engine, request, lookup).pipe(
          Effect.catchTag("InstructionRefused", (error) =>
            Effect.fail(checkReceipts(error.detail)),
          ),
          Effect.catchIf(
            (error) => error._tag !== "ThreadSendFailedError",
            (error) => toSendFailure(Effect.fail(error)),
          ),
        )
      : Effect.fail(instructionDenied("Cannot verify the coordinator request."));

  /**
   * Keeps this send on record until the caller's scope closes. What a placed manager sends
   * through this server is on record on the manager's own machine, which asks here for it.
   */
  const trackSend = (
    sender: OrchestrationThreadShell,
    target: { readonly id: ThreadId; readonly title: string },
    text: string,
    options: {
      readonly holdsRepeats?: boolean;
      readonly unresolved?: boolean;
      readonly asked?: OpenSend;
    } = {},
  ) =>
    Effect.gen(function* () {
      if (!sql || Option.isSome(yield* Effect.serviceOption(PlacedManagerAuthority)))
        return untrackedSend;
      return yield* openSend(
        sql,
        engine,
        remote,
        reach,
        (detail) => new ThreadSendFailedError({ detail, cause: new Error(detail) }),
        shutdown,
        {
          sender: sender.id,
          turnId: sender.session?.activeTurnId ?? null,
          target: target.id,
          label: target.title,
          text,
          ...options,
        },
      ).pipe(
        Effect.provideService(Crypto.Crypto, crypto),
        Effect.catchIf(
          (error) => error._tag !== "ThreadSendFailedError",
          (error) => toSendFailure(Effect.fail(error)),
        ),
        // Settled by an earlier send of the same words, so nothing is left to report.
        Effect.tap((open) =>
          open.waits && options.asked ? options.asked.end(Exit.void) : Effect.void,
        ),
        Effect.tapError(() => options.asked?.end(Exit.void) ?? Effect.void),
      );
    });

  /** The same while the sender's home is asked who `to` is, until the send itself is kept. */
  const trackUnresolved = (sender: OrchestrationThreadShell, to: string, text: string) =>
    trackSend(sender, { id: ThreadId.make(to.trim()), title: to.trim() }, text, {
      unresolved: true,
    });

  /** A message that goes through a linked machine is found there by its request. */
  const leavingThrough = (open: OpenSend) => (requestId: string) =>
    open.leaving(reachSentId(requestId));

  const releaseRefused = (sender: ThreadId, reservation: { key: EventId; turnId: TurnId }) =>
    toSendFailure(releaseInstruction(engine, sender, reservation.key, reservation.turnId));

  // Follow the adopted message, never a newer queued message or transcript
  // text. An unprompted continuation inherits the last prompted turn.
  /** Whether a manager on this machine created `target`, as its home records it. */
  const createdByPlaced = (sender: OrchestrationThreadShell, target: ThreadId) =>
    Effect.gen(function* () {
      const manager = sql && (yield* verifiedRemoteManager(sql, sender.id));
      if (!manager) return false;
      const { agents } = yield* callManagerHome(
        reach,
        sender,
        manager,
        { op: "list", input: { includeSettled: true } },
        AgentListResult,
      );
      return agents.some((agent) => agent.threadId === target);
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadSendFailedError({
            cause,
            detail: `Could not check whether you manage this agent. Nothing was sent. ${cause.message}`,
          }),
      ),
    );

  const resolveReply = Effect.fn("ThreadsToolkit.replyRoute")(function* (
    sender: OrchestrationThreadShell,
    target: ThreadId,
    title: string,
    {
      instruction,
      answers = false,
      mine,
      managedRequest,
      placedCoordinator,
      content,
      outgoing,
      peer,
      directTarget,
      intent,
      explicit,
      said,
      spoken,
    }: {
      instruction?: Instruction | undefined;
      /** The sender chose to answer, so this stays within the agent's assignment. */
      answers?: boolean;
      /** Set for a peer message to an agent the sender created. Such an answer is never circular. */
      mine?: Instruction | undefined;
      placedCoordinator?: ThreadId;
      managedRequest?: "local" | RemoteAgentRecord | undefined;
      content?: boolean;
      outgoing?: string;
      peer?: PeerTarget;
      directTarget?: OrchestrationThreadShell | undefined;
      explicit?: boolean;
      /** The text of a peer message, so a manager's instruction is not repeated with it. */
      said?: string | undefined;
      /** The record of that text which the caller already took. */
      spoken?: Spoken | undefined;
      intent?: "bind" | "resume" | "placed-resume" | undefined;
    } = {},
  ) {
    // An accepted prompt is not an adoption. During the gap neither a
    // previous human turn nor a pending human prompt can reset ancestry.
    if (sql && (yield* toSendFailure(hasProgressOrigin(sql, sender.id))))
      return yield* followUpDenied();
    const active = sender.session?.activeTurnId;
    const turnId = active ?? sender.latestTurn?.turnId ?? null;
    const pending = active
      ? undefined
      : Option.getOrUndefined(
          yield* toSendFailure(turns.getPendingTurnStartByThreadId({ threadId: sender.id })),
        );
    let messageId: MessageId | undefined;
    if (!pending && turnId) {
      const turn = Option.getOrUndefined(
        yield* toSendFailure(turns.getByTurnId({ threadId: sender.id, turnId })),
      );
      messageId =
        turn?.pendingMessageId ??
        Option.getOrUndefined(
          yield* toSendFailure(turns.getContinuationRequest({ threadId: sender.id, turnId })),
        )?.messageId;
    }
    let steered = false;
    let trigger =
      messageId === undefined
        ? undefined
        : Option.getOrUndefined(yield* toSendFailure(messageRows.getByMessageId({ messageId })));
    // Some providers steer without opening a new turn. A queued message is
    // insufficient: use the provider's acknowledgement of this exact turn.
    if (
      sql &&
      active &&
      trigger?.source?.kind === "agent" &&
      messageId &&
      !explicit &&
      !sender.hasPendingApprovals &&
      !sender.hasPendingUserInput &&
      !sender.settledAt &&
      !sender.archivedAt
    ) {
      const [steer] = yield* toSendFailure(sql<{ id: string }>`
        SELECT json_extract(a.payload_json,'$.requestId') AS id
        FROM projection_thread_activities a
        JOIN projection_thread_messages m ON m.thread_id=a.thread_id
          AND m.message_id=json_extract(a.payload_json,'$.requestId')
        WHERE a.thread_id=${sender.id} AND a.turn_id=${active}
          AND a.kind='provider.user-steer.accepted' AND m.role='user'
          AND m.rowid > (SELECT rowid FROM projection_thread_messages
            WHERE thread_id=a.thread_id AND message_id=${messageId})
          AND (m.source_json IS NULL OR json_extract(m.source_json,'$.kind')='remote-user')
        ORDER BY a.rowid DESC LIMIT 1`);
      if (steer) {
        steered = trigger.source.threadId === target;
        messageId = MessageId.make(steer.id);
        trigger = Option.getOrUndefined(
          yield* toSendFailure(messageRows.getByMessageId({ messageId })),
        );
      }
    }
    const push = messageId !== undefined && isAgentPushMessageId(messageId);
    // Retain every prior edge for downstream cycle checks. For a revision,
    // verify the matching worker's own request and linked proof, never the head's.
    const otherEdges: ThreadId[] = [];
    if (push && messageId) {
      const batch = yield* toSendFailure(messageRows.resultBatch({ messageId }));
      if (batch.length > 1) {
        trigger =
          batch.findLast(
            (item) => item.source?.kind === "agent" && item.source.threadId === target,
          ) ?? trigger;
        messageId = trigger?.messageId;
        for (const member of batch) {
          if (member.messageId !== messageId && member.source?.kind === "agent")
            otherEdges.push(...(member.source.replyPath ?? []));
        }
      }
    }
    if (trigger && isProgressQuestion(trigger.text)) return yield* followUpDenied();
    const words = instruction?.text ?? said;
    const wordsKey =
      active && words !== undefined
        ? yield* instructionDigest([sender.id, target, active, words.trim()])
        : undefined;
    const keyed = wordsKey ? { key: wordsKey } : {};
    const alreadyClaimed = () => checkReceipts(ALREADY_CLAIMED);
    // Either send tool may carry a manager's words, but only one of them, once.
    const saidOnce = (own?: { key: EventId; turnId: TurnId }) =>
      Effect.gen(function* () {
        if (!sql || !active || !wordsKey) return;
        const claim = own?.key ?? spoken?.id ?? null;
        const said = alreadySaid(sql, sender.id, target, active, wordsKey, claim);
        if (!(yield* toSendFailure(said)).length) return;
        if (own) yield* releaseRefused(sender.id, own);
        return yield* alreadyClaimed();
      });
    if (said !== undefined || answers) yield* saidOnce();
    let reservation: { key: EventId; turnId: TurnId } | undefined;
    if (
      !active &&
      turnId &&
      instruction &&
      sql &&
      (yield* toSendFailure(sql`
      SELECT 1 FROM projection_thread_activities WHERE thread_id=${sender.id} AND turn_id=${turnId}
        AND kind='agent-instruction.claim' LIMIT 1`)).length
    )
      return yield* instructionDenied("The turn that sends this has ended.");
    // Only a delivered push can authorize an independent instruction. Old
    // unbound reports retain the existing verified reply rules below.
    const deliveredPush =
      push && messageId && sql && (instruction || mine)
        ? (yield* toSendFailure(sql`SELECT 1 FROM orchestration_command_receipts WHERE command_id=${messageId}
        AND aggregate_id=${sender.id} AND aggregate_kind='thread' AND status='accepted'`)).length >
          0
        : false;
    const unverified =
      !trigger ||
      trigger.threadId !== sender.id ||
      trigger.role !== "user" ||
      sender.hasPendingApprovals ||
      sender.hasPendingUserInput ||
      sender.archivedAt ||
      sender.settledAt ||
      (push &&
        (trigger.source?.kind !== "agent" ||
          !trigger.source.threadId ||
          !trigger.source.replyPath ||
          trigger.source.replyPath.at(-1) !== trigger.source.threadId ||
          !messageId?.startsWith(agentPushId(trigger.source.threadId, "")))) ||
      (trigger.source?.kind === "agent" &&
        trigger.source.replyPath &&
        trigger.source.replyPath.at(-1) !== trigger.source.threadId) ||
      isProgressQuestion(trigger.text);
    // A manager without a verified request keeps the rules for replies below.
    const instructs =
      instruction && (instruction.by === "coordinator" || !unverified) ? instruction : undefined;
    const onward = () =>
      trigger?.source?.kind === "agent" && !trigger.source.scheduleId
        ? [
            ...otherEdges,
            ...(trigger.source.replyPath ??
              (trigger.source.threadId ? [trigger.source.threadId] : [])),
            sender.id,
          ]
        : [sender.id];
    // The home claims and counts what a placed manager sends. This claim only keeps
    // the same text from leaving twice, also toward a home that cannot claim yet.
    const claimStep =
      active && wordsKey
        ? saidOnce().pipe(
            Effect.andThen(
              spoken
                ? Effect.succeed(spoken)
                : claimRevision(sender.id, target, active, { step: wordsKey }),
            ),
            Effect.flatMap((revision) => (revision ? Effect.succeed(revision) : alreadyClaimed())),
          )
        : undefined;
    const placedStep = instructs?.by === "placed" && !intent && !explicit ? claimStep : undefined;
    // An answer to a worker's report is bound to that report below.
    if (placedStep && !answers)
      return { revision: yield* placedStep, route: { replyPath: onward() } };
    const requested =
      active &&
      messageId &&
      (!push || deliveredPush) &&
      (trigger?.source ||
        !["cp-send:", "agent-message:", "cp-agent-message:", "cp-remote-send:"].some((prefix) =>
          messageId.startsWith(prefix),
        ) ||
        isTaskHandoffDeliveryId(messageId, sender.id));
    /** Whether the question that started this turn can still be answered in the turn that asked. */
    const liveQuestion = (agent: "local" | RemoteAgentRecord | undefined) =>
      Effect.gen(function* () {
        const asked =
          !push && trigger?.source?.kind === "agent" && trigger.source.threadId === target
            ? trigger.source.clarificationOf
            : undefined;
        const flight = agent && agent !== "local" ? agent.inFlight : undefined;
        if (!sql || !messageId || !asked || (agent !== "local" && flight?.messageId !== asked))
          return "none";
        // A claim alone is no answer. Its event ID also identifies the delivery.
        const [claim] =
          agent === "local"
            ? yield* toSendFailure(sql<{ delivered: number }>`
          SELECT e.event_type<>'thread.activity-appended' OR m.message_id IS NOT NULL AS delivered
          FROM orchestration_command_receipts r
          JOIN orchestration_events e ON e.sequence=r.result_sequence
          LEFT JOIN projection_thread_messages m ON m.thread_id=${target}
            AND m.message_id=${agentPeerMessageId(target, sender.id, "")} || json_extract(e.payload_json,'$.activity.id')
          WHERE r.command_id=${answerClaim(target, messageId)} AND r.status='accepted' AND r.aggregate_id=${sender.id}`)
            : yield* toSendFailure(sql<{ delivered: number }>`
          SELECT ${flight?.answeredPeerMessageId === messageId ? 1 : 0} OR EXISTS (
            SELECT 1 FROM orchestration_command_receipts WHERE status='accepted'
              AND command_id=${"cp-confirmed:" + answerClaim(target, messageId)}
              AND aggregate_id=${sender.id}) AS delivered
          FROM projection_thread_activities a WHERE a.thread_id=${sender.id}
            AND a.kind='agent-reply.clarification'
            AND json_extract(a.payload_json,'$.target')=${target}
            AND json_extract(a.payload_json,'$.question')=${messageId}
            AND NOT EXISTS (SELECT 1 FROM projection_thread_activities refused
              WHERE refused.thread_id=a.thread_id AND refused.rowid>a.rowid
                AND refused.kind='agent-reply.clarification-refused'
                AND json_extract(refused.payload_json,'$.target')=${target}
                AND json_extract(refused.payload_json,'$.question')=${messageId})
          LIMIT 1`);
        return claim ? (claim.delivered ? "none" : "uncertain") : "open";
      });
    const uncertainAnswer = () =>
      instructionDenied(
        "This question already has a claim. Verify its answer before sending another one.",
      );
    if (
      active &&
      messageId &&
      requested &&
      instructs &&
      instructs.by !== "placed" &&
      !intent &&
      !explicit
    ) {
      if (unverified || !trigger)
        return yield* instructionDenied("Cannot verify an active, unblocked coordinator request.");
      const manager = instructs.by === "manager" ? instructs : undefined;
      const fromTarget = trigger.source?.kind === "agent" && trigger.source.threadId === target;
      // An answer joins the turn that asked, or the report it is about, once. Any other
      // answer goes out as an ordinary message.
      const question = answers && (yield* liveQuestion(managedRequest));
      if (question === "uncertain") return yield* uncertainAnswer();
      const bound = question === "open" || (push && fromTarget);
      reservation = yield* claimedInstruction({
        sender: sender.id,
        target,
        active,
        parent: messageId,
        text: instructs.text,
        question: question === "open" ? messageId : undefined,
        ...(manager ? { manager } : {}),
      });
      yield* saidOnce(reservation);
      if (!answers)
        // Only a coordinator's instruction is checked against its sender again on delivery.
        return {
          reservation: manager ? reservation : undefined,
          instruction: manager ? undefined : reservation,
          parent: messageId,
          route: { replyPath: onward() },
        };
      if (!bound)
        return {
          completedAnswer: true,
          reservation,
          parent: messageId,
          route: { replyPath: onward() },
        };
    }
    // An unanswered check happens before any delivery, so the same message may be sent again.
    const held = reservation;
    const checkRevision = (...args: Parameters<typeof remote.verifyRevision>) =>
      remote.verifyRevision(...args).pipe(
        Effect.tapError(() => (held ? releaseRefused(sender.id, held) : Effect.void)),
        Effect.mapError((cause) => new ThreadSendFailedError({ cause, detail: cause.detail })),
      );
    const source = trigger?.source;
    if (
      !explicit &&
      trigger?.threadId === sender.id &&
      trigger.role === "user" &&
      !push &&
      messageId &&
      (isTaskHandoffDeliveryId(messageId, sender.id) ||
        (source?.kind === "agent"
          ? source.scheduleId && isScheduleMessageId(messageId)
          : !["cp-send:", "agent-message:", "cp-agent-message:", "cp-remote-send:"].some((prefix) =>
              messageId.startsWith(prefix),
            )))
    ) {
      if (
        steered &&
        active &&
        !(yield* claimReply(sender.id, target, active, { question: messageId }))
      )
        return yield* followUpDenied();
      return { parent: steered ? messageId : undefined, route: {} };
    }

    const agent = source?.kind === "agent" ? source : undefined;
    const from = agent?.threadId;
    const path = [...otherEdges, ...(agent?.replyPath ?? (from ? [from] : []))];
    const replyPath = [...path, sender.id];
    const valid =
      trigger?.threadId === sender.id &&
      trigger.role === "user" &&
      from &&
      path.at(-1) === from &&
      (!push || agent?.replyPath !== undefined);
    const repeated = path.some((id, index) => id === sender.id && replyPath[index + 1] === target);
    // Binding does not send a request. The exact owner, target, action and
    // unused grant are checked atomically by bind, including after a result.
    if (valid && intent === "bind") return { route: { replyPath } };
    const owned = managedRequest ?? (peer?.kind === "remote" ? peer.record : undefined);
    const child =
      owned && owned !== "local" && agent?.linkedResult
        ? managerReport(owned, agent.linkedResult.requestId)
        : undefined;
    const direct = path.at(-2) === sender.id;
    const report = child && path.at(-2) === child && path.at(-3) === target;
    const resume =
      valid &&
      active &&
      from === target &&
      (direct || report) &&
      !sender.hasPendingApprovals &&
      !sender.hasPendingUserInput &&
      !sender.archivedAt &&
      !sender.settledAt;
    // The adopted request and placement establish ownership. Never infer
    // whether the child needs an answer from punctuation or message wording.
    const answering = (!intent && !explicit) || content;
    const placedAnswer =
      answering && (peer?.kind === "home" ? peer.manager : !managedRequest && !peer);
    if (
      resume &&
      (intent === "placed-resume" || placedAnswer) &&
      messageId &&
      messageId.startsWith(
        `cp-remote-send:${sender.id}:result:${encodeURIComponent(agentPushId(target, ""))}`,
      )
    ) {
      const revision = yield* claimRevision(sender.id, target, active, {
        result: messageId,
        ...keyed,
      });
      if (revision)
        return {
          completedAnswer: !!placedAnswer,
          revision,
          parent: messageId,
          route: { replyPath },
        };
    }
    const relayed =
      valid &&
      active &&
      placedCoordinator &&
      from === placedCoordinator &&
      agent?.revisionOf &&
      messageId &&
      answering &&
      !sender.hasPendingApprovals &&
      !sender.hasPendingUserInput &&
      !sender.archivedAt &&
      !sender.settledAt &&
      path.at(-2) === sender.id &&
      path.at(-3) === target &&
      path.at(-4) === sender.id &&
      relayedReportId(sender.id, target, messageId);
    if (relayed && messageId) {
      const revision = yield* claimRevision(sender.id, target, active, {
        result: MessageId.make(relayed),
        ...keyed,
      });
      if (revision)
        return { completedAnswer: true, revision, parent: messageId, route: { replyPath } };
    }
    if (explicit && (!resume || intent !== "resume" || !push)) return yield* followUpDenied();
    if (placedStep)
      return {
        completedAnswer: true,
        revision: yield* placedStep,
        route: { replyPath: onward() },
      };
    // Legacy results can lack the outbound edge. Never turn a missing path
    // into permission to send the assignment back to its source.
    const childResult = push && from === target;
    // The automatic return edge in a verified revision is not a prior
    // clarification. Keep the entire path on the question, but never forward
    // the revision permission to its recipient.
    const clarifying =
      !push &&
      !managedRequest &&
      agent?.revisionOf &&
      from === target &&
      path.at(-2) === sender.id &&
      path.at(-3) === target;
    // An agent may always ask about work it owes `target`, whatever the chain contains.
    // Every answer to it is bounded, by a claim or by the limits of whoever gave the work.
    if (
      valid &&
      peer &&
      !managedRequest &&
      from === target &&
      !push &&
      messageId &&
      active &&
      (agent?.replyTo === target ||
        (peer.kind === "home" &&
          (messageId.startsWith("cp-agent-message:") ||
            (messageId.startsWith("cp-remote-send:") &&
              !messageId.startsWith(`cp-remote-send:${sender.id}:result:`) &&
              !isRemotePeerRequestId(messageId)))))
    ) {
      return { route: { replyPath, clarificationOf: messageId } };
    }
    const assignment = agent?.clarificationOf;
    if (
      valid &&
      managedRequest === "local" &&
      directTarget?.id === target &&
      active &&
      messageId &&
      assignment &&
      !push &&
      from === target &&
      path.at(-2) === sender.id &&
      (path.length === 2 || directTarget.pinnedAt != null || sender.pinnedAt != null) &&
      !agent?.replyTo &&
      !agent?.handoffWorkerId &&
      !agent?.linkedResult &&
      !agent?.placementHome &&
      !agent?.scheduleId &&
      !agent?.revisionOf &&
      messageId.startsWith(agentPeerMessageId(sender.id, target, ""))
    ) {
      const askingTurn = directTarget.session?.activeTurnId ?? null;
      const answer = {
        sender: sender.id,
        target,
        assignment,
        question: messageId,
        answeringTurn: active,
        askingTurn,
      };
      // The engine checks this again as it delivers. An agent that moved on gets an
      // ordinary answer below.
      if (!reservation || !sql || (yield* toSendFailure(verifyManagedAnswer(sql, answer))))
        return {
          reservation,
          answer,
          route: { replyPath, ...(askingTurn ? { answerTurnId: askingTurn } : {}) },
        };
    }
    if (
      valid &&
      peer &&
      from === target &&
      assignment &&
      messageId &&
      active &&
      messageId.startsWith(agentPeerMessageId(sender.id, target, "")) &&
      path.at(-2) === sender.id
    ) {
      if (peer.kind === "local" && peer.thread.session?.activeTurnId) {
        const turn = Option.getOrUndefined(
          yield* toSendFailure(
            turns.getByTurnId({
              threadId: target,
              turnId: peer.thread.session.activeTurnId,
            }),
          ),
        );
        const request =
          turn?.state === "running" && turn.pendingMessageId === assignment
            ? Option.getOrUndefined(
                yield* toSendFailure(messageRows.getByMessageId({ messageId: assignment })),
              )
            : undefined;
        if (
          request?.threadId === target &&
          request.source?.kind === "agent" &&
          request.source.threadId === sender.id &&
          request.source.replyTo === sender.id
        ) {
          const peerAnswerId = yield* claimReply(sender.id, target, active, {
            question: messageId,
            ...(said === undefined ? {} : keyed),
          });
          if (peerAnswerId) return { peerAnswerId, route: { replyPath } };
        }
      }
      if (peer.kind === "remote") {
        const request = peer.record.inFlight;
        const assignedPath = request?.replyPath ?? [sender.id];
        if (
          request?.messageId === assignment &&
          (!peer.record.manager ||
            (isActiveManager(peer.record, sender.id) &&
              path.length === assignedPath.length + 1 &&
              assignedPath.every((id, index) => path[index] === id))) &&
          request.replyTo === sender.id &&
          !request.suppressed &&
          !request.noResult &&
          request.answeredPeerMessageId !== messageId
        ) {
          // Each confirmed refusal grants one new claim. Concurrent callers
          // compete for the same durable command even after a restart.
          const [refusal] = sql
            ? yield* toSendFailure(sql<{ activity_id: string }>`
            SELECT a.activity_id FROM projection_thread_activities a
            JOIN orchestration_command_receipts r ON r.command_id = a.activity_id
            WHERE a.thread_id = ${sender.id} AND a.kind = 'agent-reply.clarification-refused'
              AND json_extract(a.payload_json, '$.target') = ${target}
              AND json_extract(a.payload_json, '$.question') = ${messageId}
              AND json_extract(a.payload_json, '$.assignment') = ${assignment}
              AND r.status = 'accepted' AND r.aggregate_id = a.thread_id
            ORDER BY r.result_sequence DESC LIMIT 1
          `)
            : [];
          const claim = yield* claimReply(
            sender.id,
            target,
            active,
            { question: messageId, ...(said === undefined ? {} : keyed) },
            refusal?.activity_id,
          );
          if (claim)
            return {
              reservation,
              claim: { id: claim, turnId: active },
              route: { replyPath, requiredAnswer: { assignment, question: messageId } },
            };
        }
      }
    }
    // The agent has moved on from its question, so the answer follows as an ordinary message.
    if (reservation && !childResult)
      return {
        completedAnswer: true,
        reservation,
        parent: messageId,
        route: { replyPath },
      };
    // A linked worker asked this from a turn that still runs. Only a guarded answer can
    // reach that turn.
    const asked =
      valid && !push && from === target && managedRequest && managedRequest !== "local"
        ? managedRequest.inFlight
        : undefined;
    if (asked && asked.messageId === assignment && asked.answeredPeerMessageId !== messageId)
      return yield* instructionDenied(
        `"${title.trim() || target}" asked this while it works. Answer it with cp_agent_message instead of cp_thread_send.`,
      );
    // Neither agent manages the other, so the sender may still give one answer
    // to the exact message that started this turn. Its id bounds it, not its text.
    const question =
      valid && active && peer && !managedRequest && !explicit && !intent && from === target
        ? peerQuestionKind(messageId ?? "", sender.id, target)
        : null;
    if (question === "question" && messageId && trigger && repeated && !clarifying) {
      const home = snapshots.getProjectShellById(sender.projectId);
      const lead =
        peer?.kind === "home"
          ? peer.peer.role === "coordinator" && target
          : Option.getOrUndefined(yield* toSendFailure(home))?.assistant?.coordinatorThreadId;
      const manages =
        lead === target ||
        lead === sender.id ||
        (peer?.kind === "remote" && peer.record.creatorThreadId === sender.id) ||
        (yield* toSendFailure(lineage.creatorOf(target))) === sender.id ||
        (yield* toSendFailure(lineage.creatorOf(sender.id))) === target ||
        mine !== undefined ||
        (peer?.kind === "home" && (yield* createdByPlaced(sender, target)));
      if (!manages)
        return {
          peerAnswer: {
            question: messageId,
            // Only the body: the first paragraph is the header this app wrote.
            text: trigger.text.slice(trigger.text.indexOf("\n\n") + 2),
          },
          route: { replyPath },
        };
    }
    if (valid && (!repeated || clarifying) && !childResult) {
      const parent =
        managedRequest === "local" && !push && agent?.replyTo === from ? messageId : undefined;
      if (!agent?.replyPath && agent?.replyTo === target && from === target) {
        return { parent, route: { replyPath: [sender.id] } };
      }
      return { parent, route: { replyPath } };
    }
    if (
      valid &&
      childResult &&
      !reservation &&
      !content &&
      turnId &&
      managedRequest &&
      (intent !== "resume" || resume) &&
      !agent?.replyTo &&
      (direct || (intent === "resume" && report)) &&
      messageId
    ) {
      const prefix = agentPushId(target, "");
      const requestId = messageId.startsWith(prefix) ? messageId.slice(prefix.length) : "";
      const continuing = intent === "resume";
      // Neither a label nor a generic completed turn is new work. Require
      // a separately receipted child completion or a deferred delivery
      // that subsequently won admission. Both are scoped to this exact push.
      if (
        continuing &&
        !report &&
        (managedRequest === "local" || managedRequest.recoveredRequestId !== requestId)
      ) {
        const recovery =
          sql &&
          ((yield* toSendFailure(recoveredDelivery(sql, sender.id, messageId))) ||
            (managedRequest === "local" &&
              (yield* toSendFailure(recoveredDelivery(sql, target, requestId)))));
        if (!recovery) return yield* followUpDenied();
      }
      let editTurn: TurnId | undefined;
      if (requestId && managedRequest === "local") {
        const continuation = requestId.startsWith(AGENT_CONTINUATION_PREFIX)
          ? TurnId.make(requestId.slice(AGENT_CONTINUATION_PREFIX.length))
          : null;
        const original = continuation
          ? Option.getOrUndefined(
              yield* toSendFailure(
                turns.getContinuationRequest({ threadId: target, turnId: continuation }),
              ),
            )
          : { messageId: MessageId.make(requestId) };
        const request =
          original &&
          Option.getOrUndefined(yield* toSendFailure(messageRows.getByMessageId(original)));
        if (
          request?.threadId === target &&
          request.source?.kind === "agent" &&
          request.source.threadId === sender.id &&
          request.source.replyTo === sender.id
        ) {
          if (
            continuing &&
            sql &&
            directTarget &&
            !continuation &&
            (yield* toSendFailure(completedAssignment(sql, sender.id, directTarget, requestId)))
          ) {
            editTurn = directTarget.latestTurn?.turnId;
          } else if (!continuing) {
            const edit = Option.getOrUndefined(
              yield* toSendFailure(
                turns.getRequestEdits({
                  threadId: target,
                  messageId: request.messageId,
                  continuation,
                }),
              ),
            );
            if (edit && hasCheckpointedEdit(edit.files, edit.payloads, edit.root))
              editTurn = edit.turnId;
          }
        }
      } else if (
        requestId &&
        managedRequest !== "local" &&
        !isRemotePeerRequestId(requestId) &&
        !requestId.endsWith(":lost")
      ) {
        const binding = agent?.linkedResult;
        if (
          binding &&
          binding.requestId === requestId &&
          binding.recipient === sender.id &&
          managedRequest.threadId === target &&
          managedRequest.homeProjectId === sender.projectId &&
          (yield* checkRevision(managedRequest, binding, continuing))
        )
          editTurn = binding.turnId;
      }
      const revision =
        editTurn &&
        (yield* claimRevision(sender.id, target, turnId, { editTurn, resume: continuing }));
      if (editTurn && revision)
        return {
          revision,
          parent: continuing ? messageId : undefined,
          route: { replyPath, revisionOf: editTurn },
        };
    }
    if (resume && answering && push && messageId && !agent?.replyTo) {
      const prefix = agentPushId(target, "");
      const request = messageId.startsWith(prefix) ? messageId.slice(prefix.length) : "";
      const local = directTarget ?? (peer?.kind === "local" ? peer.thread : undefined);
      const binding = agent?.linkedResult;
      let completed: TurnId | undefined;
      // The worker moved on to later work, so the answer follows it as an
      // ordinary message.
      let ordinary = false;
      if (request && !isRemotePeerRequestId(request) && !request.endsWith(":lost")) {
        if (
          owned &&
          owned !== "local" &&
          binding &&
          binding.requestId === request &&
          binding.recipient === sender.id &&
          owned.threadId === target &&
          owned.creatorThreadId === sender.id &&
          owned.homeProjectId === sender.projectId &&
          binding.machineId === owned.machineId &&
          binding.projectId === owned.peerProjectId &&
          binding.peerCreatedAt === (owned.peerCreatedAt ?? owned.createdAt)
        ) {
          const latest = yield* checkRevision(owned, binding, true);
          ordinary = !latest;
          if (latest || ordinary) completed = binding.turnId;
        } else if (
          sql &&
          (request.startsWith("cp-agent-message:") ||
            request.startsWith("agent-message:" + target + ":") ||
            (request.startsWith(agentSendId(target, "")) &&
              !request.startsWith(agentSendId(target, "peer:")))) &&
          local?.id === target &&
          local.projectId === sender.projectId &&
          (yield* toSendFailure(lineage.creatorOf(target))) === sender.id
        ) {
          const latest = yield* toSendFailure(
            completedAssignment(sql, sender.id, local, request, true),
          );
          if (!latest) {
            const halt = sessionHalt(local);
            const blocked = halt
              ? haltDetail(halt, local.title, null)
              : local.hasPendingApprovals || local.hasPendingUserInput
                ? `"${local.title}" awaits approval or user input. Ask the user to answer it, then send this again.`
                : undefined;
            if (blocked) {
              if (reservation) yield* releaseRefused(sender.id, reservation);
              const detail = blocked + " Nothing was sent.";
              return yield* new ThreadSendFailedError({ detail, cause: new Error(detail) });
            }
            ordinary = !local.archivedAt;
          }
          const original = Option.getOrUndefined(
            yield* toSendFailure(
              messageRows.getByMessageId({ messageId: MessageId.make(request) }),
            ),
          );
          if (original && original.text !== outgoing)
            completed = latest
              ? local.latestTurn?.turnId
              : ordinary
                ? yield* toSendFailure(reportedTurn(sql, sender.id, target, request))
                : undefined;
        }
      }
      const revision =
        completed &&
        (yield* claimRevision(sender.id, target, active, {
          editTurn: completed,
          resume: true,
          ...keyed,
        }));
      if (completed && revision)
        return {
          completedAnswer: true,
          revision,
          reservation,
          parent: messageId,
          route: { replyPath, ...(ordinary ? {} : { revisionOf: completed }) },
        };
    }
    // The report already has its answer, so this one follows as an ordinary message.
    if (reservation)
      return {
        completedAnswer: true,
        reservation,
        parent: messageId,
        route: { replyPath },
      };
    // Neither who started this turn nor the chain keeps a manager from answering its worker.
    if (requested && active && messageId && mine?.by === "manager" && !unverified) {
      const question = yield* liveQuestion(
        peer?.kind === "remote" ? peer.record : peer?.kind === "local" ? "local" : undefined,
      );
      if (question === "uncertain") return yield* uncertainAnswer();
      return {
        completedAnswer: true,
        reservation: yield* claimedInstruction({
          sender: sender.id,
          target,
          active,
          parent: messageId,
          text: mine.text,
          question: question === "open" ? messageId : undefined,
          manager: mine,
        }),
        parent: messageId,
        route: { replyPath: onward() },
      };
    }
    if (
      claimStep &&
      peer?.kind === "home" &&
      peer.manager &&
      !unverified &&
      (yield* createdByPlaced(sender, target))
    )
      return {
        completedAnswer: true,
        revision: yield* claimStep,
        route: { replyPath: onward() },
      };
    if (content) return yield* followUpDenied();
    // One durable, non-waking explanation per offending edge and triggering
    // turn. Retrying with a new tool-call id cannot extend that same cycle.
    const id = `cp-reply-cycle:${pending?.messageId ?? messageId ?? turnId ?? "unknown-" + sender.id}:${target}`;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const reason =
      intent === "resume" || intent === "placed-resume"
        ? "Control Plane could not verify an unused continuation of the latest completed assignment."
        : childResult && managedRequest
          ? `Control Plane could not verify an unused report from "${title.trim() || target}" for the current assignment. Nothing was sent.`
          : !valid
            ? "Control Plane couldn't verify which request started this turn. Nothing was sent."
            : question === "result"
              ? `The final message of this turn goes back to "${title.trim() || target}" automatically. Put your answer there. Nothing was sent now.`
              : peer && messageId && from === target && isPeerAnswer(messageId)
                ? `"${title.trim() || target}" answered your message, and an answer cannot be answered. The message wasn't sent.`
                : `A reply to "${title.trim() || target}" would repeat a send in this conversation. This attempt was not sent.`;
    const detail =
      reason +
      (mine ? " You created this agent: cp_thread_send can still send it work or an answer." : "") +
      " Check delivery receipts before any new request. Use a follow-up with the answer on a verified child report, or start a new user turn.";
    yield* toSendFailure(
      engine.dispatch({
        type: "thread.activity.append",
        threadId: sender.id,
        commandId: CommandId.make(id),
        activity: {
          id: EventId.make(id),
          kind: "agent-reply.cycle",
          tone: "error",
          summary: "Circular agent reply stopped",
          payload: { detail, messageId, target, replyPath },
          turnId,
          createdAt,
        },
        createdAt,
      }),
    );
    return yield* new ThreadSendFailedError({ detail, cause: new Error(detail) });
  });

  type Reply = Effect.Success<ReturnType<typeof resolveReply>>;

  /**
   * Records what a manager is about to say to an agent it created, before anything else
   * happens, so the other send tool finds it. Of two sends with the same words in one turn
   * the later one is refused. `managed` is asked only when they collide. Returns nothing
   * for a send that keeps the rules between agents that do not manage each other.
   */
  const speak = Effect.fn("ThreadsToolkit.speak")(function* (
    sender: OrchestrationThreadShell,
    target: ThreadId,
    message: string,
    managed: Effect.Effect<boolean, ThreadSendFailedError>,
  ) {
    const active = sender.session?.activeTurnId;
    if (!sql || !active) return undefined;
    const step = yield* instructionDigest([sender.id, target, active, message.trim()]);
    const spoken = yield* claimRevision(sender.id, target, active, { step });
    if (
      spoken &&
      !(yield* toSendFailure(alreadySaid(sql, sender.id, target, active, step, spoken.id))).length
    )
      return spoken;
    if (spoken) yield* releaseRevision(sender.id, spoken);
    return (yield* managed) ? yield* checkReceipts(ALREADY_CLAIMED) : undefined;
  });

  // What a placed manager's home cannot see: the turn that sends, and the user
  // message its limits count from. Absent when no turn runs.
  const instructionOrigin = (sender: OrchestrationThreadShell) =>
    Effect.gen(function* () {
      const turnId = sender.session?.activeTurnId;
      if (!sql || !turnId) return {};
      const [row] = yield* toSendFailure(lastUserMessage(sql, sender.id, turnId));
      return { instruction: { turnId, userMessageId: row?.id ?? null } };
    });

  // A proven refusal frees every claim the reply took. Any other failure may
  // have been delivered, so its claims stay used.
  const releaseUnsent = (sender: ThreadId, reply: Reply, error: object) =>
    Effect.gen(function* () {
      if (!provenUnsent(error)) return;
      if ("revision" in reply && reply.revision) yield* releaseRevision(sender, reply.revision);
      const held =
        "instruction" in reply && reply.instruction
          ? reply.instruction
          : "reservation" in reply
            ? reply.reservation
            : undefined;
      if (held) yield* releaseRefused(sender, held);
    });

  // A refused delivery can leave a permanent rejection receipt, so a new claim
  // needs a new delivery id.
  const attemptId = (reply: Pick<Reply, "parent" | "revision">) =>
    reply.parent
      ? {
          receiptId: reply.revision?.retry
            ? `${reply.parent}:retry:${reply.revision.id}`
            : reply.parent,
        }
      : {};

  const replyRoute = (...args: Parameters<typeof resolveReply>) =>
    resolveReply(...args).pipe(Effect.map((reply) => reply.route));

  const resolveTarget = Effect.fn("ThreadsToolkit.resolveTarget")(function* (
    input: ThreadSendInput,
    sender: OrchestrationThreadShell,
  ) {
    if (input.threadId !== undefined) {
      const thread = yield* snapshots
        .getThreadShellById(input.threadId)
        .pipe(Effect.mapError((cause) => new ThreadSendFailedError({ cause })));
      if (Option.isNone(thread)) {
        return yield* new ThreadSendTargetNotFoundError({ query: input.threadId });
      }
      return thread.value;
    }
    const title = input.threadTitle?.trim();
    if (!title) {
      return yield* new ThreadSendTargetMissingError({});
    }
    const snapshot = yield* snapshots
      .getShellSnapshot()
      .pipe(Effect.mapError((cause) => new ThreadSendFailedError({ cause })));
    const matches = snapshot.threads.filter(
      (thread) => thread.title.localeCompare(title, undefined, { sensitivity: "accent" }) === 0,
    );
    if (matches.length === 0) {
      return yield* new ThreadSendTargetNotFoundError({ query: title });
    }
    if (matches.length === 1) return matches[0]!;
    // Agents reuse short role titles across Projects: prefer the sender's own.
    const local = matches.filter((thread) => thread.projectId === sender.projectId);
    if (local.length === 1) return local[0]!;
    return yield* new ThreadSendTargetAmbiguousError({ title });
  });

  const handoffText = (workerId: ThreadId, message: string) =>
    `Manage this follow-up for worker ${workerId}. Check pending work before dispatch.\n\n${message}`;

  const managedAnswerDenied = (title: string) =>
    instructionDenied(
      `"${title}" has a manager, and only new work reaches it through that manager. Send this without as, or reply to its question with cp_agent_message.`,
    );

  // Only coordinator requests are delegated. Peer messages and human controls
  // have separate paths. A missing creator record means no known assignment.
  const managerForRequest = Effect.fn("ThreadsToolkit.managerForRequest")(function* (
    sender: OrchestrationThreadShell,
    project: OrchestrationProjectShell,
    workerId: ThreadId,
    remoteCreator?: ThreadId,
  ) {
    if (
      agentManagerRole(project, sender) !== "coordinator" ||
      isAssistantChannel(project, sender)
    ) {
      return null;
    }
    const failed = (cause: unknown) => new ThreadSendFailedError({ cause });
    const creator =
      remoteCreator ?? (yield* lineage.creatorOf(workerId).pipe(Effect.mapError(failed)));
    if (creator === null || creator === sender.id) return null;
    const owner = Option.getOrUndefined(
      yield* snapshots.getThreadShellById(creator).pipe(Effect.mapError(failed)),
    );
    if (
      !owner ||
      owner.archivedAt !== null ||
      owner.settledAt !== null ||
      agentManagerRole(project, owner) !== "standing"
    ) {
      const linked = owner
        ? Option.none()
        : yield* remote.get(creator).pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(linked) && isActiveManager(linked.value, sender.id))
        return { record: linked.value, workerId };
      const detail = remoteCreator
        ? `Handoff blocked for ${workerId}. Recover manager ${creator}, move the worker to another manager with cp_agent_reassign, or escalate. No message sent.`
        : `Handoff blocked for ${workerId}. Recover manager ${creator} or escalate. No message sent.`;
      return yield* new ThreadSendFailedError({ cause: new Error(detail), detail });
    }
    return { thread: owner, workerId };
  });

  /**
   * Inside one active Project a manager's send is a request (its result comes
   * back), and a send to a busy thread waits for its turn to end instead of
   * steering it. Null outside a Project: a question to another Project's
   * coordinator takes `questionAcrossProjects`, and other sends stay one-way.
   */
  const routeInProject = Effect.fn("ThreadsToolkit.routeInProject")(function* (
    sender: OrchestrationThreadShell,
    target: OrchestrationThreadShell,
    project: OrchestrationProjectShell | undefined,
    now: string,
  ) {
    if (project?.assistant == null || project.assistant.archivedAt != null) return null;
    const role = agentManagerRole(project, sender);
    // Only a standing manager's scope depends on who created the target.
    const createdByThreadId = role === "standing" ? yield* lineage.creatorOf(target.id) : undefined;
    const replyTo =
      role !== null && canManageAgent(project, sender, { ...target, createdByThreadId })
        ? sender.id
        : undefined;
    const pendingStart = yield* turns.getPendingTurnStartByThreadId({ threadId: target.id });
    return {
      project,
      replyTo,
      idle:
        isDeliveryIdle(target.session, Option.getOrNull(pendingStart), now) &&
        !awaitsUser(project, target),
    };
  });

  /** What a manager on this server sends a worker it created, unless it only continues earlier work. */
  const managerInstruction = (
    sender: OrchestrationThreadShell,
    project: OrchestrationProjectShell,
    target: { readonly title: string; readonly manager?: boolean | undefined },
    input: ThreadSendInput,
    text = input.message,
  ): Instruction | undefined =>
    project.assistant &&
    agentManagerRole(project, sender) === "standing" &&
    !target.manager &&
    !input.followUp &&
    input.message !== resumeAssignment
      ? {
          by: "manager",
          text,
          title: sender.title,
          targetTitle: target.title,
          coordinator: project.assistant.coordinatorThreadId,
        }
      : undefined;

  const sentPeer = (sent: AgentMessageResult): ThreadSendResult => ({
    threadId: sent.threadId,
    threadTitle: sent.title,
    queued: sent.queued,
    ...(sent.deliveredAs ? { deliveredAs: sent.deliveredAs } : {}),
  });

  /** What a peer message says to an agent the sender created. Undefined for any other agent. */
  const ownWords = (
    { sender, project, coordinatorId }: PeerScope,
    target: { readonly title: string; readonly manager?: boolean | undefined },
    creator: string | null,
    message: string,
  ): Instruction | undefined =>
    creator !== sender.id || isAssistantChannel(project, sender)
      ? undefined
      : sender.id === coordinatorId
        ? { by: "coordinator", text: message }
        : managerInstruction(sender, project, target, { message });

  /** What the agent gets: `replyTo` makes it work, and an answer or continuation limits it. */
  const deliveredAs = (reply: Reply, replyTo: boolean, followUp = false): DeliveredAs =>
    reply.completedAnswer ||
    ("peerAnswer" in reply && reply.peerAnswer) ||
    ("answer" in reply && reply.answer) ||
    ("claim" in reply && reply.claim) ||
    ("peerAnswerId" in reply && reply.peerAnswerId)
      ? "answer"
      : followUp || ("revisionOf" in reply.route && reply.route.revisionOf)
        ? "follow-up"
        : replyTo
          ? "instruction"
          : "message";

  /**
   * One Project's coordinator asks another's: the answer comes back like a
   * result, and a busy recipient takes the question when its turn ends. It is
   * always held first: the receipt of its start is what still owes the answer
   * when a user message takes its place. Null for every other send. Refuses a
   * hand-sent copy of an answer that the sender's running turn already returns.
   */
  const questionAcrossProjects = Effect.fn("ThreadsToolkit.questionAcrossProjects")(function* (
    sender: OrchestrationThreadShell,
    target: OrchestrationThreadShell,
    now: string,
  ) {
    if (sender.projectId === target.projectId) return null;
    const [from, to] = yield* Effect.all([
      snapshots.getProjectShellById(sender.projectId),
      snapshots.getProjectShellById(target.projectId),
    ]);
    if (
      Option.isNone(from) ||
      Option.isNone(to) ||
      !isProjectQuestion(
        { project: from.value, thread: sender },
        { project: to.value, thread: target },
      )
    )
      return null;
    const turnId = sender.session?.activeTurnId;
    if (sql && turnId) {
      const own = Option.getOrUndefined(yield* turns.getByTurnId({ threadId: sender.id, turnId }));
      const messageId =
        own?.pendingMessageId ??
        Option.getOrUndefined(yield* turns.getContinuationRequest({ threadId: sender.id, turnId }))
          ?.messageId;
      const asked =
        messageId && Option.getOrUndefined(yield* messageRows.getByMessageId({ messageId }));
      if (
        messageId &&
        (asked?.source?.kind === "agent"
          ? asked.source.replyTo === target.id &&
            (yield* answerStillReturns(sql, sender.id, messageId, own?.pendingMessageId == null))
          : asked && (yield* displacedQuestionReturns(sql, sender.id, target.id, messageId)))
      ) {
        const detail = `"${target.title}" asked for this answer, and it goes back to it automatically when this turn ends. Nothing was sent now. Put the whole answer in your reply, between the two answer lines its question gave you.`;
        return yield* new ThreadSendFailedError({ detail, cause: new Error(detail) });
      }
    }
    const pendingStart = yield* turns.getPendingTurnStartByThreadId({ threadId: target.id });
    return {
      project: from.value.title,
      idle: isDeliveryIdle(target.session, Option.getOrNull(pendingStart), now),
    };
  });

  /**
   * A send to an agent the sender started on a linked machine. Null when the
   * target is not one of those, so the local path runs. An agent the sender
   * does not manage reads as not found, as a thread in another Project would.
   */
  const sendToRemoteAgent = Effect.fn("ThreadsToolkit.sendToRemoteAgent")(function* (
    input: ThreadSendInput,
    sender: OrchestrationThreadShell,
    localMatchExists: boolean,
  ) {
    const ref = input.threadId ?? input.threadTitle?.trim();
    if (ref === undefined || ref.length === 0) return null;
    if (input.threadId === undefined && localMatchExists) return null;
    const found = yield* remote.find({ projectId: sender.projectId, ref });
    if (found.length === 0) return null;
    const project = Option.getOrUndefined(
      yield* snapshots
        .getProjectShellById(sender.projectId)
        .pipe(Effect.mapError((cause) => new ThreadSendFailedError({ cause }))),
    );
    const managed = found.filter(
      (record) =>
        project !== undefined &&
        record.homeProjectId === project.id &&
        canManageAgent(project, sender, {
          id: ThreadId.make(record.threadId),
          projectId: project.id,
          pinnedAt: null,
          createdByThreadId: ThreadId.make(record.creatorThreadId),
        }),
    );
    if (managed.length === 0) {
      if (input.followUp) return yield* followUpDenied();
      // Another agent's agent: a peer message, when the sender is in the Project too.
      const peers = found.filter(
        (record) =>
          project !== undefined && record.homeProjectId === project.id && isOpenRemote(record),
      );
      const scope = project === undefined ? null : peerScopeOf(sender, project);
      if (scope === null || peers.length !== 1) {
        return yield* new ThreadSendTargetNotFoundError({ query: ref });
      }
      const sent = yield* sendPeer(
        scope,
        { kind: "remote", record: peers[0]! },
        input.message,
        true,
      );
      return sentPeer(sent);
    }
    if (managed.length > 1) return yield* new ThreadSendTargetAmbiguousError({ title: ref });
    let record: RemoteAgentRecord = managed[0]!;
    if (project !== undefined) {
      const handoff = yield* managerForRequest(
        sender,
        project,
        ThreadId.make(record.threadId),
        ThreadId.make(record.creatorThreadId),
      );
      if (handoff && input.followUp) return yield* followUpDenied();
      if (handoff && input.as === "answer") return yield* managedAnswerDenied(record.title);
      if (handoff && !handoff.record) return handoff;
      if (handoff) {
        // What a manager gets for its worker is new work for the manager itself.
        record = handoff.record;
        input = {
          threadId: ThreadId.make(record.threadId),
          message: handoffText(handoff.workerId, input.message),
        };
      }
    }
    // Both tools compete for the same guarded manager question receipt.
    const scope = peerScopeOf(sender, project);
    const manager =
      scope?.coordinatorId === sender.id &&
      isActiveManager(record, sender.id) &&
      !sender.hasPendingApprovals &&
      !sender.hasPendingUserInput &&
      !sender.settledAt;
    const target = { kind: "remote", record } as const;
    const continues = !!input.followUp || input.message === resumeAssignment;
    const answers = input.as === "answer" && !continues;
    const open = yield* trackSend(
      sender,
      { id: ThreadId.make(record.threadId), title: record.title },
      input.message,
    );
    if (open.waits)
      return {
        threadId: ThreadId.make(record.threadId),
        threadTitle: record.title,
        queued: true,
      };
    const reply = yield* resolveReply(sender, ThreadId.make(record.threadId), record.title, {
      instruction:
        sql &&
        project &&
        !isAssistantChannel(project, sender) &&
        record.creatorThreadId === sender.id
          ? scope?.coordinatorId === sender.id
            ? { by: "coordinator", text: input.message }
            : managerInstruction(sender, project, record, input)
          : undefined,
      answers,
      managedRequest: record,
      content: !!input.followUp && !isContinuation(input.message),
      explicit: !!input.followUp,
      ...(manager || (answers && record.creatorThreadId === sender.id) ? { peer: target } : {}),
      intent: input.threadId === record.threadId && continues ? "resume" : undefined,
    });
    if (scope && reply.claim) {
      const sent = yield* sendPeer(scope, target, input.message, false, { reply, open });
      return sentPeer(sent);
    }
    const { queued, dropped } = yield* pastCancel(
      sender,
      record,
      input.message,
      open,
      remote
        .send(record, {
          leaving: open.leaving,
          ...reply.route,
          ...(reply.instruction
            ? {
                coordinatorInstruction: reply.instruction.turnId,
                receiptId: "instruction-" + reply.instruction.key,
              }
            : {}),
          assignmentContext: input.assignmentContext,
          ...("reservation" in reply && reply.reservation
            ? { receiptId: claimedAnswerReceipt(reply.reservation.key) }
            : {}),
          ...(reply.completedAnswer && !reply.reservation
            ? {
                ...attemptId(reply),
                ...("revisionOf" in reply.route
                  ? { peer: true, peerMessageLimits: project?.assistant?.peerMessageLimits }
                  : {}),
              }
            : {}),
          text: reply.completedAnswer ? assignmentAnswer(input.message) : input.message,
          sender: { id: sender.id, title: sender.title },
          replyTo: sender.id,
          runtimeMode: record.runtimeMode,
        })
        .pipe(Effect.tapError((error) => releaseUnsent(sender.id, reply, error))),
    ).pipe(Effect.mapError((cause) => new ThreadSendFailedError({ cause, detail: cause.detail })));
    return {
      threadId: ThreadId.make(record.threadId),
      threadTitle: record.title,
      queued,
      deliveredAs: deliveredAs(reply, true, continues),
      ...(dropped ? { dropped } : {}),
    };
  }, Effect.scoped);

  /**
   * A cancelled tool call must not cut a hand-over in half, or lose its outcome.
   * The send goes on by itself, and its sender reads what became of it.
   */
  const pastCancel = <A extends { readonly queued: boolean }, E extends Error, R>(
    sender: OrchestrationThreadShell,
    record: RemoteAgentRecord,
    message: string,
    open: OpenSend,
    send: Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const sendId = yield* randomUuid;
      const outcome = yield* Deferred.make<A, E>();
      let cancelled = false;
      let leftOpen = false;
      const report = Deferred.await(outcome).pipe(
        Effect.match({
          onSuccess: ({ queued }) =>
            queued
              ? "it waits in the agent's queue. Do not send it again."
              : "it arrived. Do not send it again.",
          onFailure: (error) => error.message,
        }),
        Effect.flatMap((what) => {
          const line = message.replace(/\s+/g, " ").trim();
          return writeDeliveryReport(engine, snapshots, {
            threadId: sender.id,
            sendId,
            text: `Delivery report for your earlier message to "${record.title}" on ${record.machineLabel} ("${line.length > 120 ? `${line.slice(0, 120)}...` : line}"): ${what}`,
          });
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning("delivery report not written", { cause: String(cause) }),
        ),
      );
      open.detach();
      yield* Effect.forkDetach(
        Effect.gen(function* () {
          const exit = yield* Effect.exit(
            send.pipe(
              Effect.tapError((error) => (provenUnsent(error) ? open.refused : Effect.void)),
            ),
          );
          // Before the answer: a start never reports a send whose caller got one.
          // Except for a failure while the server goes: nobody may read it any more.
          leftOpen = open.staysOpen(exit);
          const ended = !cancelled;
          if (ended) yield* open.end(exit);
          yield* Deferred.done(outcome, exit);
          if (!cancelled) return;
          // Its caller is gone and the server is going, so the next start settles it.
          if ((!ended || leftOpen) && open.shuttingDown()) return;
          yield* report;
          if (!ended) yield* open.end(exit);
        }),
      );
      return yield* Deferred.await(outcome).pipe(
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            cancelled = true;
            // Already over: nothing is left to report it.
            if (!leftOpen && (yield* Deferred.isDone(outcome))) yield* report;
          }),
        ),
      );
    });

  /** Null unless `sender` is the coordinator or an agent of a Project with a live coordinator. */
  function peerScopeOf(
    sender: OrchestrationThreadShell,
    project: OrchestrationProjectShell | undefined,
  ): PeerScope | null {
    const assistant = project?.assistant;
    if (project === undefined || assistant == null || assistant.archivedAt != null) return null;
    if (sender.projectId !== project.id || sender.archivedAt !== null) return null;
    return { sender, project, coordinatorId: assistant.coordinatorThreadId };
  }

  const homeCall = <A, I>(
    machine: ReachMachine,
    sender: OrchestrationThreadShell,
    input: Record<string, unknown>,
    schema: Schema.Codec<A, I>,
    direct?: DirectHome,
    onRecording?: (requestId: string) => Effect.Effect<void, SqlError>,
  ) =>
    reach.call(
      machine,
      direct ? "agent.movedPeers" : "agent.peers",
      { ...direct, ...input, threadId: sender.id, projectId: sender.projectId },
      { threadId: sender.id, threadTitle: "" },
      schema,
      onRecording && { onRecording },
    );

  const homePeers = (
    sender: OrchestrationThreadShell,
    homeId?: string | null,
    direct?: DirectHome,
  ) =>
    Effect.gen(function* () {
      const groups = yield* Effect.forEach(
        (yield* reach.machines).filter((machine) => !homeId || machine.id === homeId),
        (machine) =>
          homeCall(
            machine,
            sender,
            { action: "list" },
            Schema.Struct({
              peers: Schema.Array(AgentPeer),
              managerPhases: Schema.optionalKey(PhaseEvidence),
              manager: Schema.optionalKey(Schema.Boolean),
              answers: Schema.optionalKey(Schema.Boolean),
            }),
            direct,
          ).pipe(
            Effect.map(({ peers, manager, managerPhases, answers }) =>
              peers.map((peer) => ({
                kind: "home" as const,
                ...(manager ? { manager } : {}),
                ...(answers ? { answers } : {}),
                ...(managerPhases ? { managerPhases } : {}),
                ...(direct ? { direct } : {}),
                machine,
                peer: { ...peer, machine: peer.machine ?? machine.label },
              })),
            ),
            Effect.result,
          ),
        { concurrency: 2 },
      );
      const homes = groups.flatMap((group) => (Result.isSuccess(group) ? group.success : []));
      // Without a known home every link is asked, and a refusal there only means
      // that machine is not the home. Silence never means that.
      const failure = groups
        .flatMap((group) => (Result.isFailure(group) ? [group.failure] : []))
        .find((error) => homeId || error.kind !== "refused");
      return { homes, ...(failure ? { unchecked: failure } : {}) };
    });

  const placementHomeOf = (sender: OrchestrationThreadShell) =>
    Effect.gen(function* () {
      const markers = yield* snapshots.getHandoffActivities(sender.id);
      const held = markers.find((marker) => marker.kind === "agent.handoff.held");
      if (held) return held.payload as { machineId: string; projectId: ProjectId };
      const messages = yield* messageRows.listByThreadId({ threadId: sender.id, users: "first" });
      const first = messages.find((message) => message.role === "user");
      if (first?.source?.kind !== "agent") return null;
      if (first.source.placementHome) return first.source.placementHome;
      // Older remote create prompts predate the structured home identity.
      return first.text.startsWith("You are running on ") &&
        first.text.includes("This machine has its own copy of the Project folder:")
        ? { machineId: null, projectId: null }
        : null;
    }).pipe(Effect.mapError((cause) => new ThreadSendFailedError({ cause })));

  /** What to add when a message cannot go out, but a restart cut off an earlier one like it. */
  const earlierCopy = (sender: ThreadId, message: string) =>
    Effect.gen(function* () {
      for (const row of sql ? yield* sendRows(sql).pipe(Effect.orElseSucceed(() => [])) : []) {
        if (row.cutAt === null || row.messageId === null || row.senderId !== sender) continue;
        const { senderId, targetId, turnId, digest } = row;
        if (digest === (yield* instructionDigest([senderId, targetId, turnId, message.trim()])))
          return " An earlier message with the same words may have arrived before a restart. You are told once that is known.";
      }
      return "";
    });

  /** Keeps `outgoing`, what the caller is about to send, on record while a home is asked. */
  const findPeerScope = Effect.fn("ThreadsToolkit.requirePeerScope")(function* (outgoing?: {
    readonly to: string;
    readonly message: string;
  }) {
    const invocation = yield* McpInvocationContext.McpInvocationContext;
    const sender = Option.getOrUndefined(
      yield* snapshots
        .getThreadShellById(invocation.threadId)
        .pipe(Effect.mapError((cause) => new ThreadSendFailedError({ cause }))),
    );
    if (sender === undefined || sender.archivedAt !== null || sender.settledAt !== null)
      return yield* new PeerMessagingUnavailableError({});
    const project = Option.getOrUndefined(
      yield* snapshots
        .getProjectShellById(sender.projectId)
        .pipe(Effect.mapError((cause) => new ThreadSendFailedError({ cause }))),
    );
    if (!project || project.assistant?.archivedAt != null)
      return yield* new PeerMessagingUnavailableError({});
    const placed = yield* placementHomeOf(sender);
    const asked =
      placed && outgoing
        ? yield* trackUnresolved(sender, outgoing.to, outgoing.message)
        : undefined;
    // Resolve once for this operation. Only list discovery can fall back to
    // the original home. Never replay a send on an ambiguous response.
    let homes: readonly HomePeer[] = [];
    let unchecked: ReachError | undefined;
    if (placed?.machineId && placed.projectId && Option.isSome(workerSql)) {
      const [direct] = yield* workerSql.value<DirectHome>`
        SELECT origin, home, destination, target, move_id FROM worker_return_routes
        WHERE thread_id=${sender.id} AND worker_project=${sender.projectId}
          AND origin=${placed.machineId} AND home=${placed.projectId}`.pipe(
        Effect.mapError((cause) => new ThreadSendFailedError({ cause })),
      );
      if (direct) ({ homes, unchecked } = yield* homePeers(sender, direct.destination, direct));
    }
    if (!homes.length && placed) {
      const original = yield* homePeers(sender, placed.machineId);
      homes = original.homes;
      unchecked = original.unchecked ?? unchecked;
    }
    const scope = peerScopeOf(sender, project);
    if (homes.length > 0 || placed || scope === null) {
      const coordinator = homes.find((item) => item.peer.role === "coordinator");
      if (!coordinator && unchecked)
        return yield* new PeerMessagingUnavailableError({
          detail: `Control Plane could not check this agent's Project with ${unchecked.machineLabel}, so nothing was sent. ${unchecked.detail} Try again once that machine answers.${outgoing ? yield* earlierCopy(sender.id, outgoing.message) : ""}`,
        });
      if (!coordinator || homes.some((item) => item.machine.id !== coordinator.machine.id))
        return yield* new PeerMessagingUnavailableError({});
      return {
        scope: { sender, project, coordinatorId: coordinator.peer.threadId, homeOnly: true },
        homes,
        asked,
        environmentId: invocation.environmentId,
      };
    }
    return { scope, homes, asked, environmentId: invocation.environmentId };
  });
  const requirePeerScope = () => findPeerScope().pipe(Effect.scoped);

  const roleOf = (scope: PeerScope, thread: OrchestrationThreadShell): AgentPeerRole =>
    thread.id === scope.coordinatorId
      ? "coordinator"
      : isStandingAgent(scope.project, thread)
        ? "standing"
        : "agent";

  /** Threads in the Project that can take a message: not archived, not settled. */
  const activeLocalThreads = (scope: PeerScope) =>
    snapshots.getShellSnapshot().pipe(
      Effect.mapError((cause) => new ThreadSendFailedError({ cause })),
      Effect.map((snapshot) =>
        snapshot.threads.filter(
          (thread) =>
            scope.project.assistant != null &&
            thread.projectId === scope.project.id &&
            thread.archivedAt === null &&
            thread.settledAt === null,
        ),
      ),
    );

  /**
   * A threadId or exact title within the sender's Project. An id from another
   * Project reads as not found, so no Project learns of another's threads.
   */
  const resolvePeer = Effect.fn("ThreadsToolkit.resolvePeer")(function* (
    scope: PeerScope,
    to: string,
    homeTargets: ReadonlyArray<HomePeer>,
  ) {
    const ref = to.trim();
    if (scope.homeOnly) {
      const exact = homeTargets.find(({ peer }) => peer.threadId === ref);
      if (exact) return exact;
      const matches = homeTargets.filter(
        ({ peer }) => peer.title.localeCompare(ref, undefined, { sensitivity: "accent" }) === 0,
      );
      if (matches.length === 1) return matches[0]!;
      if (matches.length > 1) return yield* new PeerAmbiguousError({ to: ref });
      return yield* new PeerNotFoundError({ to: ref });
    }
    const local = yield* activeLocalThreads(scope);
    const remotes = (yield* remote.find({ projectId: scope.project.id, ref })).filter(
      (record) => record.homeProjectId === scope.project.id && isOpenRemote(record),
    );
    const homes = homeTargets.filter(
      ({ peer }) =>
        !local.some((t) => t.id === peer.threadId) &&
        !remotes.some((r) => r.threadId === peer.threadId),
    );
    const homeId = homes.find((item) => item.peer.threadId === ref);
    if (homeId) return homeId;
    const byId = local.find((thread) => thread.id === ref);
    const target: PeerTarget | undefined =
      byId !== undefined
        ? { kind: "local", thread: byId }
        : remotes.find((record) => record.threadId === ref) !== undefined
          ? { kind: "remote", record: remotes.find((record) => record.threadId === ref)! }
          : undefined;
    if (target !== undefined) return target;
    const titled = [
      ...homes.filter(
        ({ peer }) => peer.title.localeCompare(ref, undefined, { sensitivity: "accent" }) === 0,
      ),
      ...local
        .filter(
          (thread) => thread.title.localeCompare(ref, undefined, { sensitivity: "accent" }) === 0,
        )
        .map((thread): PeerTarget => ({ kind: "local", thread })),
      ...remotes.map((record): PeerTarget => ({ kind: "remote", record })),
    ];
    if (titled.length === 0) return yield* new PeerNotFoundError({ to: ref });
    if (titled.length > 1) return yield* new PeerAmbiguousError({ to: ref });
    return titled[0]!;
  });

  /** Who `to` is, for a message that is about to go there. `asked` keeps it until it does. */
  const findRecipient = (to: string, message: string) =>
    Effect.gen(function* () {
      const { scope, homes, asked } = yield* withSendDeadline(
        findPeerScope({ to, message }),
        FIND_BUDGET_MS,
      );
      return { scope, asked, target: yield* resolvePeer(scope, to, homes) };
    });

  /** The heads-up in the coordinator's thread. It never starts a turn. */
  const notifyCoordinator = (
    scope: PeerScope,
    input: {
      readonly id: string;
      readonly toId: string;
      readonly toTitle: string;
      readonly message: string;
    },
    createdAt: string,
  ) =>
    engine
      .dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(agentPeerFyiId(input.id)),
        threadId: scope.coordinatorId,
        activity: {
          id: EventId.make(agentPeerFyiId(input.id)),
          tone: "info",
          kind: AGENT_PEER_FYI_KIND,
          summary: peerFyiSummary(scope.sender.title, input.toTitle),
          payload: {
            detail: peerFyiPreview(input.message),
            fromThreadId: scope.sender.id,
            toThreadId: input.toId,
          },
          turnId: null,
          createdAt,
        },
        createdAt,
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("peer message heads-up not recorded", {
                coordinatorThreadId: scope.coordinatorId,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(false)),
        ),
      );

  const answerRefused = (detail: string) =>
    new ThreadSendFailedError({ detail, cause: new Error(detail) });
  const alreadyAnswered = (title: string, earlier: string) =>
    answerRefused(
      `You already answered this message from "${title}", and each message gets one answer. Nothing was sent now. Your earlier answer was accepted: "${peerFyiPreview(earlier)}"`,
    );
  const unconfirmedAnswer = (title: string, earlier: string) =>
    answerRefused(
      `Your earlier answer to "${title}" may have arrived, and that is not confirmed yet. Nothing was sent now. To confirm it, send exactly this text again:\n\n${earlier}`,
    );
  // The home reads a message without the space around it.
  const sameAnswer = (left: string, right: string) => left.trim() === right.trim();

  /**
   * The one answer a turn may give to another agent's message. `sent` finds the
   * current attempt already sent: the same text is a duplicate, any other text is
   * refused. `record` shows it in the sender's thread and outlives the recipient's
   * window. Only its home knows the attempts at a linked agent (`target.kind` "home").
   * Every attempt keeps one id until it is proven unsent, so a linked send first
   * claims its text with `trying`: until its outcome is known, no other text goes out.
   * `sent` holds only text its home accepted.
   */
  const peerAnswerOf = Effect.fnUntraced(function* (
    sender: OrchestrationThreadShell,
    target: PeerTarget,
    reply: Reply,
  ) {
    if (!("peerAnswer" in reply) || !reply.peerAnswer) return null;
    const { question, text } = reply.peerAnswer;
    const to =
      target.kind === "home"
        ? { id: target.peer.threadId, title: target.peer.title }
        : target.kind === "local"
          ? { id: target.thread.id, title: target.thread.title }
          : { id: ThreadId.make(target.record.threadId), title: target.record.title };
    const attempt =
      sql && target.kind !== "home"
        ? yield* toSendFailure(
            peerAnswerAttempt(
              sql,
              to.id,
              sender.id,
              question,
              target.kind === "remote" ? target.record : undefined,
            ),
          )
        : 0;
    const recordId = `cp-peer-answered:${peerAnswerId(to.id, sender.id, question)}`;
    const id = peerAnswerId(to.id, sender.id, question, attempt);
    const readState = Effect.gen(function* () {
      const [row] = sql
        ? yield* toSendFailure(sql<{
            text: string | null;
            attempt: number | null;
            trying: string | null;
            tryingAttempt: number | null;
            changes: number;
          }>`
            SELECT json_extract(payload_json,'$.sent') AS text,
              json_extract(payload_json,'$.attempt') AS attempt,
              json_extract(payload_json,'$.trying') AS trying,
              json_extract(payload_json,'$.tryingAttempt') AS "tryingAttempt",
              json_extract(payload_json,'$.changes') AS changes
            FROM projection_thread_activities WHERE activity_id=${recordId}`)
        : [];
      const sent =
        row && row.text !== null && row.attempt !== null
          ? { text: row.text, attempt: row.attempt }
          : undefined;
      // Accepted once, then given up: its outcome is unknown again.
      if (
        sql &&
        target.kind === "remote" &&
        sent &&
        sent.attempt >= attempt &&
        !heldPeerAnswer(target.record, id) &&
        (yield* toSendFailure(gaveUpPeerAnswer(sql, to.id, id)))
      )
        return { sent: undefined, trying: sent.text, changes: row?.changes ?? 0 };
      return {
        sent,
        // A later attempt means the claimed one is proven unsent.
        trying: row && row.trying !== null && row.tryingAttempt === attempt ? row.trying : null,
        changes: row?.changes ?? 0,
      };
    });
    const { sent: prior, trying: unconfirmed, changes } = yield* readState;
    const writeState = (
      command: string,
      summary: string,
      state: {
        readonly detail: string;
        readonly sent?: { readonly text: string; readonly attempt: number } | undefined;
        readonly trying?: string;
        readonly changes: number;
      },
    ) =>
      Effect.gen(function* () {
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        yield* toSendFailure(
          engine.dispatch({
            type: "thread.activity.append",
            threadId: sender.id,
            commandId: CommandId.make(`${recordId}:${command}`),
            activity: {
              // One row for the answer, one command for each change to it.
              id: EventId.make(recordId),
              kind: "agent-peer.answered",
              tone: "info",
              summary,
              payload: {
                detail: state.detail,
                question,
                target: to.id,
                sent: state.sent?.text ?? null,
                attempt: state.sent?.attempt ?? null,
                trying: state.trying ?? null,
                tryingAttempt: state.trying === undefined ? null : attempt,
                changes: state.changes,
              },
              turnId: sender.session?.activeTurnId ?? null,
              createdAt,
            },
            createdAt,
          }),
        );
      });
    const repeated = (queued: boolean) =>
      ({
        threadId: to.id,
        title: to.title,
        queued,
        duplicate: true,
        answer: true,
        coordinatorNotified: false,
        machine:
          target.kind === "home"
            ? (target.peer.machine ?? target.machine.label)
            : target.kind === "remote"
              ? target.record.machineLabel
              : null,
      }) satisfies AgentMessageResult;
    /** `message` against the text on record for the attempt that was sent. */
    const duplicate = (message: string) =>
      prior && sameAnswer(prior.text, message)
        ? Effect.succeed(repeated(false))
        : alreadyAnswered(to.title, prior?.text ?? "");
    return {
      id,
      title: to.title,
      question,
      text,
      recorded: prior,
      /** An earlier try of this same answer has an unknown outcome. */
      retry: unconfirmed !== null,
      duplicate,
      repeated,
      /**
       * Before a linked send. The first of two calls at once wins the text. Gives
       * the text of an unconfirmed try when `message` differs from it: then
       * nothing may be sent, only looked up.
       */
      claim: (message: string) =>
        Effect.gen(function* () {
          if (!sql) return null;
          if (unconfirmed === null)
            yield* writeState(`try:${attempt}:${changes}`, `Answering "${to.title}"`, {
              detail: message,
              sent: prior,
              trying: message,
              changes,
            });
          const current = yield* readState;
          if (current.trying !== null)
            return sameAnswer(current.trying, message) ? null : current.trying;
          // Another call finished in between.
          if (!current.sent)
            return yield* answerRefused(
              `Another call with your answer to "${to.title}" was just refused. Nothing was sent now. Send your answer again.`,
            );
          return sameAnswer(current.sent.text, message)
            ? null
            : yield* alreadyAnswered(to.title, current.sent.text);
        }),
      /** After a linked send that is proven not to have gone out: any text may follow. */
      release: Effect.gen(function* () {
        const current = yield* readState;
        if (current.trying === null) return;
        yield* writeState(
          `unsent:${attempt}:${current.changes}`,
          current.sent ? `Answered "${to.title}"` : `Answer to "${to.title}" was not sent`,
          {
            detail: current.sent?.text ?? current.trying,
            sent: current.sent,
            changes: current.changes + 1,
          },
        );
      }),
      sent: (message: string) =>
        prior && prior.attempt >= attempt ? duplicate(message) : Effect.succeed(null),
      record: (message: string, sentAttempt = attempt) =>
        writeState(`sent:${sentAttempt}:${changes}`, `Answered "${to.title}"`, {
          detail: message,
          sent: { text: message, attempt: sentAttempt },
          changes: changes + 1,
        }),
    };
  });

  const deliverPeer = Effect.fn("ThreadsToolkit.deliverPeer")(function* (
    scope: PeerScope,
    target: PeerTarget,
    message: string,
    notify: boolean,
    claimed: Extract<Reply, { claim: unknown }> | undefined,
    mine: Instruction | undefined,
    spoken: Spoken | undefined,
    open: OpenSend,
    /** Wraps the delivery itself, so its caller knows whether the message may have left. */
    leaving: <A, E extends object, R>(
      delivery: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | ThreadSendFailedError, R>,
  ) {
    const { sender, coordinatorId } = scope;
    const said = message;
    if (target.kind === "home") {
      const reply = yield* resolveReply(sender, target.peer.threadId, target.peer.title, {
        peer: target,
        // Without a record of its own this repeats words to an agent the sender did not
        // create. The rules for one answer per question decide about that, not the words.
        said: spoken && said,
        spoken,
      });
      if (reply.completedAnswer) {
        const manager = sql && (yield* verifiedRemoteManager(sql, sender.id));
        if (!manager) {
          if (reply.revision) yield* releaseRevision(sender.id, reply.revision);
          return yield* followUpDenied();
        }
        const sent = yield* callManagerHome(
          reach,
          sender,
          manager,
          {
            op: "send",
            input: {
              threadId: target.peer.threadId,
              ...(yield* instructionOrigin(sender)),
              message: assignmentAnswer(message),
              adoptedMessageId: reply.parent ?? UNBOUND_ANSWER,
              ...(reply.revision?.retry ? { retryId: reply.revision.id } : {}),
              replyPath: reply.route.replyPath ?? [sender.id],
            },
          },
          ThreadSendResult,
          leavingThrough(open),
        ).pipe(
          leaving,
          Effect.tapError((error) => releaseUnsent(sender.id, reply, error)),
          Effect.mapError((cause) => new ThreadSendFailedError({ cause, detail: cause.message })),
        );
        return {
          threadId: sent.threadId,
          title: sent.threadTitle,
          queued: sent.queued,
          duplicate: false,
          coordinatorNotified: false,
          machine: target.machine.label,
          deliveredAs: "answer",
        } satisfies AgentMessageResult;
      }
      const answer = yield* peerAnswerOf(sender, target, reply);
      if (answer && !target.answers) {
        const detail = `${target.machine.label} runs an older Control Plane that cannot deliver answers between agents. Nothing was sent. Update Control Plane on ${target.machine.label}.`;
        return yield* new ThreadSendFailedError({ detail, cause: new Error(detail) });
      }
      const outstanding = answer && (yield* answer.claim(message));
      const { attempt, arrived, unconfirmed, ...result } = yield* homeCall(
        target.machine,
        sender,
        {
          // An older home cannot read this action, so it can never take an
          // answer for an ordinary message.
          ...(answer
            ? {
                action: "answer",
                answerTo: answer.question,
                question: answer.text,
                ...(answer.recorded
                  ? {
                      recorded: answer.recorded.attempt,
                      ...(sameAnswer(answer.recorded.text, message) ? { repeats: true } : {}),
                    }
                  : {}),
                ...(answer.retry ? { retry: true } : {}),
                ...(outstanding === null ? {} : { check: true }),
              }
            : { action: "message" }),
          thread: target.peer.threadId,
          message,
          notify,
          ...reply.route,
        },
        Schema.Struct({
          ...AgentMessageResult.fields,
          attempt: Schema.optionalKey(Schema.Number),
          arrived: Schema.optionalKey(Schema.String),
          unconfirmed: Schema.optionalKey(Schema.Boolean),
        }),
        target.direct,
        leavingThrough(open),
      ).pipe(
        leaving,
        Effect.tapError((error) =>
          answer && outstanding === null && !answer.retry && provenUnsent(error)
            ? answer.release
            : Effect.void,
        ),
        Effect.mapError((cause) =>
          answer && outstanding !== null
            ? unconfirmedAnswer(answer.title, outstanding)
            : new ThreadSendFailedError({
                cause,
                detail:
                  answer?.retry && provenUnsent(cause)
                    ? unconfirmedAnswerDetail(cause.detail ?? cause.message)
                    : cause.detail,
              }),
        ),
      );
      if (answer) {
        if (arrived !== undefined) {
          yield* answer.record(arrived, attempt);
          return sameAnswer(arrived, message)
            ? answer.repeated(result.queued)
            : yield* alreadyAnswered(answer.title, arrived);
        }
        if (unconfirmed) {
          if (outstanding === null) yield* answer.release;
          return yield* unconfirmedAnswer(
            answer.title,
            outstanding ?? answer.recorded?.text ?? message,
          );
        }
        if (result.duplicate && answer.recorded && answer.recorded.attempt >= (attempt ?? 0)) {
          yield* answer.release;
          return yield* answer.duplicate(message);
        }
        yield* answer.record(message, attempt);
      }
      return {
        ...result,
        ...(answer ? { answer: true } : {}),
        machine: result.machine ?? target.machine.label,
        ...(result.duplicate
          ? {}
          : { deliveredAs: answer ? ("answer" as const) : ("message" as const) }),
      };
    }
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const toId = target.kind === "local" ? target.thread.id : ThreadId.make(target.record.threadId);
    if (toId === sender.id) return yield* new ThreadSendSelfError({});
    const shouldNotify = notify && sender.id !== coordinatorId && toId !== coordinatorId;
    const header = {
      senderTitle: sender.title,
      senderThreadId: sender.id,
      senderIsCoordinator: sender.id === coordinatorId,
      message,
    };

    if (target.kind === "remote") {
      const { record } = target;
      // A linked machine cannot call back into this one, so its reply comes back as a result.
      const receiptId = yield* randomUuid;
      const reply =
        claimed ??
        (yield* resolveReply(sender, toId, record.title, { peer: target, said, spoken, mine }));
      const answer = yield* peerAnswerOf(sender, target, reply);
      const held = answer && heldPeerAnswer(record, answer.id);
      if (held?.state === "dropping")
        return yield* answerRefused(droppingAnswerDetail(record.title));
      const prior = answer && (yield* answer.sent(message));
      if (prior) return prior;
      // Peer budgets deduplicate identical text. Distinct questions can
      // legitimately have the same answer, including after a restart.
      const text = answer
        ? formatPeerAnswer({ ...header, question: answer.text })
        : formatPeerMessage({
            ...header,
            resultReturns: true,
            ...(record.manager && reply.claim
              ? { message: `Answer to ${reply.route.requiredAnswer.question}:\n${message}` }
              : {}),
          });
      if (answer) {
        const outstanding = yield* answer.claim(message);
        // It already arrived or waits, whatever happened to the recipient since.
        if (held) {
          yield* answer.record(held.text);
          return sameAnswer(held.text, message)
            ? answer.repeated(held.state === "waiting")
            : yield* alreadyAnswered(record.title, held.text);
        }
        if (outstanding !== null) return yield* unconfirmedAnswer(record.title, outstanding);
      }
      const { queued, duplicate, messageId } = yield* pastCancel(
        sender,
        record,
        message,
        open,
        remote
          .send(record, {
            leaving: open.leaving,
            ...reply.route,
            text: reply.completedAnswer ? assignmentAnswer(text) : text,
            sender: { id: sender.id, title: sender.title },
            // Nothing comes back from the turn that reads an answer.
            replyTo: answer ? null : sender.id,
            ...(answer ? { receiptId: answer.id } : {}),
            runtimeMode: record.runtimeMode,
            // Only cp_thread_send supplies an already claimed manager answer.
            // The guarded reply uses a normal assignment id on old receivers too.
            ...(claimed || reply.reservation
              ? {}
              : { peer: true, peerMessageLimits: scope.project.assistant?.peerMessageLimits }),
            // Only a caller identity keys duplicates. A generated id would make an
            // identical retry look like a new handoff, so those match by text.
            ...(reply.reservation && !claimed
              ? { receiptId: claimedAnswerReceipt(reply.reservation.key) }
              : record.manager && reply.completedAnswer
                ? attemptId(reply)
                : {}),
          })
          .pipe(
            leaving,
            // Only a matched rejected turn receipt or a cached pre-dispatch
            // refusal proves nonacceptance. Never reopen on transport failure.
            Effect.tapError((error) => {
              if (!("claim" in reply)) return releaseUnsent(sender.id, reply, error);
              if (!provenUnsent(error)) return Effect.void;
              // The same receipt releases both claims, including across a restart.
              const id = reply.reservation
                ? "cp-instruction-refused:" + reply.reservation.key
                : `cp-clarification-refused:${reply.claim.id}`;
              return toSendFailure(
                engine.dispatch({
                  type: "thread.activity.append",
                  threadId: sender.id,
                  commandId: CommandId.make(id),
                  activity: {
                    id: EventId.make(id),
                    kind: "agent-reply.clarification-refused",
                    tone: "info",
                    summary: "Worker clarification was refused before delivery",
                    payload: { target: toId, ...reply.route.requiredAnswer },
                    turnId: reply.claim.turnId,
                    createdAt,
                  },
                  createdAt,
                }),
              );
            }),
            Effect.catch((cause) =>
              Effect.gen(function* () {
                let detail = cause.detail ?? cause.message;
                if (answer) {
                  const latest = Option.getOrUndefined(
                    yield* toSendFailure(remote.get(record.threadId)),
                  );
                  // Not at the home, so this try saved and sent nothing.
                  if (latest && !heldPeerAnswer(latest, answer.id)) {
                    detail = answer.retry
                      ? unconfirmedAnswerDetail(detail)
                      : refusedAnswerDetail(detail);
                    if (!answer.retry) yield* answer.release;
                  }
                }
                return yield* new ThreadSendFailedError({ cause, detail });
              }),
            ),
          ),
      );
      if (claimed?.reservation && !queued && !duplicate) {
        // Completion clears the linked assignment. Keep the acknowledgement
        // with the coordinator question so later instructions survive that change.
        const id = "cp-confirmed:" + answerClaim(toId, claimed.route.requiredAnswer.question);
        yield* toSendFailure(
          engine.dispatch({
            type: "thread.activity.append",
            threadId: sender.id,
            commandId: CommandId.make(id),
            createdAt,
            activity: {
              id: EventId.make(id),
              kind: "agent-reply.clarification-confirmed",
              tone: "info",
              summary: "Linked manager received the answer",
              payload: {
                target: toId,
                claim: claimed.reservation.key,
                ...claimed.route.requiredAnswer,
              },
              turnId: claimed.claim.turnId,
              createdAt,
            },
          }),
        );
      }
      if (answer) yield* answer.record(message);
      const coordinatorNotified =
        shouldNotify && !duplicate
          ? yield* notifyCoordinator(
              scope,
              {
                id: messageId ?? receiptId,
                toId: record.threadId,
                toTitle: `${record.title} (on ${record.machineLabel})`,
                message,
              },
              createdAt,
            )
          : false;
      return {
        threadId: toId,
        title: record.title,
        queued,
        duplicate: duplicate ?? false,
        ...(answer ? { answer: true } : {}),
        coordinatorNotified,
        machine: record.machineLabel,
        ...(duplicate ? {} : { deliveredAs: deliveredAs(reply, false) }),
      } satisfies AgentMessageResult;
    }

    const recipient = target.thread;
    const reply = yield* resolveReply(sender, toId, recipient.title, {
      peer: target,
      outgoing: message,
      said,
      spoken,
      mine,
    });
    const answer = yield* peerAnswerOf(sender, target, reply);
    const prior = answer && (yield* answer.sent(message));
    if (prior) return prior;
    const text = answer
      ? formatPeerAnswer({ ...header, question: answer.text })
      : formatPeerMessage({
          ...header,
          resultReturns: false,
          ...(reply.completedAnswer ? { message: assignmentAnswer(message) } : {}),
        });
    // The claim of an ordinary answer already bounds it. Its ids carry that claim.
    const claim = reply.reservation?.key;
    const history = yield* messageRows
      .listByThreadId({ threadId: recipient.id, users: "all" })
      .pipe(Effect.mapError((cause) => new ThreadSendFailedError({ cause })));
    const decision = claim
      ? ({ kind: "send" } as const)
      : decidePeerBudget({
          limits: scope.project.assistant?.peerMessageLimits,
          window: peerWindow(
            history.map((row) => ({
              messageId: row.messageId,
              role: row.role,
              text: row.text,
              senderThreadId: row.source?.threadId ?? null,
              delivered: row.turnId !== null,
            })),
          ),
          senderThreadId: sender.id,
          text,
          messageId: answer?.id,
        });
    const delivered = answer && history.find((row) => row.messageId === answer.id);
    if (delivered && delivered.text !== text)
      return yield* alreadyAnswered(recipient.title, peerAnswerBody(delivered.text));
    const result = (queued: boolean, duplicate: boolean, coordinatorNotified: boolean) =>
      ({
        threadId: recipient.id,
        title: recipient.title,
        queued,
        duplicate,
        ...(answer ? { answer: true } : {}),
        coordinatorNotified,
        machine: null,
        ...(duplicate ? {} : { deliveredAs: deliveredAs(reply, false) }),
      }) satisfies AgentMessageResult;
    if (delivered) {
      yield* answer.record(message);
      return result(false, true, false);
    }
    switch (decision.kind) {
      case "duplicate":
        return result(false, true, false);
      case "pair-exhausted":
      case "recipient-exhausted":
        if (reply.revision) yield* releaseRevision(sender.id, reply.revision);
        return yield* new PeerBudgetExhaustedError({
          to: recipient.title,
          limit: decision.limit,
          perSender: decision.kind === "pair-exhausted",
        });
      case "send":
        break;
    }
    const pendingStart = yield* turns
      .getPendingTurnStartByThreadId({ threadId: recipient.id })
      .pipe(Effect.mapError((cause) => new ThreadSendFailedError({ cause })));
    const idle =
      isDeliveryIdle(recipient.session, Option.getOrNull(pendingStart), createdAt) &&
      !awaitsUser(scope.project, recipient);
    const claimedCommand = claim && claimedCommandId(claim, true);
    const id = !claim
      ? (answer?.id ??
        agentPeerMessageId(recipient.id, sender.id, reply.peerAnswerId ?? (yield* randomUuid)))
      : idle
        ? claimedMessageId(recipient.id, claim)
        : agentSendId(recipient.id, `managed-v2:${claimedCommand}`);
    const source: OrchestrationAgentMessageSource = {
      kind: "agent",
      threadId: sender.id,
      ...reply.route,
      ...(sender.title.trim().length > 0 ? { threadTitle: sender.title } : {}),
    };
    yield* toSendFailure(open.leaving(id));
    yield* toSendFailure(
      // An answer always takes the held path: one command id, so two calls at
      // once cannot both deliver.
      (idle && !answer
        ? engine.dispatch(
            {
              type: "thread.turn.start",
              commandId: CommandId.make(claimedCommand ?? agentDeliveryStartId(id)),
              threadId: recipient.id,
              message: {
                messageId: MessageId.make(id),
                role: "user",
                text,
                attachments: [],
                source,
              },
              runtimeMode: recipient.runtimeMode,
              interactionMode: recipient.interactionMode,
              createdAt,
            },
            { localAgentSender: sender.id },
          )
        : // Held: the AgentCompletionReactor starts it once the recipient is idle.
          engine.dispatch(
            {
              type: "thread.message.user.append",
              commandId: CommandId.make(claimedCommand ?? id),
              threadId: recipient.id,
              message: { messageId: MessageId.make(id), text, attachments: [], source },
              createdAt,
            },
            { localAgentSender: sender.id },
          )
      ).pipe(
        leaving,
        Effect.tapError((error) => releaseUnsent(sender.id, reply, error)),
      ),
    ).pipe(
      Effect.mapError((error) => {
        if (!answer || !isOrchestrationCommandRejection(Cause.squash(error.cause as never)))
          return error;
        const detail = refusedAnswerDetail(
          `"${recipient.title}" was settled or closed, or reached its message limit, before it took this answer.`,
        );
        return new ThreadSendFailedError({ detail, cause: error.cause });
      }),
    );
    if (answer) {
      const stored = Option.getOrUndefined(
        yield* toSendFailure(messageRows.getByMessageId({ messageId: MessageId.make(id) })),
      );
      if (stored?.text !== text)
        return yield* stored
          ? alreadyAnswered(recipient.title, peerAnswerBody(stored.text))
          : unconfirmedAnswer(recipient.title, message);
      yield* answer.record(message);
    }
    const coordinatorNotified = shouldNotify
      ? yield* notifyCoordinator(
          scope,
          { id, toId: recipient.id, toTitle: recipient.title, message },
          createdAt,
        )
      : false;
    return result(!idle, false, coordinatorNotified);
  });

  /**
   * Sends a peer message. It is not a request (no replyTo), so no result is
   * owed; the recipient keeps its own runtime mode, so a peer cannot widen it.
   */
  const sendPeer = Effect.fn("ThreadsToolkit.sendPeer")(function* (
    scope: PeerScope,
    target: PeerTarget,
    message: string,
    notify: boolean,
    /** From cp_thread_send, which already keeps this send on record. */
    prepared?: { readonly reply: Extract<Reply, { claim: unknown }>; readonly open: OpenSend },
    /** From `findRecipient`. */
    asked?: OpenSend,
  ) {
    const { sender } = scope;
    const claimed = prepared?.reply;
    const agent =
      target.kind === "local"
        ? {
            id: target.thread.id,
            title: target.thread.title,
            creator: yield* toSendFailure(lineage.creatorOf(target.thread.id)),
          }
        : target.kind === "remote"
          ? {
              id: ThreadId.make(target.record.threadId),
              title: target.record.title,
              manager: target.record.manager,
              creator: target.record.creatorThreadId,
            }
          : undefined;
    const mine = agent && ownWords(scope, agent, agent.creator, message);
    const recipient =
      agent ??
      (target.kind === "home" ? { id: target.peer.threadId, title: target.peer.title } : undefined);
    const open =
      prepared?.open ??
      (recipient
        ? yield* trackSend(sender, recipient, message, {
            holdsRepeats: true,
            ...(asked && { asked }),
          })
        : untrackedSend);
    if (open.waits && target.kind === "remote")
      return {
        threadId: ThreadId.make(target.record.threadId),
        title: target.record.title,
        queued: true,
        duplicate: true,
        coordinatorNotified: false,
        machine: target.record.machineLabel,
      };
    const placed =
      target.kind === "home" && sql ? yield* verifiedRemoteManager(sql, sender.id) : undefined;
    const spoken = claimed
      ? undefined
      : mine?.by === "manager" && agent
        ? yield* speak(sender, agent.id, message, Effect.succeed(true))
        : placed && target.kind === "home"
          ? yield* speak(
              sender,
              target.peer.threadId,
              message,
              createdByPlaced(sender, target.peer.threadId),
            )
          : undefined;
    let left = false;
    return yield* deliverPeer(
      scope,
      target,
      message,
      notify,
      claimed,
      mine,
      spoken,
      open,
      (delivery) =>
        Effect.suspend(() => {
          left = true;
          return delivery;
        }).pipe(
          // Here, not below: a cancelled tool call no longer waits for the outcome.
          Effect.tapError((error) =>
            spoken && provenUnsent(error) ? releaseRevision(sender.id, spoken) : Effect.void,
          ),
        ),
    ).pipe(
      Effect.tapError(() => (spoken && !left ? releaseRevision(sender.id, spoken) : Effect.void)),
    );
  }, Effect.scoped);

  /** A first message no turn has adopted yet reads as starting. */
  const peerPhase = (
    scope: PeerScope,
    environmentId: McpInvocationContext.McpInvocationScope["environmentId"],
    thread: OrchestrationThreadShell,
    now: string,
  ): AgentPhase => {
    const phase = projectThreadAwareness({ environmentId, project: scope.project, thread })?.phase;
    const busy =
      phase === "starting" ||
      phase === "running" ||
      phase === "waiting_for_approval" ||
      phase === "waiting_for_input";
    if (!busy && threadHasQueuedTurnStart(thread, now)) return "starting";
    return phase ?? "idle";
  };

  /**
   * A thread on a linked machine, when none here matched. The user's Assistant
   * reaches any thread there; anyone else reaches only the user's Assistant
   * (threadTitle "Assistant" or its thread id). None when nothing matched.
   */
  const sendAcrossMachines = Effect.fn("ThreadsToolkit.sendAcrossMachines")(function* (
    input: ThreadSendInput,
    sender: OrchestrationThreadShell,
  ) {
    const ref = (input.threadId ?? input.threadTitle ?? "").trim();
    if (ref.length === 0) return Option.none<ThreadSendResult>();
    const callerRef = { threadId: sender.id as string, threadTitle: sender.title };
    const home = Option.getOrUndefined(
      yield* snapshots
        .getProjectShellById(sender.projectId)
        .pipe(Effect.mapError((cause) => new ThreadSendFailedError({ cause }))),
    );
    const failed = (error: ReachError) =>
      new ThreadSendFailedError({ cause: error, detail: error.detail });
    /** Nothing matched, but a machine that might have it did not answer: say so. */
    const unanswered = (machines: ReadonlyArray<ReachMachine>, what: string) =>
      Effect.gen(function* () {
        if (machines.length === 0) return Option.none<ThreadSendResult>();
        const details = yield* Effect.forEach(machines, (machine) =>
          reach
            .healthOf(machine.id)
            .pipe(
              Effect.map((health) =>
                health.status === "connected"
                  ? `${machine.label} did not answer in time`
                  : health.lastSeenAt === null
                    ? `${machine.label} is offline`
                    : `${machine.label} is offline, last seen ${health.lastSeenAt}`,
              ),
            ),
        );
        return yield* new ThreadSendFailedError({
          cause: new Error("unanswered"),
          detail: `No ${what} here, and ${details.join("; ")}, so it may be there. Nothing was sent; try again when it answers.`,
        });
      });
    const send = (machine: ReachMachine, threadId: string) =>
      Effect.gen(function* () {
        const path = yield* replyRoute(
          sender,
          ThreadId.make(threadId),
          input.threadTitle ?? threadId,
        );
        return yield* reach
          .call(
            machine,
            "thread.send",
            { threadId, message: input.message, ...path },
            callerRef,
            ReachSendResult,
          )
          .pipe(
            Effect.mapError(failed),
            Effect.map((sent) =>
              Option.some<ThreadSendResult>({
                threadId: ThreadId.make(sent.threadId),
                threadTitle: `${sent.threadTitle} (on ${machine.label})`,
                queued: sent.queued,
                deliveredAs: "message",
              }),
            ),
          );
      });
    if (home !== undefined && isAssistantChannel(home, sender)) {
      const known = input.threadId === undefined ? Option.none() : yield* reach.locateThread(ref);
      // Overviews are cached and omit some worker threads. Look up the
      // exact ID on the linked peers before making a single write.
      const matches: Array<{ machine: ReachMachine; threadId: string; title: string }> = [];
      const silent: Array<ReachMachine> = [];
      const machines = yield* reach.machines;
      const candidates = Option.isSome(known)
        ? [known.value, ...machines.filter((m) => m.id !== known.value.id)]
        : machines;
      const answers = yield* Effect.forEach(
        candidates,
        (machine) =>
          reach.call(machine, "thread.find", { ref }, callerRef, ReachFindResult).pipe(
            Effect.option,
            Effect.map((found) => ({ machine, found })),
          ),
        { concurrency: 4 },
      ).pipe((find) => withSendDeadline(find, FIND_BUDGET_MS));
      for (const { machine, found } of answers) {
        if (Option.isNone(found)) {
          silent.push(machine);
          continue;
        }
        for (const match of found.value.matches) {
          if (input.threadId === undefined || match.threadId === ref)
            matches.push({ machine, ...match });
        }
      }
      if (matches.length === 0) return yield* unanswered(silent, `thread matched ${ref}`);
      if (matches.length > 1) return yield* new ThreadSendTargetAmbiguousError({ title: ref });
      return yield* send(matches[0]!.machine, matches[0]!.threadId);
    }
    const namesAssistantTitle =
      ref.localeCompare("Assistant", undefined, { sensitivity: "accent" }) === 0;
    const assistant = yield* withSendDeadline(reach.findAssistant, FIND_BUDGET_MS);
    if (Option.isNone(assistant)) {
      if (!namesAssistantTitle) return Option.none<ThreadSendResult>();
      const silent: Array<ReachMachine> = [];
      for (const machine of yield* reach.machines) {
        const health = yield* reach.healthOf(machine.id);
        if (health.status !== "connected" && health.status !== "unknown") silent.push(machine);
      }
      return yield* unanswered(silent, "Assistant");
    }
    const namesAssistant = ref === assistant.value.threadId || namesAssistantTitle;
    if (!namesAssistant) return Option.none<ThreadSendResult>();
    return yield* send(
      { id: assistant.value.machineId, label: assistant.value.machineLabel },
      assistant.value.threadId,
    );
  });

  /**
   * A coordinator that named a thread this machine does not have may mean a
   * Project on a linked one. Only the Assistant may look there, so say what is
   * not possible instead of a bare "no match".
   */
  const refuseLinkedProject = Effect.fn("ThreadsToolkit.refuseLinkedProject")(function* (
    ref: string,
    sender: OrchestrationThreadShell,
  ) {
    const home = Option.getOrUndefined(
      yield* toSendFailure(snapshots.getProjectShellById(sender.projectId)),
    );
    if (
      home?.assistant?.scope === "global" ||
      assistantThreadRole(home, sender.id) !== "coordinator" ||
      (yield* reach.machines).length === 0
    )
      return;
    const detail = `No thread matched ${ref} on this machine. The coordinator of a Project on another machine cannot be asked yet. Nothing was sent.`;
    return yield* new ThreadSendFailedError({ detail, cause: new Error(detail) });
  });

  const toSendFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        const error = Cause.squash(cause);
        return Effect.fail(
          new ThreadSendFailedError({
            cause,
            // Its text is written for the sender: what holds the agent, and what to do.
            ...(isDeferred(error) ? { detail: error.detail } : {}),
          }),
        );
      }),
    );

  const denied = () =>
    new ThreadSendFailedError({
      detail: "No matching approved manager phase",
      cause: new Error("Phase unavailable"),
    });
  const approvedRoute = (sender: OrchestrationThreadShell, input: ThreadSendInput, batch = false) =>
    Effect.gen(function* () {
      if (!phaseDb || !input.threadId || input.threadTitle || (yield* placementHomeOf(sender)))
        return yield* denied();
      const target = Option.getOrNull(
        yield* toSendFailure(snapshots.getThreadShellById(input.threadId)),
      );
      const project = Option.getOrUndefined(
        yield* toSendFailure(snapshots.getProjectShellById(sender.projectId)),
      );
      if (
        batch &&
        !target &&
        project?.assistant &&
        !project.assistant.archivedAt &&
        agentManagerRole(project, sender) === "standing"
      ) {
        const [grant] =
          yield* toSendFailure(phaseDb`SELECT 1 FROM manager_phases WHERE request_id=${input.approvedPhaseId ?? ""} AND linked_grant IS NOT NULL
          AND project_id=${project.id} AND manager_id=${sender.id} AND next_worker_id=${input.threadId} AND action=${input.message}`);
        if (!grant) return yield* denied();
        const source: OrchestrationAgentMessageSource = {
          kind: "agent",
          threadId: sender.id,
          threadTitle: sender.title,
          replyPath: [sender.id],
          replyTo: sender.id,
        };
        return {
          target: { id: input.threadId, pinnedAt: null, title: input.threadId },
          project,
          source,
        };
      }
      if (
        !target ||
        target.id === sender.id ||
        target.projectId !== sender.projectId ||
        !project?.assistant ||
        (target.pinnedAt
          ? project.assistant.coordinatorThreadId !== sender.id
          : agentManagerRole(project, sender) !== "standing") ||
        (yield* placementHomeOf(target))
      )
        return yield* denied();
      const route = yield* toSendFailure(
        routeInProject(sender, target, project, DateTime.formatIso(yield* DateTime.now)),
      );
      if (route?.replyTo !== sender.id) return yield* denied();
      const source: OrchestrationAgentMessageSource = {
        kind: "agent",
        threadId: sender.id,
        threadTitle: sender.title,
        replyPath: [sender.id],
        ...(yield* replyRoute(sender, target.id, target.title, { intent: "bind" })),
        replyTo: sender.id,
      };
      return { target, project, source };
    });

  return ThreadsToolkit.of({
    cp_agent_submit_backlog: ({ assignments }) =>
      Effect.gen(function* () {
        const invocation = yield* McpInvocationContext.McpInvocationContext;
        const sender = Option.getOrNull(
          yield* toSendFailure(snapshots.getThreadShellById(invocation.threadId)),
        );
        if (!phaseDb || !sender || !assignments.length) return yield* denied();
        const items = new Map(assignments.map((item) => [item.approvedPhaseId, item]));
        if (items.size !== assignments.length) return yield* denied();
        // Only a closed, acyclic set can become ready without another submission.
        const pending = new Set(items.keys());
        while (pending.size) {
          const count = pending.size;
          for (const id of pending)
            if (
              items
                .get(id)!
                .requirements.dependsOn.every((dep) => items.has(dep) && !pending.has(dep))
            )
              pending.delete(id);
          if (count === pending.size) return yield* denied();
        }
        const bind = (item: typeof BacklogItem.Type) =>
          Effect.gen(function* () {
            const { target, project, source } = yield* approvedRoute(sender, item, true);
            if (target.pinnedAt || agentManagerRole(project, sender) !== "standing")
              return yield* denied();
            const { approvedPhaseId, requirements } = item;
            const [prior] = yield* phaseDb<{
              source_json: string | null;
            }>`SELECT source_json FROM manager_phases
          WHERE request_id=${approvedPhaseId} AND manager_id=${sender.id} AND project_id=${project.id}
          AND next_worker_id=${target.id} AND action=${item.message}`;
            if (!prior) return yield* denied();
            if (prior.source_json !== null) {
              const saved = yield* decodeRoute(prior.source_json);
              if (
                !saved.backlog ||
                (yield* encodePhaseValue(saved.backlog)) !== (yield* encodePhaseValue(requirements))
              )
                return yield* denied();
              return { approvedPhaseId, status: "existing" as const };
            }
            if (
              !(yield* managerPhases(phaseDb).bind(
                approvedPhaseId,
                project.id,
                target.id,
                item.message,
                { ...source, backlog: requirements },
              ))
            )
              return yield* denied();
            return { approvedPhaseId, status: "queued" as const };
          });
        const receipts = yield* toSendFailure(
          phaseDb.withTransaction(Effect.forEach(assignments, bind)),
        );
        // Notify only after commit. Startup and periodic discovery recover a missed wake.
        if (Option.isSome(completion) && receipts.some((item) => item.status === "queued"))
          yield* completion.value.enqueueProject(sender.projectId);
        if (bridge?.wakeBacklog && receipts.some((item) => item.status === "queued"))
          yield* bridge.wakeBacklog;
        return { assignments: receipts };
      }),

    cp_thread_send: (input) =>
      Effect.gen(function* () {
        const invocation = yield* McpInvocationContext.McpInvocationContext;
        const sender = yield* snapshots
          .getThreadShellById(invocation.threadId)
          .pipe(Effect.mapError((cause) => new ThreadSendFailedError({ cause })));
        if (Option.isNone(sender)) {
          return yield* new ThreadSendFailedError({
            cause: new Error("Sender thread was not found."),
          });
        }
        if (input.assignmentContext && !input.followUp) return yield* followUpDenied();
        if (input.followUp) {
          if (!input.threadId || input.threadTitle || input.approvedPhaseId)
            return yield* followUpDenied();
          input = {
            ...input,
            message:
              input.message === resumeAssignment
                ? followUpMessage(input.followUp)
                : input.message + observationLine + input.followUp,
          };
        }
        if (input.approvedPhaseId !== undefined) {
          const { target, project, source } = yield* approvedRoute(sender.value, input);
          if (
            !phaseDb ||
            !(yield* toSendFailure(
              managerPhases(phaseDb).bind(
                input.approvedPhaseId,
                project.id,
                target.id,
                input.message,
                source,
              ),
            ))
          )
            return yield* denied();
          return {
            threadId: target.id,
            threadTitle: target.title,
            queued: true,
            deliveredAs: "instruction" as const,
          };
        }
        if (yield* placementHomeOf(sender.value)) {
          const ref = input.threadId ?? input.threadTitle;
          if (!ref) return yield* new ThreadSendTargetMissingError({});
          const manager =
            sql && sender.value.pinnedAt
              ? yield* verifiedRemoteManager(sql, sender.value.id)
              : null;
          if (manager) {
            yield* McpInvocationContext.requireMcpCapability("agents");
            const failed = (cause: Error) =>
              new ThreadSendFailedError({ cause, detail: cause.message });
            let threadId = input.threadId;
            const asked = threadId
              ? undefined
              : yield* trackUnresolved(sender.value, ref, input.message);
            if (!threadId)
              threadId = yield* Effect.gen(function* () {
                const list = yield* callManagerHome(
                  reach,
                  sender.value,
                  manager,
                  { op: "list", input: { includeSettled: true } },
                  AgentListResult,
                ).pipe(Effect.mapError(failed));
                const matches = list.agents.filter(
                  (agent) =>
                    agent.title.localeCompare(ref.trim(), undefined, { sensitivity: "accent" }) ===
                    0,
                );
                if (!matches.length)
                  return yield* new ThreadSendTargetNotFoundError({ query: ref });
                if (matches.length !== 1)
                  return yield* new ThreadSendTargetAmbiguousError({ title: ref });
                return matches[0]!.threadId;
              });
            const continues = !!input.followUp || input.message === resumeAssignment;
            const open = yield* trackSend(
              sender.value,
              { id: threadId, title: ref },
              input.message,
              asked && { asked },
            );
            const reply = yield* resolveReply(sender.value, threadId, ref, {
              placedCoordinator: manager.creatorThreadId,
              instruction: continues ? undefined : { by: "placed", text: input.message },
              answers: input.as === "answer" && !continues,
              content: !!input.followUp && !isContinuation(input.message),
              explicit: !!input.followUp,
              intent: input.threadId === threadId && continues ? "placed-resume" : undefined,
            });
            const sent = yield* callManagerHome(
              reach,
              sender.value,
              manager,
              {
                op: "send",
                input: {
                  threadId,
                  ...(continues ? {} : yield* instructionOrigin(sender.value)),
                  ...(input.assignmentContext
                    ? { assignmentContext: input.assignmentContext }
                    : {}),
                  message: reply.completedAnswer ? assignmentAnswer(input.message) : input.message,
                  ...("parent" in reply && reply.parent && reply.route.replyPath
                    ? { adoptedMessageId: reply.parent }
                    : reply.completedAnswer
                      ? { adoptedMessageId: UNBOUND_ANSWER }
                      : {}),
                  ...(reply.revision?.retry ? { retryId: reply.revision.id } : {}),
                  replyPath: reply.route.replyPath ?? [sender.value.id],
                },
              },
              ThreadSendResult,
              leavingThrough(open),
            ).pipe(
              Effect.tapError((error) => releaseUnsent(sender.value.id, reply, error)),
              Effect.mapError(failed),
            );
            return { ...sent, deliveredAs: deliveredAs(reply, true, continues) };
          }
          if (input.followUp) return yield* followUpDenied();
          return yield* Effect.gen(function* () {
            const { scope, target, asked } = yield* findRecipient(ref, input.message);
            const result = yield* sendPeer(scope, target, input.message, true, undefined, asked);
            return sentPeer(result);
          }).pipe(
            Effect.mapError((cause) => new ThreadSendFailedError({ cause, detail: cause.message })),
          );
        }
        const localTitleMatch =
          input.threadId === undefined && input.threadTitle !== undefined
            ? (yield* snapshots
                .getShellSnapshot()
                .pipe(
                  Effect.mapError((cause) => new ThreadSendFailedError({ cause })),
                )).threads.some(
                (thread) =>
                  thread.projectId === sender.value.projectId &&
                  thread.title.localeCompare(input.threadTitle!.trim(), undefined, {
                    sensitivity: "accent",
                  }) === 0,
              )
            : false;
        const remoteSent = yield* sendToRemoteAgent(input, sender.value, localTitleMatch);
        if (remoteSent !== null && !("workerId" in remoteSent)) return remoteSent;
        const resolved =
          remoteSent ??
          (yield* resolveTarget(input, sender.value).pipe(
            Effect.map((thread) => ({ thread, workerId: null })),
            Effect.catchTag("ThreadSendTargetNotFoundError", (notFound) =>
              input.followUp
                ? Effect.fail(notFound)
                : sendAcrossMachines(input, sender.value).pipe(
                    Effect.flatMap((sent) =>
                      Option.isSome(sent)
                        ? Effect.succeed({ kind: "remote" as const, result: sent.value })
                        : refuseLinkedProject(notFound.query, sender.value).pipe(
                            Effect.andThen(Effect.fail(notFound)),
                          ),
                    ),
                  ),
            ),
          ));
        if ("result" in resolved) return resolved.result;
        if (resolved.thread.id === sender.value.id) {
          return yield* new ThreadSendSelfError({});
        }
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        const project =
          sender.value.projectId === resolved.thread.projectId
            ? Option.getOrUndefined(
                yield* toSendFailure(snapshots.getProjectShellById(sender.value.projectId)),
              )
            : undefined;
        const handoff =
          project && resolved.workerId === null && resolved.thread.pinnedAt == null
            ? yield* managerForRequest(sender.value, project, resolved.thread.id)
            : null;
        if (handoff && input.as === "answer")
          return yield* managedAnswerDenied(resolved.thread.title);
        if (handoff?.record) {
          if (input.followUp) return yield* followUpDenied();
          const sent = yield* sendToRemoteAgent(
            {
              threadId: ThreadId.make(handoff.record.threadId),
              message: handoffText(handoff.workerId, input.message),
            },
            sender.value,
            false,
          );
          if (sent !== null && !("workerId" in sent)) return sent;
          return yield* new ThreadSendTargetNotFoundError({ query: handoff.record.threadId });
        }
        const { thread: target, workerId } = handoff ?? resolved;
        const question = yield* questionAcrossProjects(sender.value, target, createdAt).pipe(
          Effect.mapError((cause) =>
            cause._tag === "ThreadSendFailedError" ? cause : new ThreadSendFailedError({ cause }),
          ),
        );
        const text = workerId === null ? input.message : handoffText(workerId, input.message);
        const route = yield* toSendFailure(
          routeInProject(sender.value, target, project, createdAt),
        );
        if (input.followUp && (workerId !== null || route?.replyTo !== sender.value.id))
          return yield* followUpDenied();
        // An agent messaging an agent it does not manage: a peer message, so the
        // recipient knows who sent it and how to answer. The coordinator keeps
        // the plain path: standing agents send it their combined results.
        const scope = route === null ? null : peerScopeOf(sender.value, route.project);
        if (
          scope !== null &&
          route?.replyTo === undefined &&
          sender.value.id !== scope.coordinatorId &&
          target.id !== scope.coordinatorId
        ) {
          const sent = yield* sendPeer(
            scope,
            { kind: "local", thread: target },
            input.message,
            true,
          );
          return sentPeer(sent);
        }
        if (
          project &&
          route?.replyTo === sender.value.id &&
          !isAssistantChannel(project, sender.value)
        ) {
          const halt = sessionHalt(target);
          if (halt) return yield* instructionDenied(haltDetail(halt, target.title, null));
          // A manager's request waits in the queue for the decision instead.
          if (
            agentManagerRole(project, sender.value) === "coordinator" &&
            (target.hasPendingApprovals || target.hasPendingUserInput)
          )
            return yield* instructionDenied(
              `"${target.title}" awaits approval or user input. Ask the user to answer it, then send this again.`,
            );
        }
        const continues = !!input.followUp || input.message === resumeAssignment;
        const answers = input.as === "answer" && !continues;
        if (
          answers &&
          route?.replyTo === sender.value.id &&
          target.latestUserMessageAt === null &&
          target.latestTurn == null
        )
          return yield* instructionDenied(
            `"${target.title}" has no work yet that an answer could belong to. Send it an instruction.`,
          );
        let instruction: Instruction | undefined;
        if (
          sql &&
          project &&
          route?.replyTo === sender.value.id &&
          !isAssistantChannel(project, sender.value) &&
          !continues
        ) {
          // Only the worker's creator gets this far as a manager.
          const step = managerInstruction(sender.value, project, target, input, text);
          const creator = step
            ? sender.value.id
            : yield* toSendFailure(lineage.creatorOf(target.id));
          if (creator !== sender.value.id)
            return yield* instructionDenied("Cannot verify the agent creator.");
          if (target.archivedAt)
            return yield* instructionDenied("The agent is archived. Start a new agent instead.");
          if (yield* placementHomeOf(target))
            return yield* instructionDenied("Agent handoff is held on another machine.");
          // Empty shells must bind their original creation receipt below.
          if (
            sender.value.session?.activeTurnId ||
            target.latestUserMessageAt !== null ||
            target.latestTurn != null
          )
            instruction = step ?? { by: "coordinator", text };
        }
        const open = yield* trackSend(sender.value, target, text);
        const reply = yield* resolveReply(sender.value, target.id, target.title, {
          instruction,
          answers,
          managedRequest: route?.replyTo === sender.value.id ? "local" : undefined,
          content: !!input.followUp && !isContinuation(input.message),
          outgoing: input.message,
          directTarget: workerId === null ? target : undefined,
          explicit: !!input.followUp,
          intent:
            workerId === null && input.threadId === target.id && continues ? "resume" : undefined,
        });
        const answer = "answer" in reply ? reply.answer : undefined;
        const followUp = !answer && !reply.completedAnswer && route?.replyTo && continues;
        const as = deliveredAs(reply, route?.replyTo !== undefined, !!followUp);
        const [original] =
          followUp && phaseDb
            ? yield* toSendFailure(phaseDb<{ model: string | null }>`
          SELECT json_extract(source_json,'$.requiredModel') AS model FROM projection_thread_messages
          WHERE thread_id=${target.id} AND role='user' AND message_id GLOB 'cp-agent-message:*'
            AND json_extract(source_json,'$.threadId')=${sender.value.id} ORDER BY rowid LIMIT 1`)
            : [];
        const source: OrchestrationAgentMessageSource = {
          kind: "agent",
          threadId: sender.value.id,
          threadTitle: sender.value.title,
          ...reply.route,
          ...(workerId !== null ? { handoffWorkerId: workerId } : {}),
          ...(followUp ? { assignmentFollowUp: true as const } : {}),
          ...(followUp && input.assignmentContext
            ? { assignmentContext: input.assignmentContext }
            : {}),
          ...(original?.model ? { requiredModel: original.model } : {}),
          ...(!answer && !reply.completedAnswer && route?.replyTo !== undefined
            ? { replyTo: route.replyTo }
            : question
              ? { replyTo: sender.value.id }
              : {}),
        };
        // A retry may see a busy worker because the first call started it. Use
        // one command receipt across both paths, scoped to the adopted request.
        // Persist the continuation before admission. A capacity refusal leaves
        // the same delivery with the reactor, without another agent send.
        const queued =
          !answer &&
          ((route !== null &&
            (!route.idle || (isContinuation(text) && source.revisionOf !== undefined))) ||
            question !== null);
        // An interrupted local create may have committed just the shell.
        // Bind only the creator's explicit send to its original receipt pair.
        let binding: ReturnType<typeof agentCreateIds> | undefined;
        if (
          sql &&
          !answer &&
          workerId === null &&
          route?.replyTo === sender.value.id &&
          target.latestUserMessageAt === null &&
          target.latestTurn == null
        ) {
          const [shell] = yield* toSendFailure(sql<{ command_id: string; creator: string }>`
            SELECT command_id,json_extract(payload_json,'$.createdByThreadId') AS creator
            FROM orchestration_events WHERE aggregate_kind='thread' AND stream_id=${target.id}
            AND event_type='thread.created' AND command_id GLOB 'cp-agent-create:*'
            ORDER BY sequence DESC LIMIT 1`);
          if (shell) {
            const prefix = "cp-agent-create:" + sender.value.id + ":";
            const ids = agentCreateIds(sender.value.id, shell.command_id.slice(prefix.length));
            const [prior] = yield* toSendFailure(sql`SELECT 1 WHERE
              EXISTS (SELECT 1 FROM orchestration_command_receipts
                WHERE command_id=${ids.startCommandId} OR command_id=${ids.messageId})
              OR EXISTS (SELECT 1 FROM projection_turns WHERE thread_id=${target.id})
              OR EXISTS (SELECT 1 FROM projection_thread_messages WHERE thread_id=${target.id} AND role='user')`);
            if (
              prior ||
              queued ||
              target.archivedAt != null ||
              input.threadId !== target.id ||
              shell.creator !== sender.value.id ||
              !shell.command_id.startsWith(prefix) ||
              shell.command_id.length === prefix.length
            ) {
              const detail = "Could not verify an empty owned agent for first delivery.";
              return yield* new ThreadSendFailedError({ detail, cause: new Error(detail) });
            }
            binding = ids;
          }
        }
        const claim = (reply.instruction ?? reply.reservation)?.key;
        const id = binding
          ? binding.messageId
          : queued
            ? agentSendId(target.id, yield* randomUuid)
            : claim
              ? claimedMessageId(target.id, claim)
              : yield* mintId("agent-message", target.id);
        const parent = "parent" in reply ? reply.parent : undefined;
        const commandId = CommandId.make(
          binding
            ? binding.startCommandId
            : claim
              ? claimedCommandId(claim, !reply.instruction)
              : parent
                ? "cp-managed-send:" +
                  (yield* crypto
                    .digest(
                      "SHA-256",
                      new TextEncoder().encode(
                        yield* encodeManagedSendKey([
                          sender.value.id,
                          parent,
                          target.id,
                          workerId,
                          text,
                          // A rejected local command can have a permanent receipt.
                          // Only a proven refusal permits a new delivery ID.
                          ...(reply.revision?.retry ? [reply.revision.id] : []),
                        ]).pipe(Effect.orDie),
                      ),
                    )
                    .pipe(
                      Effect.map((bytes) => Buffer.from(bytes).toString("hex")),
                      Effect.orDie,
                    ))
                : queued
                  ? id
                  : yield* mintId("mcp-thread-send", target.id),
        );
        // Keep the parent receipt stable across busy/idle retries. Only new
        // queued sends opt in to the parent-scoped delivery lookup.
        const messageId = queued && parent ? agentSendId(target.id, `managed-v2:${commandId}`) : id;
        const message = {
          messageId: MessageId.make(messageId),
          // A question names its own message id, which a retry may mint anew, so
          // that text is built last and stays out of the command id.
          text: question
            ? formatProjectQuestion({
                questionId: messageId,
                project: question.project,
                threadId: sender.value.id,
                message: input.message,
              })
            : reply.completedAnswer
              ? assignmentAnswer(text)
              : text,
          attachments: [],
          source,
        };
        yield* toSendFailure(open.leaving(messageId));
        const receipt = yield* toSendFailure(
          engine
            .dispatch(
              queued
                ? {
                    type: "thread.message.user.append",
                    commandId,
                    threadId: target.id,
                    message,
                    createdAt,
                  }
                : {
                    type: "thread.turn.start",
                    commandId,
                    threadId: target.id,
                    message: { ...message, role: "user" },
                    runtimeMode: target.runtimeMode,
                    interactionMode: target.interactionMode,
                    createdAt,
                  },
              { localAgentSender: sender.value.id, ...(answer ? { managedAnswer: answer } : {}) },
            )
            .pipe(Effect.tapError((error) => releaseUnsent(sender.value.id, reply, error))),
        );
        if (binding) {
          const delivered = yield* toSendFailure(
            messageRows.getByMessageId({ messageId: message.messageId }),
          );
          if (
            Option.isNone(delivered) ||
            delivered.value.threadId !== target.id ||
            delivered.value.text !== text
          ) {
            const detail = "A different first delivery already owns the agent.";
            return yield* new ThreadSendFailedError({ detail, cause: new Error(detail) });
          }
          return { threadId: target.id, threadTitle: target.title, queued: false, deliveredAs: as };
        }
        if (!parent)
          return {
            threadId: target.id,
            threadTitle: target.title,
            queued: question ? !question.idle : queued,
            deliveredAs: as,
          };
        // Report the original outcome even if the worker has since changed state.
        const event = Option.getOrUndefined(
          yield* toSendFailure(engine.readEvents(receipt.sequence - 1, 1).pipe(Stream.runHead)),
        );
        if (
          event?.commandId !== commandId ||
          (event.type !== "thread.message-sent" && event.type !== "thread.turn-start-requested") ||
          event.payload.threadId !== target.id
        ) {
          const detail =
            "Could not verify the original managed send. Check the worker before continuing.";
          return yield* new ThreadSendFailedError({ detail, cause: new Error(detail) });
        }
        return {
          threadId: target.id,
          threadTitle: target.title,
          queued: event.type === "thread.message-sent",
          deliveredAs: as,
        };
      }).pipe(Effect.scoped, (call) => withSendDeadline(call)),

    cp_agent_receipt: (input) =>
      Effect.gen(function* () {
        const { scope, homes } = yield* requirePeerScope();
        if (scope.homeOnly) {
          const home = homes.find(({ peer }) => peer.role === "coordinator");
          if (!home) return yield* new PeerMessagingUnavailableError({});
          return yield* homeCall(
            home.machine,
            scope.sender,
            { action: "receipt", receipt: input },
            Schema.Struct({ recorded: Schema.Boolean, reason: Schema.optionalKey(Schema.String) }),
            home.direct,
          ).pipe(
            Effect.mapError((cause) => new ThreadSendFailedError({ cause, detail: cause.detail })),
          );
        }
        if (!phaseDb) return yield* new PeerMessagingUnavailableError({});
        if (!input.requestId.startsWith(MANAGER_PHASE_PREFIX)) {
          const records = (yield* remote.list(scope.project.id)).map(({ record }) => record);
          return receiptResult(
            yield* toSendFailure(
              assignmentDecision(
                phaseDb,
                engine,
                scope.project.id,
                scope.sender.id,
                records,
                input,
              ),
            ),
          );
        }
        return receiptResult(
          yield* toSendFailure(
            managerPhases(phaseDb).receiptDecision(scope.project.id, scope.sender.id, input),
          ),
        );
      }),

    cp_agent_message: (input) =>
      Effect.gen(function* () {
        // Agents used to cp_thread_send pass threadId; take it as `to`.
        const to = input.to ?? input.threadId;
        if (to === undefined) return yield* new ThreadSendTargetMissingError({});
        const { scope, target, asked } = yield* findRecipient(to, input.message);
        const notify = input.notifyCoordinator !== false;
        return yield* sendPeer(scope, target, input.message, notify, undefined, asked);
      }).pipe(Effect.scoped, (call) => withSendDeadline(call)),

    cp_agent_peer_read: (input) =>
      Effect.gen(function* () {
        const { scope, homes } = yield* requirePeerScope();
        const target = yield* resolvePeer(scope, input.agent, homes);
        const fail = (cause: unknown) => new ThreadSendFailedError({ cause });
        const limit = input.turns ?? 1;
        if (target.kind === "home")
          return yield* homeCall(
            target.machine,
            scope.sender,
            { action: "read", target: { agent: target.peer.threadId, turns: limit } },
            AgentReadResult,
            target.direct,
          ).pipe(Effect.mapError(fail));
        if (target.kind === "local")
          return yield* readLocalPeer(snapshots, scope.project.id, target.thread.id, limit).pipe(
            Effect.mapError(fail),
          );
        const read = yield* remote.read(target.record, limit).pipe(Effect.mapError(fail));
        return {
          threadId: ThreadId.make(target.record.threadId),
          title: target.record.title,
          phase: read.phase,
          turns: capAgentReadTurns(read.turns),
        };
      }),

    cp_agent_peers: () =>
      Effect.gen(function* () {
        const { scope, homes, environmentId } = yield* requirePeerScope();
        const now = DateTime.formatIso(yield* DateTime.now);
        if (scope.homeOnly) {
          const manager =
            homes[0]?.manager && sql && scope.sender.pinnedAt
              ? yield* verifiedRemoteManager(sql, scope.sender.id)
              : null;
          return {
            self: {
              threadId: scope.sender.id,
              title: scope.sender.title,
              role: manager ? ("standing" as const) : ("agent" as const),
            },
            peers: homes.map(({ peer }) => peer),
            ...(homes[0]?.managerPhases ? { managerPhases: homes[0].managerPhases } : {}),
          };
        }
        const local = (yield* activeLocalThreads(scope))
          .filter((thread) => thread.id !== scope.sender.id)
          .map((thread): AgentPeer => ({
            threadId: thread.id,
            title: thread.title,
            role: roleOf(scope, thread),
            phase: peerPhase(scope, environmentId, thread, now),
            machine: null,
          }));
        const placements = yield* remote.list(scope.project.id);
        const onMachines = placements
          .filter(({ record }) => isOpenRemote(record) && record.threadId !== scope.sender.id)
          .map(({ record, phase }): AgentPeer => ({
            threadId: ThreadId.make(record.threadId),
            title: record.title,
            role: isActiveManager(record, scope.coordinatorId) ? "standing" : "agent",
            phase,
            machine: record.machineLabel,
          }));
        const phases = phaseDb
          ? [
              ...(yield* toSendFailure(
                managerPhases(phaseDb).evidence(scope.project.id, scope.sender.id),
              )),
              ...(yield* toSendFailure(
                assignmentEvidence(
                  phaseDb,
                  scope.project.id,
                  scope.sender.id,
                  placements.map(({ record }) => record),
                ),
              )),
            ]
          : [];
        return {
          ...(phases.length ? { managerPhases: phases } : {}),
          self: {
            threadId: scope.sender.id,
            title: scope.sender.title,
            role: roleOf(scope, scope.sender),
          },
          peers: [
            ...local,
            ...onMachines,
            ...homes
              .map((item) => item.peer)
              .filter(
                (peer) => ![...local, ...onMachines].some((t) => t.threadId === peer.threadId),
              ),
          ],
        };
      }),
  });
});

/** Needs `AgentLineage` and the turn and message repositories; tests provide stubs. */
export const ThreadsToolkitHandlers = ThreadsToolkit.toLayer(make);

export const ThreadsToolkitHandlersLive = ThreadsToolkitHandlers.pipe(
  Layer.provide(
    Layer.mergeAll(
      AgentLineage.layer,
      ProjectionTurnRepositoryLive,
      ProjectionThreadMessageRepositoryLive,
    ),
  ),
);
