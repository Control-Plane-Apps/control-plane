/**
 * OrchestrationEngineService - Service interface for orchestration command handling.
 *
 * Owns command validation/dispatch and in-memory read-model updates backed by
 * `OrchestrationEventStore` persistence. It does not own provider process
 * management or transport concerns (e.g. websocket request parsing).
 *
 * Uses Effect `Context.Service` for dependency injection. Command dispatch,
 * replay, and unknown-input decoding all return typed domain errors.
 *
 * @module OrchestrationEngineService
 */
import { CommandId, MessageId, DEFAULT_PROVIDER_INTERACTION_MODE } from "@cp/contracts";
import type { Handoff } from "../handoffRecovery.ts";
import { resumeAssignment } from "../agentProtocol.ts";
import type { ManagedAnswer } from "../managedClarification.ts";
import type {
  AgentWorkloadEstimate,
  ManagerPhaseApproval,
  RemoteManagerIdentity,
  OrchestrationClientOrigin,
  OrchestrationCommand,
  OrchestrationEvent,
  ThreadId,
} from "@cp/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import type { SqlError } from "effect/unstable/sql/SqlError";

import type { PhaseDelivery } from "../managerPhaseDelivery.ts";
import type { OrchestrationDispatchError } from "../Errors.ts";
import type {
  OrchestrationEventStoreError,
  ProjectionRepositoryError,
} from "../../persistence/Errors.ts";
import type { OrchestrationAggregateReplayStats } from "../../persistence/Services/OrchestrationEventStore.ts";

export interface OrchestrationDispatchMetadata {
  /** Live server event identity only. Never decoded from command input. */
  readonly phaseDelivery?: PhaseDelivery;
}

export interface OrchestrationThreadReplayRange {
  readonly threadId: ThreadId;
  readonly fromSequenceExclusive: number;
  readonly toSequenceInclusive: number;
}

/**
 * OrchestrationEngineShape - Service API for orchestration command and event flow.
 */
export interface OrchestrationEngineShape {
  /**
   * Replay persisted orchestration events from an exclusive sequence cursor.
   *
   * @param fromSequenceExclusive - Sequence cursor (exclusive).
   * @param limit - Maximum number of events to read. Defaults to the event
   *   store's page-bounded default; pass a higher value when the caller must
   *   read a wider global range. Thread subscriptions use readThreadEvents.
   * @returns Stream containing ordered events.
   */
  readonly readEvents: (
    fromSequenceExclusive: number,
    limit?: number,
  ) => Stream.Stream<OrchestrationEvent, OrchestrationEventStoreError, never>;

  /** Read only this thread's events through a captured authoritative head. */
  readonly readThreadEvents: (
    input: OrchestrationThreadReplayRange & { readonly limit?: number },
  ) => Stream.Stream<OrchestrationEvent, OrchestrationEventStoreError>;

  /** Measure a bounded thread replay without decoding its event bodies. */
  readonly getThreadReplayStats: (
    input: OrchestrationThreadReplayRange & { readonly maxEvents: number },
  ) => Effect.Effect<OrchestrationAggregateReplayStats, OrchestrationEventStoreError>;

  /**
   * Dispatch a validated orchestration command.
   *
   * @param command - Valid orchestration command.
   * @param options - Optional client origin (surface/app version) stamped into
   *   the metadata of every event the command produces.
   * @returns Effect containing the sequence of the persisted event.
   *
   * Dispatch is serialized through an internal queue and deduplicated via
   * command receipts.
   */
  readonly dispatch: (
    command: OrchestrationCommand,
    options?: {
      /** Server-only authority from an authenticated administrative client. */
      readonly managerPhaseApproval?: ManagerPhaseApproval;
      readonly localAgentSender?: ThreadId;
      readonly clarificationText?: string;
      /** Only the completion reactor can attest to an empty local stopped notice. */
      readonly emptyStoppedNotice?: { readonly worker: ThreadId; readonly request: MessageId };
      readonly interruptedRecovery?: InterruptedRecovery;
      readonly managedAnswer?: ManagedAnswer;
      /** Only the completion reactor can consume a previously bound route. */
      readonly managerPhaseStart?: boolean;
      readonly metadata?: OrchestrationDispatchMetadata;
      /** Server-only reader for current linked Status results. */
      readonly statusPeer?: Pick<
        import("../../agentMachines/AgentMachines.ts").AgentMachinesShape,
        "thread" | "shell"
      >;
      /** Authenticated machine link only. Never decoded as an orchestration command field. */
      readonly remoteManager?: RemoteManagerIdentity;
      readonly agentExecutionRole?: "standing" | "manager" | "worker";
      readonly agentEstimate?: AgentWorkloadEstimate;
      /** Authenticated link holder for a first turn, never supplied by command payloads. */
      readonly linkedStartHomeId?: string;
      /**
       * Server-only. The admitted launch route already took this first turn's
       * one capacity reading, under its lock, just before committing the create.
       */
      readonly launchMeasured?: true;
      readonly origin?: OrchestrationClientOrigin;
      /** Server-only. Commit these result deliveries in the head command's transaction. */
      readonly additionalAgentResults?: readonly MessageId[];
      /** Server-only. Take the start receipt of the waiting result this append replaces. */
      readonly handedOver?: { readonly from: ThreadId; readonly claim: string };
      /** Server-only. Release a canceled startup only while it still owns the session. */
      readonly canceledPushSequence?: number;
      /**
       * Server-only. Asked in the transaction that writes. When it says no, nothing is
       * written, not even a receipt, because what the caller read before no longer holds.
       */
      readonly onlyIf?: Effect.Effect<boolean, SqlError | ProjectionRepositoryError>;
      /**
       * Server-only. This start was accepted before the last restart and never
       * reached a provider: its message is stored and its send limits are spent.
       */
      readonly resendsWaitingStart?: true;
      /** Server-only. A linked home that never looks this start up still waits for the answer. */
      readonly unansweredStart?: true;
      /** Local startup only. Persist the directory marker inside the session write transaction. */
      readonly restartPreparation?: {
        readonly previousTurnId?: string;
        readonly snapshotSequence: number;
        readonly status: string;
        readonly activeTurnId: string | null;
        readonly updatedAt: string;
        readonly createdAt: string;
        readonly persist: Effect.Effect<void, OrchestrationDispatchError>;
      };
    },
  ) => Effect.Effect<{ sequence: number }, OrchestrationDispatchError, never>;

  /**
   * Stream persisted domain events in dispatch order.
   *
   * This is a hot runtime stream (new events only), not a historical replay.
   */
  readonly streamDomainEvents: Stream.Stream<OrchestrationEvent>;

  /**
   * Acquire a domain-event subscription before starting a consumer.
   * The subscription is ready when this effect returns and closes with the scope.
   */
  readonly subscribeDomainEvents: Effect.Effect<
    Stream.Stream<OrchestrationEvent>,
    never,
    Scope.Scope
  >;

  /**
   * The latest sequence reflected in the engine's authoritative command read
   * model (0 if none). Used to gauge how far behind a resuming client is before
   * choosing between an incremental replay and a fresh projected snapshot.
   */
  readonly latestSequence: Effect.Effect<number, never, never>;
}

/**
 * OrchestrationEngineService - Service tag for orchestration engine access.
 *
 * @example
 * ```ts
 * const program = Effect.gen(function* () {
 *   const engine = yield* OrchestrationEngineService
 *   return yield* engine.dispatch(command)
 * })
 * ```
 */
export class OrchestrationEngineService extends Context.Service<
  OrchestrationEngineService,
  OrchestrationEngineShape
>()("t3/orchestration/Services/OrchestrationEngine/OrchestrationEngineService") {}

export interface InterruptedRecovery {
  readonly row: Handoff;
  readonly turnId: string;
}

export const stoppedNoticePrefix = "cp-empty-interruption:";
export const recoveryPrefix = "cp-interrupted-resume:";

// A server wake is neither a user instruction nor a message from the manager.
// Keep the original return address without granting sender authority.
export function recoverInterruptedAssignment(
  engine: Pick<OrchestrationEngineShape, "dispatch">,
  row: Handoff,
  turnId: string,
  createdAt: string,
) {
  const id = recoveryPrefix + row.request;
  return engine.dispatch(
    {
      type: "thread.turn.start",
      commandId: CommandId.make(id),
      threadId: row.target,
      message: {
        messageId: MessageId.make(id),
        role: "user",
        text: resumeAssignment,
        attachments: [],
        source: {
          kind: "agent",
          hidden: true,
          replyTo: row.target === row.manager ? row.coordinator : row.manager,
        },
      },
      // The decider takes both modes from the existing thread.
      runtimeMode: "approval-required",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt,
    },
    { interruptedRecovery: { row, turnId } },
  );
}
