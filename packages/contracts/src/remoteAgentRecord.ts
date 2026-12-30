import * as Schema from "effect/Schema";
import {
  AgentWorkloadEstimate,
  AgentHandoffPhase,
  AgentWorkspaceCheckpoint,
} from "./agentPlacement.ts";
import { PeerMessageLimits } from "./assistants.ts";
import { ThreadId, TurnId } from "./baseSchemas.ts";
import { AssignmentContext, RuntimeMode } from "./orchestration.ts";

import { AgentPhase } from "./agentPhase.ts";
export { AgentPhase, REMOTE_AGENT_OUTAGE_GRACE_MS } from "./agentPhase.ts";

export const RemoteAgentRequest = Schema.Struct({
  /** `cp-remote:*`, the message id the peer stores. */
  messageId: Schema.String,
  /** The home thread the result goes to (the manager that asked). */
  replyTo: Schema.String,
  replyPath: Schema.optionalKey(Schema.Array(ThreadId)),
  noResult: Schema.optionalKey(Schema.Literal(true)),
  sentAt: Schema.String,
  /** Latest message from this worker that its manager answered during this request. */
  answeredPeerMessageId: Schema.optionalKey(Schema.String),
  /** The sender was warned about an unconfirmed start. Keep routing any late result. */
  startWarningSent: Schema.optionalKey(Schema.Literal(true)),
  quarantined: Schema.optionalKey(Schema.Literal(true)),
  answers: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        question: Schema.String,
        messageId: Schema.String,
        turnId: TurnId,
        sender: Schema.String,
      }),
    ),
  ),
  /** The peer thread's latest turn before the send, so its own turn can be told apart. */
  baselineTurnId: Schema.NullOr(Schema.String),
  /** The peer already had this message, so its turn may have ended before `baselineTurnId`. */
  repeated: Schema.optionalKey(Schema.Literal(true)),
  /** A stop cut the request off: its result is not pushed. */
  suppressed: Schema.Boolean,
});
export type RemoteAgentRequest = typeof RemoteAgentRequest.Type;

export const RemoteAgentQueuedSend = Schema.Struct({
  decisionClaimed: Schema.optionalKey(Schema.Literal(true)),
  decisionPrepared: Schema.optionalKey(Schema.Literal(true)),
  decision: Schema.optionalKey(
    Schema.Struct({
      machine: Schema.String,
      project: Schema.String,
      created: Schema.String,
      peerCreated: Schema.String,
      answer: Schema.String,
      opened: Schema.String,
      status: Schema.String,
      assignment: Schema.String,
      version: Schema.Int,
    }),
  ),
  capacityDeferred: Schema.optionalKey(Schema.Literal(true)),
  /** The owner's later message replaced this one. It never starts, and its sender is told. */
  superseded: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Why this can never be delivered. Always set with `superseded`, which an older
   * server also refuses to start. `notice` names the one report that lists it.
   */
  failure: Schema.optionalKey(
    Schema.Struct({
      reason: Schema.String,
      notice: Schema.String,
      /** An attempt may have arrived, so nobody may say that it did not run. */
      uncertain: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  /** The settle time this was sent after. Only such a message may wake the agent. */
  wakes: Schema.optionalKey(Schema.String),
  /** This result goes to the coordinator, because its manager was stopped or settled first. */
  handover: Schema.optionalKey(Schema.Literals(["stopped", "settled"])),
  /** Recheck the original one-off placement before delivering a held manager request. */
  managedOneOff: Schema.optionalKey(Schema.Boolean),
  managedPeerCreatedAt: Schema.optionalKey(Schema.String),
  managedMachineId: Schema.optionalKey(Schema.String),
  managedPeerProjectId: Schema.optionalKey(Schema.String),
  managedManagerCreatedAt: Schema.optionalKey(Schema.String),
  managedManagerPeerCreatedAt: Schema.optionalKey(Schema.String),
  managedManagerMachineId: Schema.optionalKey(Schema.String),
  managedManagerPeerProjectId: Schema.optionalKey(Schema.String),
  peerMessageLimits: Schema.optionalKey(PeerMessageLimits),
  messageId: Schema.String,
  text: Schema.String,
  replyTo: Schema.String,
  replyPath: Schema.optionalKey(Schema.Array(ThreadId)),
  noResult: Schema.optionalKey(Schema.Literal(true)),
  assignmentContext: Schema.optionalKey(AssignmentContext),
  revisionOf: Schema.optionalKey(TurnId),
  /** A queued revision belongs to the placement whose edit was verified. */
  revisionPlacement: Schema.optionalKey(
    Schema.Struct({
      createdAt: Schema.String,
      peerCreatedAt: Schema.String,
      machineId: Schema.String,
      peerProjectId: Schema.String,
    }),
  ),
  queuedAt: Schema.String,
  baselineTurnId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  sender: Schema.optionalKey(Schema.Struct({ id: Schema.String, title: Schema.String })),
});
export type RemoteAgentQueuedSend = typeof RemoteAgentQueuedSend.Type;

export const RemoteAgentRecord = Schema.Struct({
  reconciledDecisions: Schema.optionalKey(Schema.Array(Schema.String)),
  deliveredDecision: Schema.optionalKey(Schema.String),
  assignment: Schema.optionalKey(
    Schema.Struct({
      version: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
      context: Schema.optionalKey(AssignmentContext),
      originalAction: Schema.optionalKey(Schema.String),
      transferred: Schema.optionalKey(Schema.Boolean),
      requestId: Schema.String,
      action: Schema.String,
      since: Schema.String,
      outcome: Schema.optionalKey(Schema.Literals(["completed", "failed", "stopped"])),
    }),
  ),
  failedStartRequestId: Schema.optionalKey(Schema.String),
  requiredModel: Schema.optionalKey(Schema.String),
  manager: Schema.optionalKey(Schema.Boolean),
  /** The peer thread's id, derived from the create like a local agent's. */
  threadId: Schema.String,
  machineId: Schema.String,
  machineLabel: Schema.String,
  /** The worker keeps its initial callback route. A former home forwards to the current owner. */
  placementOrigin: Schema.optionalKey(
    Schema.Struct({ machineId: Schema.String, projectId: Schema.String }),
  ),
  peerProjectId: Schema.String,
  /** Actual destination creation time after a verified worker handoff. */
  peerCreatedAt: Schema.optionalKey(Schema.String),
  homeProjectId: Schema.String,
  title: Schema.String,
  /** The home thread that started it; ownership follows this. */
  creatorThreadId: Schema.String,
  /** Captured once when a verified placed manager reserves this worker. */
  creatorPlacement: Schema.optionalKey(
    Schema.Struct({
      createdAt: Schema.String,
      peerCreatedAt: Schema.String,
      machineId: Schema.String,
      peerProjectId: Schema.String,
    }),
  ),
  runtimeMode: RuntimeMode,
  createdAt: Schema.String,
  /** `pending` until the peer accepted the create; `lost` when the peer thread is gone. */
  state: Schema.Literals(["pending", "open", "settled", "lost"]),
  /** When it reached `settled` or `lost`, for pruning. */
  endedAt: Schema.NullOr(Schema.String),
  inFlight: Schema.NullOr(RemoteAgentRequest),
  queuedSends: Schema.Array(RemoteAgentQueuedSend),
  lastPhase: AgentPhase,
  unreachableSince: Schema.optionalKey(Schema.String),
  lastActivityAt: Schema.NullOr(Schema.String),
  /** Last observed physical workspace root, including non-Git directories. */
  workspaceRoot: Schema.optionalKey(Schema.NullOr(Schema.String)),
  workspacePosition: Schema.optionalKey(Schema.NullOr(AgentWorkspaceCheckpoint)),
  workspaceCheckpoint: Schema.optionalKey(Schema.NullOr(AgentWorkspaceCheckpoint)),
  estimate: Schema.optionalKey(AgentWorkloadEstimate),
  createAttempted: Schema.optionalKey(Schema.Boolean),
  /** When a start was sent whose outcome nobody knows and its launcher has not been told. */
  startUnconfirmedAt: Schema.optionalKey(Schema.String),
  /** A settled, empty peer was proven during transfer. Retain the failed create without retrying. */
  unstartedMove: Schema.optionalKey(Schema.Literal(true)),
  firstMessageId: Schema.optionalKey(Schema.String),
  firstMessageAccepted: Schema.optionalKey(Schema.Boolean),
  /** Last queued request accepted after a confirmed capacity refusal. */
  recoveredRequestId: Schema.optionalKey(Schema.String),
  /** Latest accepted coordinator follow-up, retained when the bridge clears inFlight. */
  statusFollowUp: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        assignment: Schema.String,
        requestId: Schema.String,
        coordinator: Schema.String,
        replyPath: Schema.optionalKey(Schema.Array(ThreadId)),
      }),
    ),
  ),
  resultReceipts: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Completed child receipts belong to the manager assignment that accepted them. */
  resultAssignments: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        assignment: Schema.String,
        child: ThreadId,
      }),
    ),
  ),
  /** Linked results keep their source placement even after the queue drains or Stop clears it. */
  resultPlacements: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        threadId: Schema.String,
        machineId: Schema.String,
        peerProjectId: Schema.String,
        createdAt: Schema.String,
        peerCreatedAt: Schema.String,
      }),
    ),
  ),
  peerReceipts: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        messageId: Schema.String,
        senderThreadId: Schema.String,
        text: Schema.String,
        refusal: Schema.optionalKey(Schema.String),
        refusalWindowClosed: Schema.optionalKey(Schema.Literal(true)),
      }),
    ),
  ),
  /** An acknowledged peer archive, distinct from settling an idle worker. */
  archiveConfirmed: Schema.optionalKey(Schema.Literal(true)),
  stoppingAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  workspaceObservedFor: Schema.optionalKey(Schema.String),
  handoffContext: Schema.optionalKey(Schema.NullOr(Schema.String)),
  handoffHomeMachine: Schema.optionalKey(Schema.String),
  handoff: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        waitId: Schema.String,
        phase: Schema.optionalKey(AgentHandoffPhase),
        sourceKey: Schema.optionalKey(Schema.String),
        destinationKey: Schema.optionalKey(Schema.String),
        replacementKey: Schema.optionalKey(Schema.String),
        destinationId: Schema.String,
        projectId: Schema.String,
        sourceRoot: Schema.String,
        targetRoot: Schema.String,
        branch: Schema.String,
        commit: Schema.String,
        digest: Schema.String,
        createdAt: Schema.String,
      }),
    ),
  ),
  notifiedCoordinatorId: Schema.optionalKey(Schema.String),
  notifiedWaitId: Schema.optionalKey(Schema.String),
  waitId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** When this agent could take work again after being busy, held or out of reach. */
  availableSince: Schema.optionalKey(Schema.String),
  /** A transported outage hold requires explicit resolution, even after reconnect. */
  preservedMoveWaitId: Schema.optionalKey(Schema.String),
  resumeCheckpoint: Schema.optionalKey(Schema.NullOr(AgentWorkspaceCheckpoint)),
  abandonedHolds: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        destinationId: Schema.String,
        projectId: Schema.String,
        waitId: Schema.String,
        key: Schema.String,
      }),
    ),
  ),
  lastRecoveredWaitId: Schema.optionalKey(Schema.String),
  lastResumedWaitId: Schema.optionalKey(Schema.String),
});
export type RemoteAgentRecord = typeof RemoteAgentRecord.Type;
