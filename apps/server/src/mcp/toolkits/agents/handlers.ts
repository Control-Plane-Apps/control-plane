import { currentHandoffs } from "../../../orchestration/handoffRecovery.ts";
import { hasProgressOrigin } from "../../progressAuthority.ts";
import {
  type AssignmentContext,
  type AgentWorkloadEstimate,
  agentManagerRole,
  canManageAgent,
  CommandId,
  EventId,
  isRunningAgent,
  isStandingAgent,
  LOCAL_AGENT_MACHINE,
  MessageId,
  ProjectId,
  type AgentManagerRole,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type RuntimeMode,
  ThreadId,
} from "@cp/contracts";
import { projectThreadAwareness } from "@cp/shared/agentAwareness";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { verifiedRemoteManager } from "../../../agentMachines/remoteManager.ts";
import { wrapPlacedManagerHandlers } from "./placedManagerClient.ts";
import {
  AgentCreateLock,
  PlacedManagerAuthority,
  type ValidatedPlacedManager,
} from "./placedManagerAuthority.ts";
import { McpServer } from "effect/unstable/ai";

import { AgentAdmission } from "../../../agentMachines/admission.ts";
import { capacityWake } from "../../../agentMachines/launchCheck.ts";
import { type RemoteAgentRecord } from "../../../agentMachines/RemoteAgentStore.ts";
import {
  RemoteAgentError,
  RemoteAgents,
  remoteSettlementBlockedByWork,
} from "../../../agentMachines/RemoteAgents.ts";
import { makeAgentPushQueries } from "../../../orchestration/agentPushes.ts";
import { handOverResults } from "../../../orchestration/resultHandover.ts";
import { AgentLineage } from "../../../orchestration/agentLineage.ts";
import {
  agentCreateIds,
  agentDeliveryStartId,
  agentStopId,
} from "../../../orchestration/agentProtocol.ts";
import {
  OrchestrationCommandPreviouslyRejectedError,
  OrchestrationThreadSettleBlockedError,
} from "../../../orchestration/Errors.ts";
import * as OrchestrationEngine from "../../../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { threadHasQueuedTurnStart } from "../../../orchestration/ThreadSettlementPolicy.ts";
import { isAsleep } from "../../../orchestration/sessionStop.ts";
import { ProjectionProjectRepositoryLive } from "../../../persistence/Layers/ProjectionProjects.ts";
import { ProjectionThreadMessageRepositoryLive } from "../../../persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionTurnRepositoryLive } from "../../../persistence/Layers/ProjectionTurns.ts";
import { ProjectionThreadMessageRepository } from "../../../persistence/Services/ProjectionThreadMessages.ts";
import { ProjectionTurnRepository } from "../../../persistence/Services/ProjectionTurns.ts";
import { makePlacedAgentContextLoader } from "../../../provider/placedAgentContext.ts";
import * as ProviderRegistry from "../../../provider/Services/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  agentRefCandidates,
  agentRequestTurns,
  agentThreadIdFromDigest,
  capAgentReadTurns,
  hasPendingTurnStart,
  heldRequestIds,
  inFlightRequestId,
  resolveAgentModel,
  resolveAgentRef,
  stricterRuntimeMode,
} from "./agentScope.ts";
import { makeScheduleHandlers } from "./scheduleHandlers.ts";
import { makeStatusHandlers } from "./statusHandlers.ts";
import { OrchestrationEventStoreLive } from "../../../persistence/Layers/OrchestrationEventStore.ts";
import { makeTaskHandlers } from "./taskHandlers.ts";
import {
  AgentAmbiguousError,
  AgentBusyError,
  AgentNotFoundError,
  AgentsToolkit,
  AgentsUnavailableError,
  AgentToolFailedError,
  ClientRequestIdConflictError,
  NotYourAgentError,
  StandingAgentNotAllowedError,
  UnknownModelError,
  type AgentCreateInput,
  type AgentCreateResult,
  type AgentPhase,
} from "./tools.ts";

const isRemoteManager = (record: RemoteAgentRecord) =>
  "manager" in record && record.manager === true;

type Manager =
  | ValidatedPlacedManager
  | {
      readonly invocation: McpInvocationContext.McpInvocationScope;
      readonly environmentId: McpInvocationContext.McpInvocationScope["environmentId"];
      readonly caller: OrchestrationThreadShell;
      readonly project: OrchestrationProjectShell;
      readonly role: AgentManagerRole;
    };

const readFailed = (cause: unknown) =>
  new AgentToolFailedError({ detail: "Could not read this Project's threads.", cause });

// A launch refused for memory. The caller can retry the same create later.
class CapacityWait extends AgentToolFailedError {}
const capacityFailure = (detail: string, wake?: true) =>
  wake ? new CapacityWait({ detail }) : new AgentToolFailedError({ detail });
const isCapacityWait = Schema.is(Schema.instanceOf(CapacityWait));

// Handlers built for separate connections share the same server's create guard.
interface PendingCreate {
  readonly input: AgentCreateInput;
  readonly manager: Manager;
  readonly result: Deferred.Deferred<AgentCreateResult | null>;
}
const pendingCreates = new WeakMap<Set<string>, Map<string, PendingCreate>>();

const START_FAILED = "Could not start the agent.";

const isPreviouslyRejected = Schema.is(OrchestrationCommandPreviouslyRejectedError);
const isSettleBlocked = Schema.is(OrchestrationThreadSettleBlockedError);

/** Keeps interrupts as interrupts; any other dispatch failure becomes a tool error. */
const dispatchFailed =
  (detail: string) =>
  <E>(cause: Cause.Cause<E>): Effect.Effect<never, AgentToolFailedError> =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.failCause(cause as Cause.Cause<never>)
      : Effect.fail(new AgentToolFailedError({ detail, cause }));

export const makeAgentHandlers = Effect.gen(function* () {
  const admission = Option.getOrNull(yield* Effect.serviceOption(AgentAdmission));
  const engine = yield* OrchestrationEngine.OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const lineage = yield* AgentLineage;
  const turnRows = yield* ProjectionTurnRepository;
  const messageRows = yield* ProjectionThreadMessageRepository;
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const deliveries = Option.getOrNull(Option.map(sql, makeAgentPushQueries));
  const crypto = yield* Crypto.Crypto;
  // Protect clientRequestId lookups and their durable placement records.
  const { lock: createLock, active } = yield* AgentCreateLock;
  const pending = pendingCreates.get(active) ?? new Map<string, PendingCreate>();
  pendingCreates.set(active, pending);
  const scheduleHandlers = yield* makeScheduleHandlers;
  const statusHandlers = yield* makeStatusHandlers;
  const taskHandlers = yield* makeTaskHandlers;
  const remote = yield* RemoteAgents;
  const placedAgentContext = yield* makePlacedAgentContextLoader;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const randomUuid = crypto.randomUUIDv4.pipe(Effect.orDie);

  const dispatch = (command: OrchestrationCommand, detail: string) =>
    engine.dispatch(command).pipe(Effect.catchCause(dispatchFailed(detail)));

  /**
   * Dispatches a create step. With a clientRequestId the ids repeat, so a step
   * the engine rejected once is rejected on every retry: the caller needs a new id.
   */
  const dispatchCreateStep = (
    command: OrchestrationCommand,
    estimate?: AgentWorkloadEstimate,
    role?: "manager" | "standing" | "worker",
  ) =>
    engine
      .dispatch(command, {
        ...(estimate ? { agentEstimate: estimate } : {}),
        ...(role ? { agentExecutionRole: role } : {}),
      })
      .pipe(
        Effect.catchCause((cause) => {
          const error = Cause.findErrorOption(cause);
          if (Option.isSome(error) && error.value._tag === "AgentCapacityDeferred")
            return Effect.fail(
              capacityFailure(error.value.detail, capacityWake(error.value.detail)),
            );
          return Option.isSome(error) && isPreviouslyRejected(error.value)
            ? Effect.fail(
                new AgentToolFailedError({
                  detail: `${START_FAILED} An earlier call with this clientRequestId was rejected (${error.value.detail}). Use a new clientRequestId.`,
                  cause: error.value,
                }),
              )
            : dispatchFailed(START_FAILED)(cause);
        }),
      );

  const localManager = Effect.fnUntraced(function* (threadId: ThreadId) {
    const caller = yield* snapshots.getThreadShellById(threadId).pipe(Effect.mapError(readFailed));
    if (Option.isNone(caller) || caller.value.archivedAt != null)
      return yield* new AgentsUnavailableError();
    const project = yield* snapshots
      .getProjectShellById(caller.value.projectId)
      .pipe(Effect.mapError(readFailed));
    if (Option.isNone(project)) return yield* new AgentsUnavailableError();
    let role = agentManagerRole(project.value, caller.value);
    if (role === null) {
      if (Option.isNone(sql) || project.value.assistant != null || caller.value.pinnedAt == null)
        return yield* new AgentsUnavailableError();
      const identity = yield* verifiedRemoteManager(sql.value, threadId);
      if (!identity) return yield* new AgentsUnavailableError();
      role = "standing";
    }
    return { caller: caller.value, project: project.value, role };
  });

  const requireManager = Effect.fn("AgentsToolkit.requireManager")(function* () {
    const authority = yield* Effect.serviceOption(PlacedManagerAuthority);
    if (Option.isSome(authority)) return yield* authority.value.validate;
    const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    if (Option.isNone(scope)) return yield* new AgentsUnavailableError();
    const invocation = yield* McpInvocationContext.requireMcpCapability("agents").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope.value),
    );
    const local = yield* localManager(invocation.threadId);
    return { ...local, invocation, environmentId: invocation.environmentId } satisfies Manager;
  });

  const requireCurrentManager = Effect.fnUntraced(function* (original: Manager) {
    const current = yield* requireManager();
    if (
      current.environmentId !== original.environmentId ||
      current.project.id !== original.project.id ||
      current.caller.id !== original.caller.id ||
      current.caller.createdAt !== original.caller.createdAt ||
      current.caller.runtimeMode !== original.caller.runtimeMode ||
      current.role !== original.role ||
      (current.role === "standing" && current.caller.pinnedAt !== original.caller.pinnedAt) ||
      (current.invocation === null
        ? original.invocation !== null ||
          current.machineId !== original.machineId ||
          current.peerProjectId !== original.peerProjectId
        : original.invocation === null)
    )
      return yield* new AgentsUnavailableError();
    return current;
  });

  const recheckAuthority = (manager: Manager) =>
    (manager.invocation === null
      ? manager.revalidate
      : requireCurrentManager(manager).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, manager.invocation),
        )
    ).pipe(
      Effect.asVoid,
      Effect.mapError(
        () => new RemoteAgentError({ detail: "Agent management authority changed." }),
      ),
    );

  const lifecycleOptions = (manager: Manager, archive: boolean) => ({
    archive,
    oneOffOnly: manager.role !== "coordinator",
    authorize: recheckAuthority(manager),
  });

  /**
   * Whether `manager` manages each of `threads`. Creators are read only for a
   * standing manager, and only for threads it could have created: each read
   * walks that thread's event stream, so callers narrow `threads` first.
   */
  const managesThread = Effect.fn("AgentsToolkit.managesThread")(function* (
    manager: Manager,
    threads: ReadonlyArray<OrchestrationThreadShell>,
  ) {
    const creators = new Map<ThreadId, ThreadId | null>();
    if (manager.role === "standing") {
      for (const thread of threads) {
        if (
          thread.projectId === manager.project.id &&
          thread.pinnedAt == null &&
          thread.id !== manager.caller.id &&
          thread.id !== manager.project.assistant?.coordinatorThreadId
        ) {
          creators.set(
            thread.id,
            yield* lineage.creatorOf(thread.id).pipe(Effect.mapError(readFailed)),
          );
        }
      }
    }
    return (thread: OrchestrationThreadShell) =>
      canManageAgent(manager.project, manager.caller, {
        ...thread,
        createdByThreadId: creators.get(thread.id) ?? null,
      });
  });

  const remoteAsManaged = (record: RemoteAgentRecord) => ({
    id: ThreadId.make(record.threadId),
    projectId: ProjectId.make(record.homeProjectId),
    pinnedAt: isRemoteManager(record) ? record.createdAt : null,
    createdByThreadId: ThreadId.make(record.creatorThreadId),
  });

  /**
   * An agent a tool names: a local thread, or one the registry knows on a
   * linked machine. Local wins a title unless a remote agent the caller manages
   * has the same title too, which is ambiguous like two local ones.
   */
  const requireTarget = Effect.fn("AgentsToolkit.requireTarget")(function* (
    manager: Manager,
    ref: string,
  ) {
    const found = yield* remote.find({ projectId: manager.project.id, ref });
    const managed = found.filter(
      (record) =>
        record.homeProjectId === manager.project.id &&
        canManageAgent(manager.project, manager.caller, remoteAsManaged(record)),
    );
    const snapshot = yield* snapshots.getShellSnapshot().pipe(Effect.mapError(readFailed));
    const candidates = agentRefCandidates(ref, {
      threads: snapshot.threads,
      projectId: manager.project.id,
    });
    const byRemoteId = found.find((record) => record.threadId === ref.trim());
    if (byRemoteId !== undefined) {
      return managed.includes(byRemoteId)
        ? ({ kind: "remote", record: byRemoteId } as const)
        : yield* new NotYourAgentError({ agent: ref });
    }
    const canManage = yield* managesThread(manager, candidates);
    const resolved = resolveAgentRef(ref, {
      threads: candidates,
      projectId: manager.project.id,
      canManage,
    });
    switch (resolved.kind) {
      case "found":
        return managed.length > 0
          ? yield* new AgentAmbiguousError({ agent: ref })
          : ({ kind: "local", thread: resolved.thread } as const);
      case "ambiguous":
        return yield* new AgentAmbiguousError({ agent: ref });
      case "not-yours":
      case "not-found":
        if (managed.length === 1) return { kind: "remote", record: managed[0]! } as const;
        if (managed.length > 1) return yield* new AgentAmbiguousError({ agent: ref });
        if (resolved.kind === "not-yours" || found.length > 0) {
          return yield* new NotYourAgentError({ agent: ref });
        }
        return yield* new AgentNotFoundError({ agent: ref });
    }
  });

  const lifecycleGuard = (manager: Manager, agent: OrchestrationThreadShell) => ({
    projectId: manager.project.id,
    createdAt: agent.createdAt,
    oneOffOnly: manager.role === "standing",
    localCaller: { id: manager.caller.id, createdAt: manager.caller.createdAt },
  });

  const currentLocalTarget = Effect.fn("AgentsToolkit.currentLocalTarget")(function* (
    manager: Manager,
    agent: OrchestrationThreadShell,
  ) {
    const current = yield* requireCurrentManager(manager);
    const thread = Option.getOrNull(
      yield* snapshots.getThreadShellById(agent.id).pipe(Effect.mapError(readFailed)),
    );
    if (
      !thread ||
      thread.archivedAt != null ||
      thread.createdAt !== agent.createdAt ||
      !(yield* managesThread(current, [thread]))(thread)
    )
      return yield* new NotYourAgentError({ agent: agent.id });
    return thread;
  });

  const toolFailed = (error: RemoteAgentError) =>
    capacityFailure(error.detail, error.capacityDeferred);

  /** The Project's coordinator, or the caller when it is the coordinator or the thread is gone. */
  const resolveCoordinator = Effect.fn("AgentsToolkit.resolveCoordinator")(function* (
    manager: Manager,
  ) {
    const coordinatorId = manager.project.assistant?.coordinatorThreadId;
    if (manager.role === "coordinator" || coordinatorId === undefined) return manager.caller;
    return Option.getOrElse(
      yield* snapshots.getThreadShellById(coordinatorId).pipe(Effect.mapError(readFailed)),
      () => manager.caller,
    );
  });

  /** A first message no turn has adopted yet reads as starting: the cap already counts it. */
  const phaseOf = (manager: Manager, thread: OrchestrationThreadShell, now: string): AgentPhase => {
    const phase = projectThreadAwareness({
      environmentId: manager.environmentId,
      project: manager.project,
      thread,
    })?.phase;
    const busy =
      phase === "starting" ||
      phase === "running" ||
      phase === "waiting_for_approval" ||
      phase === "waiting_for_input";
    if (!busy && threadHasQueuedTurnStart(thread, now)) return "starting";
    return phase ?? "idle";
  };

  /**
   * Pins a standing agent, then sends its first message. Both ids are derived
   * from the create's, so a retry that repeats a step the engine already
   * accepted gets the same receipt back instead of a duplicate.
   */
  const pinAndStart = (input: {
    readonly manager: Manager;
    readonly ids: ReturnType<typeof agentCreateIds>;
    readonly assignmentContext: AssignmentContext | undefined;
    readonly requiredModel: string | undefined;
    readonly threadId: ThreadId;
    readonly pin: boolean;
    readonly estimate: AgentWorkloadEstimate | undefined;
    readonly message: string;
    readonly runtimeMode: RuntimeMode;
    readonly createdAt: string;
  }) =>
    Effect.gen(function* () {
      const { caller } = input.manager;
      if (input.pin) {
        yield* dispatchCreateStep({
          type: "thread.pin",
          commandId: CommandId.make(input.ids.pinCommandId),
          threadId: input.threadId,
        });
      }
      yield* dispatchCreateStep(
        {
          type: "thread.turn.start",
          commandId: CommandId.make(input.ids.startCommandId),
          threadId: input.threadId,
          message: {
            messageId: MessageId.make(input.ids.messageId),
            role: "user",
            text: input.message,
            attachments: [],
            source: {
              kind: "agent",
              assignmentVersion: 1,
              ...(input.assignmentContext ? { assignmentContext: input.assignmentContext } : {}),
              ...(input.requiredModel ? { requiredModel: input.requiredModel } : {}),
              threadId: caller.id,
              threadTitle: caller.title,
              replyTo: caller.id,
            },
          },
          runtimeMode: input.runtimeMode,
          interactionMode: "default",
          createdAt: input.createdAt,
        },
        input.estimate,
      );
    });

  const handlers = AgentsToolkit.of({
    ...scheduleHandlers,
    ...statusHandlers,
    ...taskHandlers,
    cp_agent_create: (input) =>
      Effect.gen(function* () {
        const initial = yield* requireManager();
        if (input.manager === true && input.standing === false)
          return yield* new AgentToolFailedError({
            detail: "A manager must be pinned. Omit standing or set it to true.",
          });
        const requestId = input.clientRequestId ?? (yield* randomUuid);
        const ids = agentCreateIds(initial.caller.id, requestId);
        const threadId = ThreadId.make(
          input.clientRequestId === undefined
            ? yield* randomUuid
            : agentThreadIdFromDigest(
                yield* crypto
                  .digest("SHA-256", new TextEncoder().encode(ids.threadIdSeed))
                  .pipe(Effect.orDie),
              ),
        );

        const role = input.manager ? "manager" : input.standing ? "standing" : "worker";
        const pin = role !== "worker";
        const roleConflict = () =>
          new AgentToolFailedError({
            detail: "Retry with the original agent role and clientRequestId.",
          });
        let estimate = input.estimate;
        let createdHere = false;
        let dispatchedTo: string | undefined;
        let namedWait: { machineId: string; peerProjectId: string | null } | undefined;
        const planFor = Effect.fnUntraced(function* (
          manager: Manager,
          requested: string | undefined,
          refused?: ReadonlyMap<string, string>,
        ) {
          const { project } = manager;
          const baseModel =
            project.defaultModelSelection ?? (yield* resolveCoordinator(manager)).modelSelection;
          return yield* remote
            .plan({
              project: {
                id: project.id,
                title: project.title,
                workspaceRoot: project.workspaceRoot,
                baseModel,
                ...(role === "manager" ? { manager: true as const } : {}),
                requestedModel: input.model,
                estimate,
                repositoryIdentity: project.repositoryIdentity,
              },
              requested,
              ...(refused?.size ? { refused } : {}),
            })
            .pipe(Effect.mapError((error) => new AgentToolFailedError({ detail: error.detail })));
        });

        const attempt = Effect.gen(function* () {
          const manager = initial;
          const { caller, project } = manager;
          if (pin && manager.role !== "coordinator")
            return yield* new StandingAgentNotAllowedError();

          const requireLocalReceipt = Effect.fnUntraced(function* (
            thread: OrchestrationThreadShell,
          ) {
            const original = admission
              ? yield* admission.creationRole(threadId).pipe(Effect.mapError(readFailed))
              : undefined;
            if (
              (admission && (original ?? "worker") !== role) ||
              (!admission && role === "manager")
            )
              return yield* roleConflict();
            if (
              role === "manager" &&
              (thread.projectId !== project.id ||
                thread.archivedAt != null ||
                !isStandingAgent(project, thread) ||
                (yield* lineage.creatorOf(threadId).pipe(Effect.mapError(readFailed))) !==
                  caller.id)
            )
              return yield* roleConflict();
          });
          const matchesRemoteReceipt = (record: RemoteAgentRecord) =>
            record.threadId === threadId &&
            record.homeProjectId === project.id &&
            record.creatorThreadId === caller.id &&
            role !== "standing" &&
            isRemoteManager(record) === (role === "manager");
          let replayLocal = false;
          let replayRemote = false;
          let recoveredStart: RemoteAgentRecord | null = null;
          let projectContext: { readonly text: string | undefined } | undefined;
          // The other machine's Project is a bare checkout: ship this one's context.
          const ensureProjectContext = Effect.gen(function* () {
            projectContext ??= {
              text: yield* placedAgentContext({
                ...(role === "manager" ? { manager: true as const } : {}),
                project,
                threadId,
                title: input.title,
                message: input.message,
                homeLabel: yield* remote.homeLabel,
              }),
            };
          });
          const awaitsFirstMessage = (record: RemoteAgentRecord) =>
            record.state === "pending" &&
            !record.firstMessageAccepted &&
            !record.stoppingAt &&
            !record.waitId;
          /**
           * Whether this create can send a first message to a linked machine. A
           * guess for loading the context early: the launch below decides.
           */
          const mayStartLinked = Effect.gen(function* () {
            if (role === "standing") return false;
            if (input.clientRequestId !== undefined) {
              const linked = yield* remote.get(threadId);
              if (Option.isSome(linked)) return awaitsFirstMessage(linked.value);
              if (Option.isSome(yield* snapshots.getThreadShellById(threadId))) return false;
            }
            if (input.machine !== undefined)
              return input.machine.trim().toLowerCase() !== LOCAL_AGENT_MACHINE;
            return (yield* serverSettings.getSettings).agentPlacement.mode !== "local";
          });

          const createLocal = (note: string | undefined) =>
            createLock
              .withPermits(1)(
                Effect.gen(function* () {
                  if (input.clientRequestId !== undefined) {
                    // Another invocation can finish planning against a different offer.
                    // Once a destination is recorded, a retry must follow that record.
                    if (Option.isSome(yield* remote.get(threadId)))
                      return yield* new AgentToolFailedError({
                        detail:
                          "This request already has a linked destination. Retry with the same clientRequestId.",
                      });
                    const existing = yield* snapshots
                      .getThreadShellById(threadId)
                      .pipe(Effect.mapError(readFailed));
                    if (
                      (replayLocal || dispatchedTo === LOCAL_AGENT_MACHINE) &&
                      Option.isNone(existing)
                    )
                      return yield* new AgentToolFailedError({
                        detail: "The original local agent is no longer available.",
                      });
                    if (Option.isSome(existing)) {
                      yield* requireCurrentManager(manager);
                      if (existing.value.title !== input.title) {
                        return yield* new ClientRequestIdConflictError({
                          clientRequestId: requestId,
                          threadId,
                        });
                      }
                      yield* requireLocalReceipt(existing.value);
                      // The earlier call stopped after creating the thread (a cancel
                      // or a crash): finish it, or the agent never gets its message.
                      if (existing.value.latestUserMessageAt === null) {
                        const shell = existing.value;
                        if (input.model) {
                          const selected = resolveAgentModel({
                            requested: input.model,
                            base: shell.modelSelection,
                            providers: yield* registry.getProviders,
                          });
                          if (
                            selected.kind === "unknown" ||
                            selected.modelSelection.model !== shell.modelSelection.model
                          )
                            return yield* new ClientRequestIdConflictError({
                              clientRequestId: requestId,
                              threadId,
                            });
                        }
                        if (
                          shell.projectId !== project.id ||
                          shell.archivedAt != null ||
                          shell.latestTurn != null ||
                          isRunningAgent(shell) ||
                          (yield* lineage.creatorOf(threadId).pipe(Effect.mapError(readFailed))) !==
                            caller.id ||
                          (yield* turnRows
                            .listByThreadId({ threadId })
                            .pipe(Effect.mapError(readFailed))).length ||
                          (deliveries &&
                            (yield* deliveries
                              .hasHeldDelivery(threadId)
                              .pipe(Effect.mapError(readFailed))))
                        )
                          return yield* new AgentToolFailedError({
                            detail: "The original agent is no longer an empty owned thread.",
                          });
                        if (admission && !estimate)
                          estimate = yield* admission
                            .creationEstimate(threadId)
                            .pipe(Effect.mapError(readFailed));
                        const createdAt = yield* nowIso;
                        yield* requireCurrentManager(manager);
                        yield* Effect.uninterruptible(
                          pinAndStart({
                            assignmentContext: input.assignmentContext,
                            requiredModel: input.model ? shell.modelSelection.model : undefined,
                            manager,
                            ids,
                            threadId,
                            estimate,
                            pin: role === "standing" && existing.value.pinnedAt == null,
                            message: input.message,
                            runtimeMode: existing.value.runtimeMode,
                            createdAt,
                          }),
                        );
                      }
                      return {
                        threadId,
                        title: existing.value.title,
                        runtimeMode: existing.value.runtimeMode,
                        created: createdHere,
                      };
                    }
                    // Created before but no longer live: archived or deleted.
                    if (
                      (yield* lineage.creatorOf(threadId).pipe(Effect.mapError(readFailed))) !==
                      null
                    ) {
                      return yield* new AgentToolFailedError({
                        detail:
                          "The agent this clientRequestId started was archived or deleted. Use a new clientRequestId.",
                      });
                    }
                  }

                  const coordinator = yield* resolveCoordinator(manager);
                  const model = resolveAgentModel({
                    requested: input.model,
                    base: project.defaultModelSelection ?? coordinator.modelSelection,
                    providers: yield* registry.getProviders,
                  });
                  if (model.kind === "unknown") {
                    return yield* new UnknownModelError({
                      model: input.model ?? "",
                      available: model.available,
                    });
                  }
                  // Never looser than the caller, whatever it asks for.
                  const runtimeMode = stricterRuntimeMode(
                    input.runtimeMode ??
                      stricterRuntimeMode(coordinator.runtimeMode, caller.runtimeMode),
                    caller.runtimeMode,
                  );

                  const createdAt = yield* nowIso;
                  yield* requireCurrentManager(manager);

                  // A cancelled call must not leave an agent created without its
                  // first message, so the three dispatches run to the end.
                  yield* Effect.uninterruptible(
                    Effect.gen(function* () {
                      yield* dispatchCreateStep(
                        {
                          type: "thread.create",
                          commandId: CommandId.make(ids.createCommandId),
                          threadId,
                          projectId: project.id,
                          title: input.title,
                          modelSelection: model.modelSelection,
                          runtimeMode,
                          interactionMode: "default",
                          branch: null,
                          worktreePath: null,
                          createdAt,
                          createdByThreadId: caller.id,
                        },
                        estimate,
                        role,
                      );
                      createdHere = true;
                      yield* pinAndStart({
                        assignmentContext: input.assignmentContext,
                        requiredModel: input.model ? model.modelSelection.model : undefined,
                        manager,
                        ids,
                        threadId,
                        estimate,
                        pin,
                        message: input.message,
                        runtimeMode,
                        createdAt,
                      });
                    }),
                  );
                  // Returns at once: the result arrives later as a message.
                  return { threadId, title: input.title, runtimeMode, created: true };
                }),
              )
              .pipe(
                Effect.tapError((error) =>
                  Effect.sync(() => {
                    if (isCapacityWait(error)) dispatchedTo = LOCAL_AGENT_MACHINE;
                  }),
                ),
                Effect.map((result) => ({
                  ...result,
                  machineLabel: null,
                  ...(note === undefined ? {} : { placement: note }),
                })),
              );

          // Automatic peers that refused this request's create for capacity, by id.
          const refused = new Map<string, string>();
          /** Where this agent runs: here, or a linked machine the settings allow. */
          const route = Effect.gen(function* () {
            const named = namedWait?.machineId ?? input.machine?.trim();
            const asksForLocal = named !== undefined && named.toLowerCase() === LOCAL_AGENT_MACHINE;
            // A receipt replay follows the original destination. A waiter must
            // also recheck readiness, settings and Project identity before retrying.
            let recorded: string | undefined;
            let recordedProject: string | undefined;
            if (input.clientRequestId !== undefined) {
              const linked = yield* remote.get(threadId);
              if (Option.isSome(linked)) {
                estimate ??= linked.value.estimate;

                const record = linked.value;
                if (!matchesRemoteReceipt(record)) return yield* roleConflict();
                replayRemote = true;
                // Historical open records may predate firstMessageAccepted.
                // RemoteAgents.start only returns the record for these states.
                if (record.firstMessageAccepted || record.state !== "pending")
                  return { kind: "remote-retry" } as const;
                if (record.stoppingAt || record.waitId)
                  return yield* new AgentToolFailedError({
                    detail: "The linked request is no longer pending.",
                  });
                if (record.createAttempted !== false) {
                  recoveredStart = yield* remote
                    .recoverStart(record, ids.messageId)
                    .pipe(Effect.mapError(toolFailed));
                  if (recoveredStart) return { kind: "remote-retry" } as const;
                }
                recorded = record.machineId;
                recordedProject = record.peerProjectId;
              } else {
                const local = yield* snapshots
                  .getThreadShellById(threadId)
                  .pipe(Effect.mapError(readFailed));
                if (Option.isSome(local)) {
                  yield* requireLocalReceipt(local.value);
                  replayLocal = true;
                  if (local.value.latestUserMessageAt !== null)
                    return { kind: "local", note: undefined } as const;
                  if (admission && !estimate)
                    estimate = yield* admission
                      .creationEstimate(threadId)
                      .pipe(Effect.mapError(readFailed));
                  recorded = LOCAL_AGENT_MACHINE;
                }
              }
            }
            if (dispatchedTo !== undefined && dispatchedTo !== recorded)
              return yield* new AgentToolFailedError({
                detail: "The original capacity reservation destination is no longer available.",
              });
            if (role === "standing") {
              if (recordedProject !== undefined || (named !== undefined && !asksForLocal)) {
                return yield* new AgentToolFailedError({
                  detail: 'A standing agent runs on this machine. Omit machine, or use "local".',
                });
              }
              return { kind: "local", note: undefined } as const;
            }
            const plan = yield* planFor(manager, named, named === undefined ? refused : undefined);
            if (plan.decision.kind === "rejected") {
              // Resolve the label once, even before a shell or receipt exists.
              namedWait ??= plan.namedWait;
              return yield* capacityFailure(plan.decision.detail, plan.decision.capacityDeferred);
            }
            if (named !== undefined)
              namedWait ??= {
                machineId: plan.decision.machineId,
                peerProjectId: plan.peerProjectId,
              };
            if (
              namedWait &&
              (plan.decision.machineId !== namedWait.machineId ||
                plan.peerProjectId !== namedWait.peerProjectId)
            )
              return yield* new AgentToolFailedError({
                detail: "The named destination changed while waiting for capacity.",
              });
            if (
              recorded &&
              (plan.decision.machineId !== recorded ||
                (recordedProject !== undefined && recordedProject !== plan.peerProjectId))
            )
              return yield* new AgentToolFailedError({
                detail: "The recorded destination changed while waiting for capacity.",
              });
            if (recordedProject !== undefined) return { kind: "remote-retry" } as const;
            if (plan.decision.machineId === LOCAL_AGENT_MACHINE) {
              return { kind: "local", note: plan.decision.note } as const;
            }
            if (plan.peerProjectId === null) {
              return yield* new AgentToolFailedError({
                detail: `${plan.decision.label} has no matching Project.`,
              });
            }
            return {
              kind: "remote",
              note: plan.decision.note,
              machineId: plan.decision.machineId,
              machineLabel: plan.decision.label,
              peerProjectId: plan.peerProjectId,
              // An explicit machine never falls back.
              fallbackAllowed: named === undefined && plan.allowLocalFallback,
            } as const;
          });

          const createRemote = (target: {
            readonly machineId: string;
            readonly machineLabel: string;
            readonly peerProjectId: string;
            readonly automatic?: boolean;
          }) =>
            Effect.gen(function* () {
              const homeLabel = yield* remote.homeLabel;
              const coordinator = yield* resolveCoordinator(manager);
              const runtimeMode = stricterRuntimeMode(
                input.runtimeMode ??
                  stricterRuntimeMode(coordinator.runtimeMode, caller.runtimeMode),
                caller.runtimeMode,
              );
              const createdAt = yield* nowIso;
              const request = {
                ...(role === "manager" ? { manager: true as const } : {}),
                machineId: target.machineId,
                machineLabel: target.machineLabel,
                peerProjectId: target.peerProjectId,
                ...(target.automatic ? { automatic: true } : {}),
                home: {
                  machineId: manager.environmentId,
                  project: {
                    id: project.id,
                    title: project.title,
                    workspaceRoot: project.workspaceRoot,
                  },
                  label: homeLabel,
                },
                creator: { id: caller.id, title: caller.title },
                ids,
                threadId,
                title: input.title,
                message: input.message,
                assignmentContext: input.assignmentContext,
                ...(projectContext?.text ? { projectContext: projectContext.text } : {}),
                runtimeMode,
                baseModel: project.defaultModelSelection ?? coordinator.modelSelection,
                requestedModel: input.model,
                estimate,
                createdAt,
              };
              // Only the authorization check and the record are under the lock: the peer calls are slow.
              const reserved = yield* createLock.withPermits(1)(
                Effect.gen(function* () {
                  const found = yield* remote.get(threadId);
                  if (Option.isSome(found) && found.value.title !== input.title) {
                    return yield* new ClientRequestIdConflictError({
                      clientRequestId: input.clientRequestId ?? "",
                      threadId,
                    });
                  }
                  if (Option.isSome(found) && !matchesRemoteReceipt(found.value))
                    return yield* roleConflict();
                  yield* requireCurrentManager(manager);
                  if (
                    Option.isSome(found) &&
                    found.value.state === "pending" &&
                    (found.value.machineId !== target.machineId ||
                      found.value.peerProjectId !== target.peerProjectId ||
                      found.value.stoppingAt ||
                      found.value.waitId)
                  )
                    return yield* new AgentToolFailedError({
                      detail:
                        "The linked destination changed or stopped while waiting for capacity.",
                    });
                  if (Option.isNone(found)) {
                    if (replayRemote || dispatchedTo !== undefined)
                      return yield* new AgentToolFailedError({
                        detail: "The original linked destination is no longer available.",
                      });
                    if (
                      input.clientRequestId !== undefined &&
                      Option.isSome(
                        yield* snapshots
                          .getThreadShellById(threadId)
                          .pipe(Effect.mapError(readFailed)),
                      )
                    )
                      return yield* new AgentToolFailedError({
                        detail:
                          "This request already has a local destination. Retry with the same clientRequestId.",
                      });
                  }
                  return yield* remote
                    .reserve(request)
                    .pipe(
                      Effect.mapError(
                        (error) => new AgentToolFailedError({ detail: error.detail }),
                      ),
                    );
                }),
              );
              if (!matchesRemoteReceipt(reserved.record)) return yield* roleConflict();
              if (!reserved.existed) createdHere = true;
              const record = yield* Effect.uninterruptible(
                remote.start(
                  request,
                  recoveredStart ?? reserved.record,
                  manager.invocation === null ? undefined : recheckAuthority(manager),
                ),
              ).pipe(
                Effect.tapError((error) =>
                  Effect.sync(() => {
                    if (error.capacityDeferred) dispatchedTo = reserved.record.machineId;
                  }),
                ),
              );
              return {
                threadId,
                title: input.title,
                runtimeMode: record.runtimeMode,
                created: createdHere,
                machineLabel: record.machineLabel,
              };
            });

          // Reads every memory file, so not under the launch lock. Everything that
          // allows or refuses this launch is still checked there, after the reads,
          // so a failure here only means the context loads there instead.
          yield* mayStartLinked.pipe(
            Effect.flatMap((may) => (may ? ensureProjectContext : Effect.void)),
            Effect.catchCause(() => Effect.void),
          );

          // Plan and start under one launch decision: the next plan reads capacity only
          // after this start was accepted or refused.
          return yield* remote.launching(
            Effect.gen(function* () {
              // A peer that refuses the create before committing it leaves nothing
              // behind, so rerank the rest. Each round excludes one more peer.
              for (;;) {
                const routed = yield* route;
                if (routed.kind === "local") return yield* createLocal(routed.note);
                if (routed.kind === "remote-retry") {
                  const record = yield* remote.get(threadId);
                  if (Option.isNone(record))
                    return yield* new AgentToolFailedError({
                      detail: "The original linked destination is no longer available.",
                    });
                  if (!matchesRemoteReceipt(record.value)) return yield* roleConflict();
                  if (awaitsFirstMessage(record.value)) yield* ensureProjectContext;
                  return yield* createRemote(record.value).pipe(
                    Effect.catchTag("RemoteAgentError", (error) => Effect.fail(toolFailed(error))),
                  );
                }
                // Already loaded unless the settings or the record changed since.
                yield* ensureProjectContext;
                const automatic = input.machine === undefined && namedWait === undefined;
                const outcome = yield* createRemote({ ...routed, automatic }).pipe(
                  Effect.map((result) => ({
                    result:
                      routed.note === undefined ? result : { ...result, placement: routed.note },
                  })),
                  Effect.catchTag("RemoteAgentError", (error) =>
                    Effect.gen(function* () {
                      if (error.createRefused && automatic && !refused.has(routed.machineId))
                        return { refusedBy: routed, detail: error.detail };
                      if (error.stage === "create" && routed.fallbackAllowed)
                        return {
                          result: yield* createLocal(
                            `Could not start on ${routed.machineLabel}: ${error.detail} Started on this machine instead.`,
                          ),
                        };
                      return yield* Effect.fail(toolFailed(error));
                    }),
                  ),
                );
                if ("result" in outcome) return outcome.result;
                refused.set(outcome.refusedBy.machineId, outcome.detail);
              }
            }),
          );
        });
        // Keep both generated and caller-supplied IDs stable across retries.
        const run = attempt.pipe(
          Effect.mapError((error) =>
            dispatchedTo && dispatchedTo !== LOCAL_AGENT_MACHINE && isCapacityWait(error)
              ? capacityFailure(
                  error.detail +
                    ". Linked thread " +
                    threadId +
                    " is still pending. Retry with the original clientRequestId if supplied.",
                  true,
                )
              : error,
          ),
        );
        if (input.clientRequestId === undefined) return yield* run;
        // Only the owner retries capacity or dispatches. A matching caller can
        // observe success, but must still validate its own current authority.
        const awaitCreate = Effect.fnUntraced(function* (current: PendingCreate) {
          yield* requireCurrentManager(current.manager);
          const accepted = yield* Deferred.await(current.result);
          if (!accepted) return yield* new AgentToolFailedError({ detail: START_FAILED });

          // Recheck the actual destination without reserving or dispatching. The
          // owner can finish a committed start after a Stop or approval change.
          const manager = yield* requireCurrentManager(initial);
          const stopped = () =>
            new AgentToolFailedError({ detail: "The agent changed or stopped while waiting." });
          const linked = accepted.machineLabel !== null;
          const record = linked ? Option.getOrNull(yield* remote.get(threadId)) : null;
          if (linked && !record) return yield* stopped();
          const destination = record?.machineId ?? LOCAL_AGENT_MACHINE;
          const plan = yield* planFor(manager, destination);
          // A fresh CPU or memory shortage still proves approved demand.
          // The accepted start may itself have consumed the last headroom.
          if (plan.decision.kind === "rejected" && plan.decision.capacityDeferred !== true)
            return yield* new AgentToolFailedError({ detail: plan.decision.detail });
          const target =
            plan.decision.kind === "placed"
              ? { machineId: plan.decision.machineId, peerProjectId: plan.peerProjectId }
              : plan.namedWait;
          if (target?.machineId !== destination) return yield* stopped();
          if (record) {
            const latest = Option.getOrNull(yield* remote.get(threadId));
            if (
              !latest ||
              latest.threadId !== threadId ||
              isRemoteManager(latest) !== (role === "manager") ||
              latest.homeProjectId !== manager.project.id ||
              latest.creatorThreadId !== manager.caller.id ||
              latest.machineId !== destination ||
              latest.peerProjectId !== record.peerProjectId ||
              latest.peerProjectId !== target.peerProjectId ||
              latest.state !== "open" ||
              latest.stoppingAt ||
              latest.waitId ||
              latest.handoff ||
              latest.inFlight?.messageId !== ids.messageId ||
              latest.inFlight.suppressed
            )
              return yield* stopped();
          } else {
            // A committed Stop precedes the provider's session projection.
            if (Option.isSome(sql)) {
              const stops = yield* sql.value`
                SELECT 1 FROM orchestration_events
                WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
                  AND event_type IN ('thread.session-stop-requested', 'thread.turn-interrupt-requested')
                LIMIT 1
              `.pipe(Effect.mapError(readFailed));
              if (stops.length > 0) return yield* stopped();
            }
            const child = Option.getOrNull(
              yield* snapshots.getThreadShellById(threadId).pipe(Effect.mapError(readFailed)),
            );
            if (
              !child ||
              child.projectId !== manager.project.id ||
              child.archivedAt != null ||
              child.settledAt != null ||
              (child.session?.status === "stopped" && !isAsleep(child))
            )
              return yield* stopped();
          }
          yield* requireCurrentManager(initial);
          return { ...accepted, created: false };
        });
        const result = yield* Deferred.make<AgentCreateResult | null>();
        const owner = { input, manager: initial, result };
        return yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            if (active.has(threadId)) return pending.get(threadId);
            active.add(threadId);
            pending.set(threadId, owner);
            return owner;
          }),
          (current) =>
            Effect.gen(function* () {
              if (current === owner) return yield* run;
              if (!current || !Equal.equals(current.input, input))
                return yield* new AgentToolFailedError({
                  detail: "This clientRequestId already has a create in progress.",
                });
              return yield* awaitCreate(current).pipe(
                Effect.timeoutOrElse({
                  duration: "6 seconds",
                  orElse: () =>
                    Effect.fail(
                      new AgentToolFailedError({
                        detail:
                          "Waiting for the original create timed out. Retry with the same clientRequestId.",
                      }),
                    ),
                }),
              );
            }),
          (current, exit) =>
            Effect.gen(function* () {
              if (current !== owner) return;
              active.delete(threadId);
              pending.delete(threadId);
              yield* Deferred.succeed(result, Exit.isSuccess(exit) ? exit.value : null);
            }),
        );
      }),

    cp_agent_list: (input) =>
      Effect.gen(function* () {
        const manager = yield* requireManager();
        const snapshot = yield* snapshots.getShellSnapshot().pipe(Effect.mapError(readFailed));
        const now = yield* nowIso;
        const listed = snapshot.threads.filter(
          (thread) =>
            thread.archivedAt === null &&
            (input.includeSettled === true || thread.settledAt === null),
        );
        const canManage = yield* managesThread(manager, listed);
        const local = listed
          .filter((thread) => canManage(thread))
          .map((thread) => ({
            threadId: thread.id,
            title: thread.title,
            standing: isStandingAgent(manager.project, thread),
            phase: phaseOf(manager, thread, now),
            settled: thread.settledAt !== null,
            lastActivityAt: thread.updatedAt,
            machine: null,
          }));
        const onMachines = (yield* remote.list(manager.project.id))
          .filter(
            ({ record }) =>
              (input.includeSettled === true ||
                record.state === "open" ||
                record.state === "pending") &&
              canManageAgent(manager.project, manager.caller, remoteAsManaged(record)),
          )
          .map(({ record, phase }) => ({
            threadId: ThreadId.make(record.threadId),
            title: record.title,
            standing: isRemoteManager(record),
            phase,
            settled: record.state === "settled" || record.state === "lost",
            lastActivityAt: record.lastActivityAt ?? record.createdAt,
            machine: record.machineLabel,
            ...(record.waitId || phase === "stale"
              ? {
                  notice:
                    record.waitId && !record.unreachableSince
                      ? `Verify the original workspace on ${record.machineLabel} under Settings > Connections > Agent machines before resuming.`
                      : `Waiting for ${record.machineLabel}. Wake or reconnect it, then open Settings > Connections > Agent machines to verify the original workspace and resume.`,
                }
              : {}),
          }));
        return { agents: [...local, ...onMachines] };
      }),

    cp_agent_read: (input) =>
      Effect.gen(function* () {
        const manager = yield* requireManager();
        const target = yield* requireTarget(manager, input.agent);
        if (target.kind === "remote") {
          const read = yield* remote
            .read(target.record, input.turns ?? 1)
            .pipe(Effect.mapError(toolFailed));
          return {
            threadId: ThreadId.make(target.record.threadId),
            title: target.record.title,
            phase: read.phase,
            turns: capAgentReadTurns(read.turns),
          };
        }
        const agent = target.thread;
        const turns = yield* turnRows
          .listByThreadId({ threadId: agent.id })
          .pipe(Effect.mapError(readFailed));
        const textOf = (messageId: MessageId | null) =>
          messageId === null
            ? Effect.succeed(Option.none<{ text: string; streaming: boolean }>())
            : messageRows
                .getByMessageId({ messageId })
                .pipe(
                  Effect.mapError(readFailed),
                  Effect.map(
                    Option.flatMap((message) =>
                      message.threadId === agent.id
                        ? Option.some({ text: message.text, streaming: message.isStreaming })
                        : Option.none(),
                    ),
                  ),
                );
        const read = yield* Effect.forEach(agentRequestTurns(turns, input.turns ?? 1), (turn) =>
          Effect.gen(function* () {
            const request = yield* textOf(turn.requestId);
            const result = yield* textOf(turn.resultId);
            return {
              state: turn.state,
              request: Option.match(request, { onNone: () => "", onSome: ({ text }) => text }),
              // The last finished message: a streaming one is still being written.
              result: Option.match(result, {
                onNone: () => null,
                onSome: ({ text, streaming }) => (streaming ? null : text),
              }),
            };
          }),
        );
        return {
          threadId: agent.id,
          title: agent.title,
          phase: phaseOf(manager, agent, yield* nowIso),
          turns: capAgentReadTurns(read),
        };
      }),

    cp_agent_stop: (input) =>
      Effect.gen(function* () {
        const manager = yield* requireManager();
        if (
          Option.isSome(sql) &&
          (yield* hasProgressOrigin(sql.value, manager.caller.id).pipe(Effect.mapError(readFailed)))
        )
          return yield* new AgentsUnavailableError();
        const target = yield* requireTarget(manager, input.agent);
        if (target.kind === "remote") {
          const stopped = yield* remote
            .stop(target.record, lifecycleOptions(manager, input.archive === true))
            .pipe(Effect.mapError(toolFailed));
          return {
            threadId: ThreadId.make(target.record.threadId),
            ...stopped,
          };
        }
        const agent = yield* currentLocalTarget(manager, target.thread);
        const createdAt = yield* nowIso;
        const turns = yield* turnRows
          .listByThreadId({ threadId: agent.id })
          .pipe(Effect.mapError(readFailed));
        const held = heldRequestIds({
          agentId: agent.id,
          managerId: manager.caller.id,
          messages: yield* messageRows
            .listByThreadId({ threadId: agent.id })
            .pipe(Effect.mapError(readFailed)),
          turns,
        });
        const assistant = manager.project.assistant;
        // A Stop closes the queue, so results the agent never read go to the
        // coordinator first. The reactor passes on any that land meanwhile.
        if (deliveries && assistant && assistant.coordinatorThreadId !== agent.id)
          yield* engine.latestSequence.pipe(
            Effect.flatMap((now) => deliveries.listWaitingResults(agent.id, now + 1)),
            Effect.flatMap((results) => handOverResults(engine, assistant, results)),
            Effect.catchCause(
              dispatchFailed("Could not pass this agent's waiting results to the coordinator."),
            ),
          );
        // Before the interrupt, while the agent is still busy: the delivery
        // reactor starts a held message under this same id once the agent is
        // idle, so taking the id first means the message never starts.
        for (const messageId of held) {
          yield* engine
            .dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(agentDeliveryStartId(messageId)),
              threadId: agent.id,
              agentLifecycle: lifecycleGuard(manager, agent),
              activity: {
                id: EventId.make(yield* randomUuid),
                tone: "info",
                kind: "agent-send.dropped",
                summary: "Queued message dropped: the agent was stopped",
                payload: { messageId, stoppedBy: manager.caller.id },
                turnId: null,
                createdAt,
              },
              createdAt,
            })
            .pipe(
              // A start the engine rejected already counts as handled.
              Effect.catchTag("OrchestrationCommandPreviouslyRejectedError", () => Effect.void),
              Effect.catchCause(dispatchFailed("Could not stop the agent.")),
            );
        }
        // A start the provider has not picked up yet still runs unless it is
        // interrupted: the provider reactor handles the start before the stop.
        const working = isRunningAgent(agent) || hasPendingTurnStart(turns);
        if (working) {
          // The stop id names the request whose turn it cuts off, so that
          // request's result is not pushed: the manager asked for the stop.
          // Any other turn (the user's, or a request already finished) keeps
          // its result.
          const requestId = inFlightRequestId({ turns, session: agent.session });
          const request =
            requestId === null
              ? Option.none()
              : yield* messageRows
                  .getByMessageId({ messageId: requestId })
                  .pipe(Effect.mapError(readFailed));
          const ownRequest = Option.filter(
            request,
            (message) =>
              message.threadId === agent.id &&
              message.source?.kind === "agent" &&
              message.source.replyTo === manager.caller.id,
          );
          yield* dispatch(
            {
              type: "thread.turn.interrupt",
              agentLifecycle: lifecycleGuard(manager, agent),
              commandId: CommandId.make(
                Option.isSome(ownRequest)
                  ? agentStopId(manager.caller.id, agent.id, ownRequest.value.messageId)
                  : `mcp-agent-stop:${agent.id}:${yield* randomUuid}`,
              ),
              threadId: agent.id,
              createdAt,
            },
            "Could not stop the agent.",
          );
        }
        yield* dispatch(
          {
            type: "thread.session.stop",
            agentLifecycle: lifecycleGuard(manager, agent),
            commandId: CommandId.make(`mcp-agent-session-stop:${agent.id}:${yield* randomUuid}`),
            threadId: agent.id,
            createdAt,
          },
          "Could not stop the agent.",
        );
        if (input.archive === true) {
          yield* dispatch(
            {
              type: "thread.archive",
              agentLifecycle: lifecycleGuard(manager, agent),
              commandId: CommandId.make(`mcp-agent-archive:${agent.id}:${yield* randomUuid}`),
              threadId: agent.id,
            },
            "Stopped the agent, but could not archive it.",
          );
        }
        return {
          threadId: agent.id,
          stopped: working || held.length > 0,
          archived: input.archive === true,
        };
      }),

    cp_agent_settle: (input) =>
      Effect.gen(function* () {
        const manager = yield* requireManager();
        const target = yield* requireTarget(manager, input.agent);
        const targetId = target.kind === "remote" ? target.record.threadId : target.thread.id;
        const closure = Option.isSome(sql)
          ? yield* currentHandoffs(
              sql.value,
              (yield* remote.list(manager.project.id)).map(({ record }) => record),
              manager.project.id,
            ).pipe(
              Effect.map((rows) => {
                const row = rows.find((item) => item.target === targetId);
                return row
                  ? {
                      receiptReminder: `Settlement does not verify work. The assigning owner should review ${row.request} (scope ${row.version}, revision ${row.revision}) with cp_agent_receipt. Verify with evidence or record not-needed with the cancellation, replacement or stand-down reason.`,
                    }
                  : {};
              }),
              Effect.orElseSucceed(() => ({
                receiptReminder:
                  "Check outstanding requests in cp_agent_peers. Settlement does not verify work.",
              })),
            )
          : {};
        if (input.dismiss === true) {
          if (manager.role !== "coordinator")
            return yield* new AgentToolFailedError({
              detail: "Only the Project coordinator can dismiss an agent.",
            });
          if (target.kind !== "remote")
            return yield* new AgentToolFailedError({
              detail: "Dismiss applies only to agents on linked machines. Stop or settle this one.",
            });
          yield* remote
            .dismiss(target.record, lifecycleOptions(manager, false))
            .pipe(Effect.mapError(toolFailed));
          return {
            threadId: ThreadId.make(target.record.threadId),
            settled: true as const,
            ...closure,
            archived: false,
            dismissed: true as const,
          };
        }
        if (target.kind === "remote") {
          const { record } = target;
          // Already settled, by an earlier call or a Stop before it started.
          if (record.state === "settled" || record.state === "lost")
            return {
              threadId: ThreadId.make(record.threadId),
              settled: true as const,
              ...closure,
              archived: record.archiveConfirmed === true,
            };
          // A stale hold, phase or unconfirmed Stop is rechecked against the original machine.
          if (remoteSettlementBlockedByWork({ ...record, stoppingAt: null }))
            return yield* new AgentBusyError({ agent: input.agent, phase: "busy or on hold" });
          const settled = yield* remote
            .settle(record, lifecycleOptions(manager, input.archive === true))
            .pipe(Effect.mapError(toolFailed));
          return {
            threadId: ThreadId.make(record.threadId),
            settled: true as const,
            ...closure,
            archived: settled.archived,
          };
        }
        const threadId = target.thread.id;
        const turns = yield* turnRows
          .listByThreadId({ threadId })
          .pipe(Effect.mapError(readFailed));
        // A held send can predate the short adoption window. Live receipts
        // distinguish it from a message already dropped by Stop.
        const held = deliveries
          ? yield* deliveries.hasHeldDelivery(threadId).pipe(Effect.mapError(readFailed))
          : heldRequestIds({
              agentId: threadId,
              managerId: manager.caller.id,
              messages: yield* messageRows
                .listByThreadId({ threadId })
                .pipe(Effect.mapError(readFailed)),
              turns,
            }).length > 0;
        const agent = yield* currentLocalTarget(manager, target.thread);
        const phase = phaseOf(manager, agent, yield* nowIso);
        const pending = held || hasPendingTurnStart(turns);
        if (
          pending ||
          isRunningAgent(agent) ||
          agent.backgroundLiveness != null ||
          phase === "starting" ||
          phase === "running"
        ) {
          return yield* new AgentBusyError({
            agent: input.agent,
            phase: pending ? "starting" : phase,
          });
        }
        // The same command the Settle button sends. The decider re-checks that
        // the agent is idle, so a turn that began after the read above blocks it.
        yield* engine
          .dispatch({
            type: "thread.settle",
            agentLifecycle: lifecycleGuard(manager, agent),
            commandId: CommandId.make(`mcp-agent-settle:${agent.id}:${yield* randomUuid}`),
            threadId: agent.id,
          })
          .pipe(
            Effect.catchCause(
              (cause): Effect.Effect<never, AgentBusyError | AgentToolFailedError> => {
                const error = Cause.findErrorOption(cause);
                return Option.isSome(error) && isSettleBlocked(error.value)
                  ? Effect.fail(new AgentBusyError({ agent: input.agent, phase: "busy" }))
                  : dispatchFailed("Could not settle the agent.")(cause);
              },
            ),
          );
        if (input.archive === true) {
          yield* dispatch(
            {
              type: "thread.archive",
              agentLifecycle: lifecycleGuard(manager, agent),
              commandId: CommandId.make(
                `mcp-agent-settle:archive:${agent.id}:${yield* randomUuid}`,
              ),
              threadId: agent.id,
            },
            "Settled the agent, but could not archive it.",
          );
        }
        return {
          threadId: agent.id,
          settled: true as const,
          ...closure,
          archived: input.archive === true,
        };
      }),

    cp_agent_reassign: (input) =>
      Effect.gen(function* () {
        const manager = yield* requireManager();
        if (manager.role !== "coordinator")
          return yield* new AgentToolFailedError({
            detail: "Only the Project coordinator can reassign an agent.",
          });
        const target = yield* requireTarget(manager, input.agent);
        if (target.kind !== "remote")
          return yield* new AgentToolFailedError({
            detail:
              "Only workers on linked machines can be reassigned. Message this worker with cp_agent_message, or stop it.",
          });
        const ref = input.manager.trim();
        const sameRef = (id: string, title: string) =>
          id === ref || title.localeCompare(ref, undefined, { sensitivity: "accent" }) === 0;
        const linked = (yield* remote.find({ projectId: manager.project.id, ref })).filter(
          (record) =>
            record.manager === true &&
            record.homeProjectId === manager.project.id &&
            sameRef(record.threadId, record.title),
        );
        const snapshot = yield* snapshots.getShellSnapshot().pipe(Effect.mapError(readFailed));
        const local = snapshot.threads.filter(
          (thread) =>
            thread.projectId === manager.project.id &&
            thread.archivedAt == null &&
            sameRef(thread.id, thread.title) &&
            agentManagerRole(manager.project, thread) === "standing",
        );
        const candidates = [
          ...local.map((thread) => ({ id: thread.id as string, linked: false })),
          ...linked.map((record) => ({ id: record.threadId, linked: true })),
        ];
        if (candidates.length === 0) return yield* new AgentNotFoundError({ agent: ref });
        if (candidates.length > 1) return yield* new AgentAmbiguousError({ agent: ref });
        const next = candidates[0]!;
        const updated = yield* remote
          .reassign(target.record, next.id, {
            ...lifecycleOptions(manager, false),
            coordinatorId: manager.caller.id,
            linked: next.linked,
          })
          .pipe(Effect.mapError(toolFailed));
        return {
          threadId: ThreadId.make(updated.threadId),
          manager: ThreadId.make(updated.creatorThreadId),
        };
      }),
  });
  return yield* wrapPlacedManagerHandlers(handlers);
});

/** Needs `AgentLineage` and the turn, message and project repositories; tests provide stubs. */
export const AgentsToolkitHandlers = AgentsToolkit.toLayer(makeAgentHandlers);

export const AgentsToolkitHandlersLive = AgentsToolkitHandlers.pipe(
  Layer.provide(
    Layer.mergeAll(
      AgentLineage.layer,
      ProjectionTurnRepositoryLive,
      ProjectionThreadMessageRepositoryLive,
      ProjectionProjectRepositoryLive,
      // cp_task_restore reads a deleted task's last record from the log.
      OrchestrationEventStoreLive,
    ),
  ),
);

/** Registered in `McpHttpServer.ts`; kept here so the upstream file gains one line. */
export const AgentsToolkitRegistrationLive = McpServer.toolkit(AgentsToolkit).pipe(
  Layer.provide(AgentsToolkitHandlersLive),
);
