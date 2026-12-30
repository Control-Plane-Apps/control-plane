import { generateCoordinatorAnswer } from "../../textGeneration/CoordinatorAnswer.ts";
import {
  isProgressExchange,
  isProgressQuestion,
  publishedAnswer,
} from "../progressClarification.ts";
import { managerPhases } from "../managerPhases.ts";
import { readPrunedThroughSequence } from "../../persistence/DatabaseRetentionState.ts";
import { commands, forkTracked } from "../../serviceDrain.ts";
import { claudeCursorAccount } from "../../claudePlans/cursor.ts";
import {
  EnvironmentId,
  agentManagerRole,
  isStatusMessageId,
  isAgentPushMessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@cp/contracts";
import { AgentMachines } from "../../agentMachines/AgentMachines.ts";
import {
  linkedResultInput,
  archivedResult,
  matchesQuestionPlacement,
  refreshQuestionsByMessage,
  resultWithoutQuestions,
} from "../../agentMachines/linkedQuestions.ts";
import { RemoteAgentStore, RemoteAgentStoreError } from "../../agentMachines/RemoteAgentStore.ts";
import { buildRotationContext, readyWorkContext } from "../rotationContext.ts";
import {
  claudeReplySaved,
  readRotationSource,
  type RotationSource,
  rotationIdle,
  rotationPolicy,
  rotationSourcePayload,
  sessionKey,
  sessionRotation,
} from "../sessionRotation.ts";
import { ServerConfig } from "../../config.ts";
import { ClaudePlanChoiceStore } from "../../claudePlans/choiceStore.ts";

import { claudeInstanceSettings } from "../../claudePlans/accounts.ts";
import { claudeAccountHistoryMode } from "../../provider/Drivers/ClaudeAccountHistory.ts";
import { resolveClaudeHomePath } from "../../provider/Drivers/ClaudeHome.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { withProjectWriter } from "../../reach/projectMoveFence.ts";
import { makeKeyedLease, withWorkspaceLease } from "../../workspace/workspaceLease.ts";
import {
  type ChatAttachment,
  CommandId,
  EventId,
  MessageId,
  parseQuoteReply,
  clarificationDestinationMatches,
  type ModelSelection,
  type OrchestrationEvent,
  ProviderDriverKind,
  type ProjectId,
  type ProviderInstanceId,
  type OrchestrationSession,
  ThreadId,
  type ProviderSession,
  type RuntimeMode,
  type TurnId,
} from "@cp/contracts";
import { assistantCitationsToPlainText } from "@cp/shared/assistantCitations";
import { projectComposerContextForProvider } from "@cp/shared/composerContextReferences";
import {
  isTemporaryWorktreeBranch,
  stripWorktreeBranchPrefix,
  WORKTREE_BRANCH_PREFIX,
} from "@cp/shared/git";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Crypto from "effect/Crypto";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { makeDrainableWorker } from "@cp/shared/DrainableWorker";
import { makeKeyedDrainableWorker } from "@cp/shared/KeyedDrainableWorker";

import { resolveThreadWorkspaceCwd } from "../../checkpointing/Utils.ts";
import { increment, orchestrationEventsProcessedTotal } from "../../observability/Metrics.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterValidationError,
  ProviderValidationError,
  ProviderWorkspaceMissingError,
} from "../../provider/Errors.ts";
import type { ProviderServiceError } from "../../provider/Errors.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { ProviderAuthService } from "../../provider/Services/ProviderAuthService.ts";
import type { ProviderInstanceRoutingInfo } from "../../provider/Services/ProviderAdapterRegistry.ts";
import {
  assistantRoleKey,
  localResultNote,
  placedManagerTurnNote,
  readAssistantRuntime,
} from "../../provider/assistantRuntime.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBinding,
} from "../../provider/Services/ProviderSessionDirectory.ts";
import {
  CLAUDE_CONVERSATION_MISSING,
  CLAUDE_CONVERSATION_MISSING_DETAIL,
} from "../../provider/claudeResume.ts";
import {
  formatProviderHandoff,
  MIN_PROVIDER_HANDOFF_CHARS,
  pendingProviderHandoffPayload,
  PROVIDER_SWITCHED_ACTIVITY_KIND,
  providerHandoffBudget,
  providerInstanceLabel,
  type ProviderSwitchedPayload,
  readPendingProviderHandoff,
} from "../ProviderHandoff.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  ProviderCommandReactor,
  type ProviderCommandReactorShape,
} from "../Services/ProviderCommandReactor.ts";
import { forkParked, ServerActivation } from "../../serverActivation.ts";
import { markAccepted, markHandedOver, removeWaitingStart } from "../waitingStarts.ts";
import {
  formatThreadTitleContext,
  type ThreadTitleMessage,
} from "../../textGeneration/ThreadTitleContext.ts";
import { canReplaceThreadTitle, DEFAULT_THREAD_TITLE } from "../threadTitles.ts";
import { resultBatch } from "../../persistence/Layers/ProjectionThreadMessages.ts";
import {
  AGENT_FIRST_MESSAGE_PREFIX,
  AGENT_PUSH_MESSAGE_PREFIX,
  AGENT_STOP_PREFIX,
  MANAGER_PHASE_PREFIX,
  agentPushId,
  agentStopId,
  REQUEST_JOINED_KIND,
} from "../agentProtocol.ts";
import { openStatusesForAgent } from "../statusFreshness.ts";
import { AGENT_PEER_FYI_KIND, peerFyiDigest } from "../agentPeers.ts";
import {
  resolveSourceControlWriterModelSelection,
  ServerSettingsService,
} from "../../serverSettings.ts";
import { ServerShutdown } from "../../serverShutdown.ts";
import { resolveProjectSettings } from "@cp/shared/projectSettings";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import { GitWorkflowService } from "../../git/GitWorkflowService.ts";
const isProviderAdapterProcessError = Schema.is(ProviderAdapterProcessError);
const isProviderValidationError = Schema.is(ProviderValidationError);
const isProviderAdapterRequestError = Schema.is(ProviderAdapterRequestError);
const isProviderAdapterValidationError = Schema.is(ProviderAdapterValidationError);
const isProviderWorkspaceMissingError = Schema.is(ProviderWorkspaceMissingError);
const isProviderDriverKind = Schema.is(ProviderDriverKind);

type ProviderIntentEvent = Extract<
  OrchestrationEvent,
  {
    type:
      | "thread.meta-updated"
      | "thread.runtime-mode-set"
      | "thread.turn-start-requested"
      | "thread.turn-interrupt-requested"
      | "thread.approval-response-requested"
      | "thread.user-input-response-requested"
      | "thread.session-stop-requested"
      | "thread.settled"
      | "thread.session-set";
  }
>;

function toNonEmptyProviderInput(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized && normalized.length > 0 ? normalized : undefined;
}

const isCompactCommandMessage = (message: ThreadTitleMessage): boolean =>
  message.role === "user" &&
  (message.attachments?.length ?? 0) === 0 &&
  message.text.trim().toLowerCase() === "/compact";
function mapProviderSessionStatusToOrchestrationStatus(
  status: "connecting" | "ready" | "running" | "error" | "closed",
): OrchestrationSession["status"] {
  switch (status) {
    case "connecting":
      return "starting";
    case "running":
      return "running";
    case "error":
      return "error";
    case "closed":
      return "stopped";
    case "ready":
    default:
      return "ready";
  }
}

/** Whether a failed send proves that the provider never received the turn. */
function refusedBeforeDispatch(cause: Cause.Cause<unknown>) {
  const only = cause.reasons.length === 1 ? cause.reasons[0] : undefined;
  if (!only || !Cause.isFailReason(only)) return false;
  return (
    // ProviderService validates every send before it calls the adapter.
    (isProviderValidationError(only.error) &&
      only.error.operation === "ProviderService.sendTurn") ||
    (isProviderAdapterValidationError(only.error) && only.error.modelRefusedBeforeSend === true)
  );
}

/** Something that may start an agent, and what it takes to cancel it. */
interface StoppableRequest {
  readonly sequence: number;
  /** The manager Stop that names this request, if a manager made it. */
  readonly stopId?: string | undefined;
}

/** A manager's Stop for one request. It never cancels anyone else's message. */
const isNamedStop = (event: ProviderIntentEvent) =>
  event.type === "thread.turn-interrupt-requested" &&
  event.commandId?.startsWith(AGENT_STOP_PREFIX) === true;

const turnStartKeyForEvent = (event: ProviderIntentEvent): string =>
  event.commandId !== null ? `command:${event.commandId}` : `event:${event.eventId}`;

const HANDLED_TURN_START_KEY_MAX = 10_000;
const HANDLED_TURN_START_KEY_TTL = Duration.minutes(30);
const DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";

function providerErrorLabel(value: string | undefined): string {
  const normalized = value?.trim();
  return normalized && normalized.length > 0 ? normalized : "unknown";
}

export function providerErrorLabelFromInstanceHint(input: {
  readonly instanceId?: string | undefined;
  readonly modelSelectionInstanceId?: string | undefined;
  readonly sessionProvider?: string | undefined;
}): string {
  return providerErrorLabel(
    input.instanceId ?? input.modelSelectionInstanceId ?? input.sessionProvider,
  );
}

function findProviderAdapterRequestError(
  cause: Cause.Cause<ProviderServiceError>,
): ProviderAdapterRequestError | undefined {
  const failReason = cause.reasons.find(Cause.isFailReason);
  return isProviderAdapterRequestError(failReason?.error) ? failReason.error : undefined;
}

function isUnknownPendingApprovalRequestError(cause: Cause.Cause<ProviderServiceError>): boolean {
  const error = findProviderAdapterRequestError(cause);
  if (error) {
    const detail = error.detail.toLowerCase();
    return (
      detail.includes("unknown pending approval request") ||
      detail.includes("unknown pending permission request") ||
      detail.includes("unknown pending codex approval request")
    );
  }
  const message = Cause.pretty(cause).toLowerCase();
  return (
    message.includes("unknown pending approval request") ||
    message.includes("unknown pending permission request") ||
    message.includes("unknown pending codex approval request")
  );
}

function isUnknownPendingUserInputRequestError(cause: Cause.Cause<ProviderServiceError>): boolean {
  const error = findProviderAdapterRequestError(cause);
  if (error) {
    const detail = error.detail.toLowerCase();
    return (
      detail.includes("unknown pending user-input request") ||
      detail.includes("unknown pending user input request") ||
      detail.includes("unknown pending codex user input request")
    );
  }
  const message = Cause.pretty(cause).toLowerCase();
  return (
    message.includes("unknown pending user-input request") ||
    message.includes("unknown pending user input request") ||
    message.includes("unknown pending codex user input request")
  );
}

function stalePendingRequestDetail(
  requestKind: "approval" | "user-input",
  requestId: string,
): string {
  return `Stale pending ${requestKind} request: ${requestId}. Provider callback state does not survive app restarts or recovered sessions. Restart the turn to continue.`;
}

function buildGeneratedWorktreeBranchName(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/^refs\/heads\//, "")
    .replace(/['"`]/g, "");

  const withoutPrefix = stripWorktreeBranchPrefix(normalized);

  const branchFragment = withoutPrefix
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-")
    .replace(/^[./_-]+|[./_-]+$/g, "")
    .slice(0, 64)
    .replace(/[./_-]+$/g, "");

  const safeFragment = branchFragment.length > 0 ? branchFragment : "update";
  return `${WORKTREE_BRANCH_PREFIX}/${safeFragment}`;
}

class LinkedRegistryUnavailable extends Data.TaggedError("LinkedRegistryUnavailable")<{
  message: string;
}> {}

/**
 * A refused message can leave the thread on "error" while the live turn goes on.
 * `busy` covers a message that is still on its way and has no turn yet.
 */
const hasTurn = (
  session: OrchestrationSession | null,
  live: ProviderSession | undefined,
  busy: boolean,
) =>
  busy ||
  session?.status === "starting" ||
  session?.status === "running" ||
  Boolean(live?.activeTurnId);

const make = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const sql = yield* SqlClient.SqlClient;
  const readResults = resultBatch(sql);
  const rotation = sessionRotation(sql);
  const machines = Option.getOrUndefined(yield* Effect.serviceOption(AgentMachines));
  const placements = Option.getOrUndefined(yield* Effect.serviceOption(RemoteAgentStore));
  const orchestrationEngine = yield* OrchestrationEngineService;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const providerAuthService = yield* ProviderAuthService;
  const providerService = yield* ProviderService;
  const providerRegistry = yield* ProviderRegistry;
  const sessionDirectory = yield* ProviderSessionDirectory;
  const gitWorkflow = yield* GitWorkflowService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* ServerConfig;
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster;
  const textGeneration = yield* TextGeneration;
  const serverSettingsService = yield* ServerSettingsService;
  const shutdown = yield* ServerShutdown;
  /** Environment settings with the thread's project overrides applied. */
  const projectSettingsForThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const settings = yield* serverSettingsService.getSettings;
    if (Object.keys(settings.projectSettingsOverrides).length === 0) return settings;
    const thread = yield* projectionSnapshotQuery
      .getThreadShellById(threadId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    return resolveProjectSettings(settings, Option.isSome(thread) ? thread.value.projectId : null)
      .settings;
  });
  const serverCommandId = (tag: string) =>
    crypto.randomUUIDv4.pipe(Effect.map((uuid) => CommandId.make(`server:${tag}:${uuid}`)));
  const serverEventId = () => crypto.randomUUIDv4.pipe(Effect.map(EventId.make));
  const handledTurnStartKeys = yield* Cache.make<string, true>({
    capacity: HANDLED_TURN_START_KEY_MAX,
    timeToLive: HANDLED_TURN_START_KEY_TTL,
    lookup: () => Effect.succeed(true),
  });

  const hasHandledTurnStartRecently = (key: string) =>
    Cache.getOption(handledTurnStartKeys, key).pipe(
      Effect.flatMap((cached) =>
        Cache.set(handledTurnStartKeys, key, true).pipe(Effect.as(Option.isSome(cached))),
      ),
    );

  const threadModelSelections = new Map<string, ModelSelection>();
  /** Changes that arrived during a Claude turn. The next start of an idle session applies them. */
  const postponedModelSelections = new Map<ThreadId, ModelSelection>();
  const compactingThreadIds = new Set<ThreadId>();
  // Sends are forked. A steer arriving before acknowledgement must not
  // prepend the same recovery brief a second time.
  const sendingRotation = new Set<ThreadId>();
  type QueuedTurnStart = Extract<ProviderIntentEvent, { type: "thread.turn-start-requested" }>;
  // Turn starts received while a thread compacts, replayed in order once its session is restored.
  const turnsAfterCompaction = new Map<ThreadId, Array<QueuedTurnStart>>();
  // The newest turn start `settleRefusedStart` left to a compaction that was still ending.
  const unsettledAfterCompaction = new Map<ThreadId, QueuedTurnStart>();
  // Replay command id → the queued turn start it re-requests. `sent` settles once the replay's
  // provider send finishes, which is what lets the next queued turn follow it in order.
  const resumedTurnStarts = new Map<
    CommandId,
    {
      readonly event: QueuedTurnStart;
      readonly queued: Array<QueuedTurnStart>;
      readonly sent: Deferred.Deferred<void>;
    }
  >();
  const stoppingThreadIds = new Set<ThreadId>();
  /**
   * The Stops received for each thread, noted before they join its queue. A
   * start runs inside that queue, so a queued Stop could only wait for it.
   * Instead, a Stop voids every start and send requested before it.
   */
  const stopRequests = new Map<
    ThreadId,
    {
      /** The newest Stop aimed at the whole thread. */
      newest: number;
      /** Queued manager Stops, each aimed at one request (`agentStopId`). */
      readonly named: Set<string>;
      /** The newest Stop that ended a start, which leaves no turn to interrupt. */
      endedStart: number;
      readonly starts: Map<Deferred.Deferred<void>, StoppableRequest>;
    }
  >();
  const stopRequestsFor = (threadId: ThreadId) => {
    const stops = stopRequests.get(threadId) ?? {
      newest: -1,
      named: new Set(),
      endedStart: -1,
      starts: new Map(),
    };
    stopRequests.set(threadId, stops);
    return stops;
  };
  const isStopped = (threadId: ThreadId, request: StoppableRequest) => {
    const stops = stopRequestsFor(threadId);
    return (
      request.sequence < stops.newest ||
      (request.stopId !== undefined && stops.named.has(request.stopId))
    );
  };
  const receiveStop = (event: ProviderIntentEvent) =>
    Effect.suspend(() => {
      // An interrupt that names a turn is for that turn, never for a newer start.
      if (
        event.type !== "thread.session-stop-requested" &&
        (event.type !== "thread.turn-interrupt-requested" || event.payload.turnId !== undefined)
      )
        return Effect.void;
      const { threadId } = event.payload;
      const stops = stopRequestsFor(threadId);
      if (event.commandId !== null && isNamedStop(event)) stops.named.add(event.commandId);
      else stops.newest = event.sequence;
      const ended = [...stops.starts].filter(([, request]) => isStopped(threadId, request));
      if (ended.length > 0) stops.endedStart = event.sequence;
      return Effect.forEach(ended, ([canceled]) => Deferred.succeed(canceled, undefined), {
        discard: true,
      });
    });
  /** Whether this Stop, or one since, ended a start instead of a running turn. */
  const endedStart = (event: ProviderIntentEvent) =>
    event.sequence <= stopRequestsFor(event.payload.threadId).endedStart;
  const stoppedBeforeSend = Effect.suspend(() =>
    Effect.fail(
      new ProviderValidationError({
        operation: "ProviderService.sendTurn",
        issue: "The session was stopped while it was starting.",
        stoppedWhileStarting: true,
      }),
    ),
  );
  /** Runs one agent start until it finishes or a Stop that covers its request arrives. */
  const unlessStopped = <A, E, R>(
    threadId: ThreadId,
    request: StoppableRequest,
    start: Effect.Effect<A, E, R>,
  ) =>
    Effect.suspend(() => {
      const stops = stopRequestsFor(threadId);
      if (isStopped(threadId, request)) {
        stops.endedStart = Math.max(stops.endedStart, stops.newest);
        return stoppedBeforeSend;
      }
      const canceled = Deferred.makeUnsafe<void>();
      stops.starts.set(canceled, request);
      return Effect.raceFirst(
        start,
        Deferred.await(canceled).pipe(Effect.andThen(stoppedBeforeSend)),
      ).pipe(Effect.ensuring(Effect.sync(() => stops.starts.delete(canceled))));
    });
  // A rollback runs in a forked send, so the thread's next start or send can
  // overlap it and resume the replacement it is discarding. Always taken before
  // ProviderService's per-thread session lock, which never waits for this one.
  const withRotationLease = makeKeyedLease();

  const appendProviderFailureActivity = (input: {
    readonly threadId: ThreadId;
    readonly kind:
      | "provider.turn.start.failed"
      | "provider.turn.interrupt.failed"
      | "provider.approval.respond.failed"
      | "provider.user-input.respond.failed"
      | "provider.session.stop.failed";
    readonly summary: string;
    readonly detail: string;
    readonly turnId: TurnId | null;
    readonly createdAt: string;
    readonly resultDelivery?: "registry-deferred" | "uncertain";
    readonly requestId?: string;
    readonly deliveryHeld?: boolean;
    readonly refusedBeforeSend?: boolean;
  }) =>
    Effect.all({
      commandId: serverCommandId("provider-failure-activity"),
      eventId: serverEventId(),
    }).pipe(
      Effect.flatMap(({ commandId, eventId }) =>
        orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId,
          threadId: input.threadId,
          activity: {
            id: eventId,
            tone: "error",
            kind: input.kind,
            summary: input.summary,
            payload: {
              detail: input.detail,
              ...(input.refusedBeforeSend ? { refusedBeforeSend: true } : {}),
              ...(input.deliveryHeld ? { deliveryHeld: true } : {}),
              ...(input.resultDelivery ? { resultDelivery: input.resultDelivery } : {}),
              ...(input.requestId ? { requestId: input.requestId } : {}),
            },
            turnId: input.turnId,
            createdAt: input.createdAt,
          },
          createdAt: input.createdAt,
        }),
      ),
    );

  const cancelTurnsAfterCompaction = Effect.fn("cancelTurnsAfterCompaction")(function* (
    threadId: ThreadId,
    detail: string,
  ) {
    const queued = turnsAfterCompaction.get(threadId) ?? [];
    turnsAfterCompaction.delete(threadId);
    for (const event of queued) {
      yield* appendProviderFailureActivity({
        threadId,
        kind: "provider.turn.start.failed",
        summary: "Queued message was not sent",
        detail,
        turnId: null,
        createdAt: DateTime.formatIso(yield* DateTime.now),
        requestId: event.payload.messageId,
      }).pipe(Effect.ignore({ log: true, message: "failed to report canceled queued message" }));
    }
  });

  const resumeTurnsAfterCompaction = Effect.fn("resumeTurnsAfterCompaction")(function* (
    threadId: ThreadId,
  ) {
    const queued = turnsAfterCompaction.get(threadId) ?? [];
    while (queued.length > 0 && turnsAfterCompaction.get(threadId) === queued) {
      const event = queued[0]!;
      const turnStart = yield* projectionSnapshotQuery.getTurnStartMessage({
        threadId,
        messageId: event.payload.messageId,
      });
      if (turnsAfterCompaction.get(threadId) !== queued) return;
      // In flight from here on: a cancellation reports it when the replay runs, not from the queue.
      queued.shift();
      if (Option.isNone(turnStart)) continue;
      // Reissue the durable request after restoration clears compaction's
      // pending slot. Reusing the message id preserves a single user bubble.
      const commandId = yield* serverCommandId("after-compaction");
      const sent = yield* Deferred.make<void>();
      resumedTurnStarts.set(commandId, { event, queued, sent });
      const { messageId, ...request } = event.payload;
      yield* orchestrationEngine
        .dispatch({
          type: "thread.turn.start",
          commandId,
          ...request,
          message: {
            messageId,
            role: "user",
            text: turnStart.value.message.text,
            attachments: turnStart.value.message.attachments ?? [],
          },
        })
        .pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              resumedTurnStarts.delete(commandId);
              queued.unshift(event);
            }),
          ),
        );
      yield* Deferred.await(sent);
      resumedTurnStarts.delete(commandId);
    }
    if (turnsAfterCompaction.get(threadId) === queued) turnsAfterCompaction.delete(threadId);
  });

  const formatFailureDetail = (cause: Cause.Cause<unknown>): string => {
    const failReason = cause.reasons.find(Cause.isFailReason);
    if (isProviderAdapterRequestError(failReason?.error)) {
      return failReason.error.detail;
    }
    if (isProviderAdapterProcessError(failReason?.error)) {
      return failReason.error.detail;
    }
    if (isProviderAdapterValidationError(failReason?.error)) {
      return failReason.error.issue;
    }
    if (isProviderWorkspaceMissingError(failReason?.error)) {
      return failReason.error.message;
    }
    return Cause.pretty(cause);
  };

  const setThreadSession = (input: {
    readonly threadId: ThreadId;
    readonly session: OrchestrationSession;
    readonly createdAt: string;
    /** Skip the write if the thread got a newer start or Stop after this event. */
    readonly unlessNewerThan?: number | undefined;
    /** Skip the write while the thread runs a turn, whatever the caller read before. */
    readonly unlessRunning?: true;
  }) =>
    serverCommandId("provider-session-set").pipe(
      Effect.flatMap((commandId) =>
        orchestrationEngine.dispatch(
          {
            type: "thread.session.set",
            commandId,
            threadId: input.threadId,
            session: input.session,
            createdAt: input.createdAt,
          },
          input.unlessRunning
            ? {
                onlyIf: sql`SELECT 1 FROM projection_thread_sessions
                  WHERE thread_id = ${input.threadId} AND status = 'running'
                    AND active_turn_id IS NOT NULL`.pipe(Effect.map((rows) => !rows.length)),
              }
            : input.unlessNewerThan === undefined
              ? undefined
              : { canceledPushSequence: input.unlessNewerThan },
        ),
      ),
    );

  const setThreadSessionErrorOnTurnStartFailure = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly detail: string;
    readonly createdAt: string;
    readonly refused?: boolean;
  }) {
    const thread = yield* resolveThreadShell(input.threadId);
    if (!thread) {
      return;
    }
    const session = thread.session;
    // The agent never saw this message, so a turn it is working on goes on.
    if (input.refused && session?.status === "running" && session.activeTurnId) return;
    yield* setThreadSession({
      threadId: input.threadId,
      session: {
        ...(session ?? {
          threadId: input.threadId,
          providerName: null,
          providerInstanceId: thread.modelSelection.instanceId,
          runtimeMode: thread.runtimeMode,
        }),
        status: session?.status === "stopped" ? "stopped" : "error",
        activeTurnId: null,
        lastError: input.detail,
        updatedAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });
  });

  const restoreCompaction = Effect.fnUntraced(function* (threadId: ThreadId, fromRunning = false) {
    if (stoppingThreadIds.has(threadId)) {
      compactingThreadIds.delete(threadId);
      return;
    }
    const thread = yield* resolveThreadShell(threadId);
    if (!thread?.session) return;
    if (
      thread.session.status !== "starting" &&
      thread.session.status !== "ready" &&
      (!fromRunning || thread.session.status !== "running")
    )
      return;
    const completedAt = DateTime.formatIso(yield* DateTime.now);
    if (stoppingThreadIds.has(threadId)) {
      compactingThreadIds.delete(threadId);
      return;
    }
    yield* setThreadSession({
      threadId,
      session: {
        ...thread.session,
        status: "ready",
        activeTurnId: null,
        lastError: null,
        updatedAt: completedAt,
      },
      createdAt: completedAt,
    });
  });

  const resolveProject = Effect.fnUntraced(function* (projectId: ProjectId) {
    return yield* projectionSnapshotQuery
      .getProjectShellById(projectId)
      .pipe(Effect.map(Option.getOrUndefined));
  });

  // The stored result may name rows that were closed or reassigned while
  // queued. Only structured sender metadata and the current board count.
  const resultStatusNote = Effect.fnUntraced(function* (
    projectId: ProjectId,
    recipient: ThreadId,
    messageId: MessageId,
    sender: ThreadId | undefined,
  ) {
    if (!isAgentPushMessageId(messageId)) return "";
    const project =
      sender && messageId.startsWith(agentPushId(sender, ""))
        ? yield* resolveProject(projectId).pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
    const assistant = project?.assistant;
    const rows =
      sender &&
      assistant &&
      assistant.coordinatorThreadId === recipient &&
      !assistant.archivedAt &&
      !assistant.retiredAt
        ? openStatusesForAgent(assistant.statuses, sender)
        : [];
    const rule =
      "Control Plane supersedes all Status instructions in the queued result above. Never reopen completed or unlinked work.";
    if (!rows.length)
      return rule + " No current visible link was verified. Take no Status action for this result.";
    const ids = rows
      .slice(0, 3)
      .map((row) => row.id)
      .join(", ");
    return (
      rule +
      " Visible links at delivery include " +
      ids +
      ". Before acting, use cp_status_list to confirm the row is still visible, still lists this agent and matches this request. Otherwise take no Status action. Never repeat an update on retry."
    );
  });

  /**
   * Recreates a thread's worktree from its branch when the directory has
   * disappeared. Provider sessions resume into the persisted cwd, so a missing
   * worktree makes every later turn fail as a bogus "session not found".
   * Best-effort: on failure the turn proceeds and reports the real error.
   */
  const ensureThreadWorktree = Effect.fnUntraced(function* (thread: {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly branch: string | null;
    readonly worktreePath: string | null;
  }) {
    const { worktreePath, branch } = thread;
    if (!worktreePath || !branch) {
      return;
    }
    const exists = yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true));
    if (exists) {
      return;
    }
    const project = yield* resolveProject(thread.projectId);
    if (!project) {
      return;
    }
    const cwd = project.workspaceRoot;
    yield* Effect.logWarning("provider command reactor recreating missing worktree", {
      threadId: thread.id,
      worktreePath,
      branch,
    });
    // A directory deleted without `git worktree remove` leaves an admin entry
    // that makes `git worktree add` refuse the path; prune clears it.
    yield* gitWorkflow.pruneWorktrees({ cwd }).pipe(
      Effect.andThen(() =>
        gitWorkflow.createWorktree({ cwd, refName: branch, path: worktreePath }),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("provider command reactor failed to recreate worktree", {
              threadId: thread.id,
              worktreePath,
              cause: Cause.pretty(cause),
            }),
      ),
    );
  });

  const resolveThreadShell = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* projectionSnapshotQuery
      .getThreadShellById(threadId)
      .pipe(Effect.map(Option.getOrUndefined));
  });

  const resolveThreadDetail = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* projectionSnapshotQuery
      .getThreadDetailById(threadId, { activityKinds: [] })
      .pipe(Effect.map(Option.getOrUndefined));
  });

  /**
   * The provider a thread leaves when the requested instance cannot resume its
   * native session. Undefined when nothing holds the conversation yet or the
   * requested instance shares the bound instance's resume state.
   */
  const resolveProviderHandoffSource = Effect.fnUntraced(function* (input: {
    readonly boundInstanceId: ProviderInstanceId | undefined;
    readonly boundProvider: ProviderDriverKind | undefined;
    readonly desiredInfo: ProviderInstanceRoutingInfo;
  }) {
    const { boundInstanceId, desiredInfo } = input;
    if (boundInstanceId === undefined || boundInstanceId === desiredInfo.instanceId) {
      return undefined;
    }
    const boundInfo = yield* providerService.getInstanceInfo(boundInstanceId).pipe(Effect.option);
    if (
      Option.isSome(boundInfo) &&
      boundInfo.value.driverKind === desiredInfo.driverKind &&
      boundInfo.value.continuationIdentity.continuationKey ===
        desiredInfo.continuationIdentity.continuationKey
    ) {
      return undefined;
    }
    return {
      instanceId: boundInstanceId,
      label: providerInstanceLabel(
        Option.isSome(boundInfo)
          ? boundInfo.value
          : { instanceId: boundInstanceId, driverKind: input.boundProvider },
      ),
    };
  });

  /**
   * A provider switch waits for the running turn. Rejecting it before any session
   * work leaves the running turn's session state untouched.
   */
  const describeSwitchBlockedByRunningTurn = Effect.fnUntraced(function* (input: {
    readonly session: OrchestrationSession | null;
    readonly modelSelection: ModelSelection;
    /** The live Claude session, when the message itself names the selection. */
    readonly claude: ProviderSession | undefined;
  }) {
    const { claude } = input;
    // Another instance can be another account, even one that shares its history.
    const otherClaude =
      claude !== undefined &&
      claude.providerInstanceId !== input.modelSelection.instanceId &&
      hasTurn(input.session, claude, yield* providerService.isSessionBusy(claude.threadId));
    if (input.session?.status !== "running" && !otherClaude) return undefined;
    const desiredInfo = yield* providerService
      .getInstanceInfo(input.modelSelection.instanceId)
      .pipe(Effect.option);
    if (Option.isNone(desiredInfo)) return undefined;
    if (otherClaude && desiredInfo.value.driverKind === "claudeAgent")
      return `The message was not sent. Send it again after this turn to use ${desiredInfo.value.displayName ?? input.modelSelection.instanceId}.`;
    if (input.session?.status !== "running") return undefined;
    const providerName = input.session.providerName;
    const source = yield* resolveProviderHandoffSource({
      boundInstanceId: input.session.providerInstanceId,
      boundProvider: isProviderDriverKind(providerName) ? providerName : undefined,
      desiredInfo: desiredInfo.value,
    });
    return source === undefined
      ? undefined
      : `Wait for ${source.label} to finish its turn, or stop it, before switching to ${providerInstanceLabel(desiredInfo.value)}.`;
  });

  const clearPendingProviderHandoff = Effect.fnUntraced(function* (threadId: ThreadId) {
    const binding = Option.getOrUndefined(yield* sessionDirectory.getBinding(threadId));
    if (!binding || readPendingProviderHandoff(binding.runtimePayload) === undefined) return;
    yield* sessionDirectory.upsert({
      threadId,
      provider: binding.provider,
      ...(binding.providerInstanceId !== undefined
        ? { providerInstanceId: binding.providerInstanceId }
        : {}),
      runtimePayload: pendingProviderHandoffPayload(null),
    });
  });

  const rejectStartedThreadModelChangeIfRequired = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly currentModelSelection: ModelSelection;
    readonly requestedModelSelection: ModelSelection | undefined;
  }) {
    const requestedModelSelection = input.requestedModelSelection;
    if (
      requestedModelSelection === undefined ||
      (input.currentModelSelection.instanceId === requestedModelSelection.instanceId &&
        input.currentModelSelection.model === requestedModelSelection.model)
    ) {
      return;
    }
    const providers = yield* providerRegistry.getProviders;
    const requiresNewThread =
      providers.find((snapshot) => snapshot.instanceId === input.currentModelSelection.instanceId)
        ?.requiresNewThreadForModelChange === true ||
      providers.find((snapshot) => snapshot.instanceId === requestedModelSelection.instanceId)
        ?.requiresNewThreadForModelChange === true;
    if (!requiresNewThread) {
      return;
    }
    return yield* new ProviderAdapterRequestError({
      provider: providerErrorLabelFromInstanceHint({
        instanceId: String(requestedModelSelection.instanceId),
        modelSelectionInstanceId: String(input.currentModelSelection.instanceId),
      }),
      method: "thread.turn.start",
      detail: `Thread '${input.threadId}' cannot switch models after the conversation has started. Start a new thread to use '${requestedModelSelection.model}'.`,
    });
  });

  // Only registry I/O can defer a delivery. A changed manager or a failed
  // permission check must still follow the ordinary rotation failure path.
  const registryUnavailable = () =>
    new LinkedRegistryUnavailable({ message: "Linked agent registry unavailable." });
  const readLinkedRegistry = placements
    ? Effect.suspend(() => placements.listForStatus).pipe(
        Effect.timeout("2 seconds"),
        Effect.mapError(registryUnavailable),
      )
    : Effect.fail(registryUnavailable());

  const linkedWorkersFor = Effect.fnUntraced(function* (threadId: ThreadId, projectId: ProjectId) {
    const records = yield* readLinkedRegistry;
    const current = yield* resolveThreadShell(threadId);
    const project = yield* resolveProject(projectId);
    if (
      !current ||
      current.archivedAt ||
      current.settledAt ||
      !project ||
      project.assistant?.retiredAt ||
      agentManagerRole(project, current) === null
    )
      return yield* new RemoteAgentStoreError({
        detail: "Manager unavailable for reconstruction.",
      });
    return records
      .filter((w) => w.homeProjectId === projectId)
      .map(({ homeProjectId, threadId, creatorThreadId, state, unreachableSince, lastPhase }) => ({
        homeProjectId,
        threadId,
        creatorThreadId,
        state,
        lastPhase,
        ...(unreachableSince ? { unreachableSince } : {}),
      }));
  });

  const recoveryBrief = Effect.fnUntraced(function* (threadId: ThreadId, projectId: ProjectId) {
    const linkedWorkers = yield* linkedWorkersFor(threadId, projectId);
    const settings = yield* serverSettingsService.getSettings;
    const text = yield* buildRotationContext({
      threadId,
      linkedWorkers,
      assistantTasksEnabled: settings.assistant.tasks !== "off",
    }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    return { text, tasksEnabled: settings.assistant.tasks !== "off" };
  });

  // Rotation runs before a turn exists. Both edges use the same durable
  // request sequence so replay cannot create a second start or terminal.
  const rotationActivity = (threadId: ThreadId, sequence: number) => {
    const rotationId = `session-rotation:${threadId}:${sequence}`;
    const labels = {
      started: "Rotating coordinator session…",
      completed: "Coordinator session rotated",
      cancelled: "Coordinator session rotation cancelled",
      failed: "Coordinator session rotation failed",
    };
    let started = false;
    let bound = false;
    let sourceLost = false;
    let outcome: "cancelled" | "failed" | undefined;
    const append = (state: keyof typeof labels) =>
      Effect.gen(function* () {
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        const id = rotationId + (state === "started" ? ":start" : ":end");
        yield* orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("server:" + id),
          threadId,
          createdAt,
          activity: {
            id: EventId.make(id),
            kind: "session-rotation." + state,
            tone: state === "failed" ? "error" : "info",
            summary: labels[state],
            payload: { rotationId, state },
            turnId: null,
            createdAt,
          },
        });
      }).pipe(Effect.ignoreCause({ log: true, message: "Failed to record session rotation" }));
    return {
      start: Effect.suspend(() => {
        started = true;
        return append("started");
      }),
      /** This turn's rotation bound a replacement that has not taken the turn yet. */
      bind: (lost: boolean) => {
        bound = true;
        sourceLost = lost;
      },
      isBound: () => bound,
      /** Coordinator threads only show error rows, and this one must be seen. */
      reportLostSource: Effect.suspend(() => {
        if (!sourceLost) return Effect.void;
        return Effect.gen(function* () {
          const createdAt = DateTime.formatIso(yield* DateTime.now);
          const id = rotationId + ":source-lost";
          yield* orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("server:" + id),
            threadId,
            createdAt,
            activity: {
              id: EventId.make(id),
              kind: "provider.conversation.replaced",
              tone: "error",
              summary:
                "The old conversation could not be continued. A new session was started from the work brief.",
              payload: {
                detail:
                  "The provider no longer has the old conversation saved. The messages above are still here, but the agent only has the work brief.",
              },
              turnId: null,
              createdAt,
            },
          });
        }).pipe(Effect.ignoreCause({ log: true, message: "Failed to record a lost conversation" }));
      }),
      cancel: () => {
        outcome = "cancelled";
      },
      rollback: () => {
        outcome = "failed";
      },
      finish: (exit: Exit.Exit<unknown, unknown>) => {
        if (!started) return Effect.void;
        if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return append("cancelled");
        return append(outcome ?? (Exit.isSuccess(exit) ? "completed" : "failed"));
      },
    };
  };

  const saveRotationSource = (binding: ProviderRuntimeBinding, source: RotationSource | null) =>
    sessionDirectory.upsert({
      threadId: binding.threadId,
      provider: binding.provider,
      ...(binding.providerInstanceId !== undefined
        ? { providerInstanceId: binding.providerInstanceId }
        : {}),
      runtimePayload: rotationSourcePayload(source),
    });

  /** Puts the binding back on the conversation a rotation was leaving. Sends nothing. */
  const restoreRotationSource = Effect.fnUntraced(function* (
    binding: ProviderRuntimeBinding,
    source: { readonly key: string; readonly cursor: unknown },
  ) {
    yield* sessionDirectory.upsert({
      threadId: binding.threadId,
      provider: binding.provider,
      ...(binding.providerInstanceId !== undefined
        ? { providerInstanceId: binding.providerInstanceId }
        : {}),
      resumeCursor: source.cursor,
      status: "stopped",
      runtimePayload: rotationSourcePayload(null),
    });
    yield* rotation.cancel(binding.threadId, source.key);
    yield* Effect.logWarning("Unfinished session rotation restored its source", {
      threadId: binding.threadId,
    });
  });

  /**
   * Abandons a bound replacement whose first turn was certainly not delivered.
   * `refused` covers a send the provider rejected before dispatch, which undoes
   * `sent` unless another message used the replacement too. If this fails, the
   * saved source lets the next start finish the restore.
   */
  const abandonRotation = (threadId: ThreadId, refused = false) =>
    withRotationLease(
      threadId,
      Effect.gen(function* () {
        const binding = Option.getOrUndefined(yield* sessionDirectory.getBinding(threadId));
        const saved = readRotationSource(binding?.runtimePayload);
        const live = (yield* providerService.listSessions()).find((s) => s.threadId === threadId);
        if (
          !binding ||
          live?.activeTurnId ||
          live?.status === "running" ||
          (binding.provider === "claudeAgent" && claudeReplySaved(live?.resumeCursor))
        )
          return;
        const undo =
          refused && saved?.sent && !saved.shared ? { ...saved, sent: false } : undefined;
        const source = yield* rotation.unfinished(
          undo ? { ...binding, runtimePayload: rotationSourcePayload(undo) } : binding,
        );
        if (!source || source.sent) return;
        // Nothing is written until the replacement is known to be unused.
        if (undo) yield* saveRotationSource(binding, undo);
        if (live) yield* providerService.stopSession({ threadId }, "rotation");
        yield* restoreRotationSource(binding, source);
      }),
    ).pipe(Effect.ignoreCause({ log: true, message: "Failed to restore the rotation source" }));

  /** Records that the replacement may hold a turn. Returns whether this call recorded it. */
  const markRotationSent = Effect.fnUntraced(
    function* (threadId: ThreadId) {
      const binding = Option.getOrUndefined(yield* sessionDirectory.getBinding(threadId));
      const source = readRotationSource(binding?.runtimePayload);
      if (!binding || !source || source.shared) return false;
      yield* saveRotationSource(
        binding,
        source.sent ? { ...source, shared: true } : { ...source, sent: true },
      );
      return !source.sent;
    },
    (effect, threadId) => withRotationLease(threadId, effect),
  );

  const startSessionForThread = Effect.fn("ensureSessionForThread")(function* (
    threadId: ThreadId,
    createdAt: string,
    options: {
      /** What asked for this session. A Stop that covers it cancels the start. */
      readonly request: StoppableRequest;
      readonly modelSelection?: ModelSelection;
      readonly pendingTurnStart?: boolean;
      /** Only a user turn can carry the earlier conversation to a new provider. */
      readonly allowProviderHandoff?: boolean;
      readonly rotationInput?: string;
      readonly rotationActivity?: ReturnType<typeof rotationActivity>;
    },
  ) {
    const thread = yield* resolveThreadShell(threadId);
    if (!thread) {
      return yield* Effect.die(new Error(`Thread '${threadId}' was not found in read model.`));
    }

    const desiredRuntimeMode = thread.runtimeMode;
    const postponed = postponedModelSelections.get(threadId);
    const requestedModelSelection =
      options?.modelSelection ??
      (Equal.equals(postponed, thread.modelSelection) ? postponed : undefined);
    const resolveActiveSession = (threadId: ThreadId) =>
      providerService
        .listSessions()
        .pipe(Effect.map((sessions) => sessions.find((session) => session.threadId === threadId)));

    const [moveRestart] = yield* sql<{ move_id: string }>`
      SELECT move_id FROM project_move_provider_restarts WHERE thread_id=${threadId}`;
    const activeSession = yield* resolveActiveSession(threadId);
    const activeThreadSession =
      thread.session !== null && thread.session.status !== "stopped" && activeSession
        ? thread.session
        : null;
    if (
      activeThreadSession !== null &&
      activeSession !== undefined &&
      (activeThreadSession.providerInstanceId === undefined ||
        activeSession.providerInstanceId === undefined)
    ) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabel(activeThreadSession.providerName ?? undefined),
        method: "thread.turn.start",
        detail: `Thread '${threadId}' has an active provider session without a provider instance id.`,
      });
    }
    const currentInstanceId =
      activeThreadSession !== null &&
      activeSession !== undefined &&
      activeSession.providerInstanceId !== undefined
        ? activeSession.providerInstanceId
        : thread.modelSelection.instanceId;
    const desiredModelSelection = requestedModelSelection ?? thread.modelSelection;
    const desiredInstanceId = desiredModelSelection.instanceId;
    const desiredInfo = yield* providerService.getInstanceInfo(desiredInstanceId).pipe(
      Effect.mapError(
        () =>
          new ProviderAdapterRequestError({
            provider: providerErrorLabelFromInstanceHint({
              instanceId: String(desiredModelSelection.instanceId),
            }),
            method: "thread.turn.start",
            detail: `Requested provider instance '${desiredInstanceId}' is not configured in this build.`,
          }),
      ),
    );
    const desiredDriverKind = desiredInfo.driverKind;
    if (!isProviderDriverKind(desiredDriverKind)) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabel(String(desiredDriverKind)),
        method: "thread.turn.start",
        detail: `Requested provider instance '${desiredInstanceId}' uses unknown provider driver '${desiredDriverKind}'. The driver is not installed in this build.`,
      });
    }
    const preferredProvider: ProviderDriverKind = desiredDriverKind;
    // The binding, not the thread's model selection, records who holds the native
    // conversation: clients update the selection before the turn that switches.
    let binding = Option.getOrUndefined(yield* sessionDirectory.getBinding(threadId));
    // A restart or a failed cleanup can leave the binding on a replacement
    // that never took a turn. Return to the source before anything resumes it.
    let unfinished =
      binding && !activeSession && !moveRestart ? yield* rotation.unfinished(binding) : undefined;
    if (binding && unfinished && !unfinished.sent) {
      yield* restoreRotationSource(binding, unfinished);
      unfinished = undefined;
      binding = Option.getOrUndefined(yield* sessionDirectory.getBinding(threadId));
    }
    // A saved reply proves the replacement resumes by itself.
    if (
      binding &&
      readRotationSource(binding.runtimePayload) &&
      claudeReplySaved(binding.resumeCursor)
    )
      yield* saveRotationSource(binding, null);
    const project = yield* resolveProject(thread.projectId);
    const manager = project !== undefined && agentManagerRole(project, thread) !== null;
    const cursor = activeSession?.resumeCursor ?? binding?.resumeCursor;
    const boundInstanceId =
      activeSession?.providerInstanceId ??
      binding?.providerInstanceId ??
      thread.session?.providerInstanceId;
    const sameInstance = boundInstanceId === desiredInstanceId;
    const previousAccountId = claudeCursorAccount(cursor);
    let accountId: string | undefined;
    let accountChanged = false;
    let accountHandover = false;
    if (preferredProvider === "claudeAgent") {
      const settings = yield* serverSettingsService.getSettings;
      const instance = settings.providerInstances[desiredInstanceId];
      const raw = instance
        ? instance.config
        : desiredInstanceId === "claudeAgent"
          ? settings.providers.claudeAgent
          : undefined;
      if (
        raw &&
        typeof raw === "object" &&
        "accounts" in raw &&
        Array.isArray(raw.accounts) &&
        raw.accounts.length
      ) {
        const { config, environment } = claudeInstanceSettings(settings, desiredInstanceId);
        const self = EnvironmentId.make(
          (yield* fileSystem.readFileString(server.environmentIdPath)).trim(),
        );
        const owner = settings.claudePlanOwnerEnvironmentId ?? self;
        const store = new ClaudePlanChoiceStore(
          path.join(server.stateDir, "claude-plan-choices.sqlite"),
        );
        try {
          // One account for Assistant and Project threads alike.
          accountId = store.get(owner, desiredInstanceId).accountId ?? undefined;
        } finally {
          store.close();
        }
        if (
          sameInstance &&
          previousAccountId !== accountId &&
          activeSession &&
          (thread.session?.status === "running" ||
            thread.session?.status === "starting" ||
            activeSession.activeTurnId ||
            activeSession.claudeHasBackgroundWork)
        ) {
          return { manager };
        }
        // Compact, runtime-setting changes, and warm starts have no message to carry history.
        if (sameInstance && !options?.allowProviderHandoff && cursor) accountId = previousAccountId;
        accountChanged = sameInstance && previousAccountId !== accountId;
        if (accountChanged && cursor) {
          const previous = config.accounts?.find((entry) => entry.id === previousAccountId);
          const next = config.accounts?.find((entry) => entry.id === accountId);
          const previousHome = yield* resolveClaudeHomePath(
            { homePath: previous?.configDir ?? config.homePath },
            environment,
          ).pipe(Effect.provideService(Path.Path, path));
          const nextHome = yield* resolveClaudeHomePath(
            { homePath: next?.configDir ?? config.homePath },
            environment,
          ).pipe(Effect.provideService(Path.Path, path));
          accountHandover =
            Boolean(previousAccountId && !previous) ||
            (yield* claudeAccountHistoryMode(previousHome, nextHome).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            )) === "handover";
        }
      }
    }
    const handoffSource = moveRestart
      ? undefined
      : accountHandover
        ? { label: "the previous Claude account", instanceId: desiredInstanceId }
        : yield* resolveProviderHandoffSource({
            boundInstanceId,
            boundProvider: activeSession?.provider ?? binding?.provider,
            desiredInfo,
          });
    const desiredLabel = providerInstanceLabel(desiredInfo);
    if (handoffSource !== undefined) {
      if (options?.allowProviderHandoff !== true) {
        return yield* new ProviderAdapterRequestError({
          provider: preferredProvider,
          method: "thread.turn.start",
          detail: `Send a message to switch this thread from ${handoffSource.label} to ${desiredLabel} first.`,
        });
      }
      if (thread.session?.status === "running") {
        return yield* new ProviderAdapterRequestError({
          provider: preferredProvider,
          method: "thread.turn.start",
          detail: `Wait for ${handoffSource.label} to finish its turn, or stop it, before switching to ${desiredLabel}.`,
        });
      }
    }
    if (options?.pendingTurnStart === true && thread.session?.status !== "running") {
      yield* setThreadSession({
        threadId,
        session: {
          threadId,
          status: "starting",
          providerName: activeSession?.provider ?? preferredProvider,
          providerInstanceId: activeSession?.providerInstanceId ?? desiredInstanceId,
          runtimeMode: desiredRuntimeMode,
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
        // An earlier message can start its turn while this one is prepared.
        unlessRunning: true,
      });
    }
    // A handoff starts a fresh session, so in-session model rules don't apply to it.
    if (!moveRestart && thread.session !== null && handoffSource === undefined) {
      yield* rejectStartedThreadModelChangeIfRequired({
        threadId,
        currentModelSelection:
          activeSession?.model !== undefined
            ? {
                ...thread.modelSelection,
                instanceId: currentInstanceId,
                model: activeSession.model,
              }
            : thread.modelSelection,
        requestedModelSelection,
      });
    }
    const effectiveCwd = resolveThreadWorkspaceCwd({
      thread,
      projects: project ? [project] : [],
    });
    const refreshWorkspaceSnapshot = effectiveCwd
      ? providerRegistry
          .refreshWorkspaceSnapshot({ instanceId: desiredInstanceId, cwd: effectiveCwd })
          .pipe(Effect.forkDetach)
      : Effect.void;

    const spawnProviderSession = (input?: {
      readonly verifyClaudeResume?: boolean;
      readonly fresh?: boolean;
      readonly resumeCursor?: unknown;
      readonly provider?: ProviderDriverKind;
    }) =>
      unlessStopped(
        threadId,
        options.request,
        providerService.startSession(
          threadId,
          {
            threadId,
            ...(preferredProvider ? { provider: preferredProvider } : {}),
            ...(accountId ? { claudeAccountId: accountId } : {}),
            ...(input?.verifyClaudeResume ? { verifyClaudeResume: true } : {}),
            providerInstanceId: desiredInstanceId,
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
            ...(thread.title ? { title: thread.title } : {}),
            modelSelection: desiredModelSelection,
            ...(input?.resumeCursor !== undefined ? { resumeCursor: input.resumeCursor } : {}),
            runtimeMode: desiredRuntimeMode,
          },
          input?.fresh ? { fresh: true } : undefined,
        ),
      ).pipe(
        Effect.tap(() => Effect.sync(() => postponedModelSelections.delete(threadId))),
        Effect.tap(() => refreshWorkspaceSnapshot),
      );

    const startProviderSession = (input?: { readonly resumeCursor?: unknown }) =>
      spawnProviderSession({
        ...input,
        verifyClaudeResume: accountChanged && !accountHandover && Boolean(cursor),
      }).pipe(
        Effect.catch((error) => {
          if (
            !isProviderAdapterRequestError(error) ||
            !accountChanged ||
            (error.method !== "claude.account.resume" &&
              error.method !== CLAUDE_CONVERSATION_MISSING) ||
            !binding
          ) {
            return Effect.fail(error);
          }
          return Effect.gen(function* () {
            const pending = pendingProviderHandoffPayload({
              fromLabel: "the previous Claude account",
            });
            yield* sessionDirectory.upsert({
              threadId,
              provider: binding.provider,
              providerInstanceId: desiredInstanceId,
              resumeCursor: null,
              runtimePayload: pending,
            });
            const fresh = yield* spawnProviderSession();
            yield* sessionDirectory.upsert({
              threadId,
              provider: fresh.provider,
              providerInstanceId: desiredInstanceId,
              runtimePayload: pending,
            });
            return fresh;
          });
        }),
      );

    const bindSessionToThread = (session: ProviderSession) =>
      Effect.gen(function* () {
        if (session.providerInstanceId === undefined) {
          return yield* new ProviderAdapterRequestError({
            provider: providerErrorLabel(session.provider),
            method: "thread.turn.start",
            detail: `Provider session '${session.threadId}' started without a provider instance id.`,
          });
        }
        yield* setThreadSession({
          threadId,
          session: {
            threadId,
            status:
              options?.pendingTurnStart === true && session.status === "ready"
                ? "starting"
                : mapProviderSessionStatusToOrchestrationStatus(session.status),
            providerName: session.provider,
            providerInstanceId: session.providerInstanceId,
            runtimeMode: desiredRuntimeMode,
            // Provider turn ids are not orchestration turn ids.
            activeTurnId: null,
            lastError: session.lastError ?? null,
            updatedAt: session.updatedAt,
          },
          createdAt,
        });
      });

    if (moveRestart) {
      // Even on rollback the same native provider cannot resume its old local
      // conversation. Stop the adapter first because stop persists its cursor.
      if (activeSession) yield* providerService.stopSession({ threadId });
      yield* sessionDirectory.upsert({
        threadId,
        provider: preferredProvider,
        providerInstanceId: desiredInstanceId,
        runtimeMode: desiredRuntimeMode,
        resumeCursor: null,
        status: "stopped",
        runtimePayload: null,
      });
      const session = yield* startProviderSession();
      yield* sessionDirectory.upsert({
        threadId,
        provider: session.provider,
        providerInstanceId: desiredInstanceId,
        runtimePayload: pendingProviderHandoffPayload({ fromLabel: "the previous machine" }),
      });
      yield* bindSessionToThread(session);
      yield* sql`DELETE FROM project_move_provider_restarts WHERE thread_id=${threadId} AND move_id=${moveRestart.move_id}`;
      return { manager };
    }
    if (handoffSource !== undefined) {
      const detail = yield* resolveThreadDetail(threadId);
      const turnCount = (detail?.checkpoints ?? []).reduce(
        (max, checkpoint) => Math.max(max, checkpoint.checkpointTurnCount),
        0,
      );
      yield* Effect.logInfo("provider command reactor handing thread to another provider", {
        threadId,
        fromInstanceId: handoffSource.instanceId,
        toInstanceId: desiredInstanceId,
        turnCount,
      });
      if (activeSession !== undefined) {
        yield* providerService.stopSession({ threadId });
      }
      const pendingHandoff = pendingProviderHandoffPayload({ fromLabel: handoffSource.label });
      if (binding !== undefined) {
        // Nothing may resume the old native session into the new provider. Marking
        // the old binding keeps the handoff owed even if the new session never starts.
        yield* sessionDirectory.upsert({
          threadId,
          provider: binding.provider,
          ...(binding.providerInstanceId !== undefined
            ? { providerInstanceId: binding.providerInstanceId }
            : {}),
          resumeCursor: null,
          runtimePayload: pendingHandoff,
        });
      }
      const handoffSession = yield* startProviderSession();
      if (handoffSession.providerInstanceId !== undefined) {
        yield* sessionDirectory.upsert({
          threadId,
          provider: handoffSession.provider,
          providerInstanceId: handoffSession.providerInstanceId,
          runtimePayload: pendingHandoff,
        });
      }
      yield* bindSessionToThread(handoffSession);
      yield* orchestrationEngine.dispatch({
        type: "thread.activity.append",
        commandId: yield* serverCommandId("provider-switched"),
        threadId,
        activity: {
          id: yield* serverEventId(),
          tone: "info",
          kind: PROVIDER_SWITCHED_ACTIVITY_KIND,
          summary: `Switched from ${handoffSource.label} to ${desiredLabel}`,
          payload: {
            fromProviderInstanceId: handoffSource.instanceId,
            toProviderInstanceId: desiredInstanceId,
            fromLabel: handoffSource.label,
            toLabel: desiredLabel,
            turnCount,
          } satisfies ProviderSwitchedPayload,
          turnId: null,
          createdAt,
        },
        createdAt,
      });
      return { manager };
    }

    const sourceKey = manager && sessionKey(preferredProvider, desiredInstanceId, cursor);
    const ready = (session: ProviderSession) =>
      session.threadId === threadId &&
      session.provider === preferredProvider &&
      session.providerInstanceId === desiredInstanceId &&
      session.runtimeMode === desiredRuntimeMode &&
      session.status === "ready" &&
      !session.activeTurnId &&
      !session.claudeHasBackgroundWork;
    // A failed rollback can leave an adapter alive after restoring the durable
    // cursor. Never let a retry bypass verification by reusing that session.
    if (
      manager &&
      activeSession &&
      (!binding ||
        binding.providerInstanceId !== desiredInstanceId ||
        !sourceKey ||
        sessionKey(binding.provider, desiredInstanceId, binding.resumeCursor) !== sourceKey ||
        (thread.session?.status === "error" &&
          (!ready(activeSession) || !readAssistantRuntime(threadId)?.agents))) &&
      (yield* rotation.hasHandoff(threadId))
    ) {
      return yield* new ProviderAdapterRequestError({
        provider: preferredProvider,
        method: "thread.turn.start",
        detail: "Unable to verify the previous rotation. Stop the session before retrying.",
      });
    }
    const rotationInput = options?.rotationInput;
    const payload = binding?.runtimePayload;
    if (
      rotationInput !== undefined &&
      !(
        payload &&
        typeof payload === "object" &&
        (("continueAfterServerUpdate" in payload && payload.continueAfterServerUpdate) ||
          ("continueAfterServerUpdatePrepared" in payload &&
            payload.continueAfterServerUpdatePrepared))
      ) &&
      sourceKey &&
      binding &&
      !unfinished &&
      sameInstance &&
      !accountChanged &&
      binding.providerInstanceId === desiredInstanceId &&
      sessionKey(binding.provider, desiredInstanceId, binding.resumeCursor) === sourceKey &&
      !readPendingProviderHandoff(binding.runtimePayload) &&
      rotationIdle(thread, activeSession) &&
      !compactingThreadIds.has(threadId) &&
      !turnsAfterCompaction.has(threadId) &&
      !stoppingThreadIds.has(threadId)
    ) {
      const now = yield* DateTime.now;
      // On upgrade an untracked, cold binding has no native creation date.
      // Never charge it for the age of the visible thread or previous providers.
      const startedAt = activeSession?.createdAt ?? DateTime.formatIso(now);
      const prepared = yield* Effect.gen(function* () {
        if (
          !(yield* rotation.due({
            threadId,
            key: sourceKey,
            startedAt,
            now: DateTime.toEpochMillis(now),
            policy: rotationPolicy(process.env),
          }))
        )
          return false;
        const { text: brief } = yield* recoveryBrief(threadId, thread.projectId);
        if (brief.length + 2 + rotationInput.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS)
          return false;
        return yield* rotation.prepare(
          threadId,
          sourceKey,
          startedAt,
          brief,
          DateTime.formatIso(now),
        );
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning("Session rotation deferred: handoff unavailable", { threadId }).pipe(
            Effect.as(false),
          ),
        ),
      );
      if (prepared) {
        const activity =
          project?.assistant?.coordinatorThreadId === threadId
            ? options?.rotationActivity
            : undefined;
        if (activity) yield* activity.start;
        // The reactor has reserved this turn as starting. Recheck both the
        // projection and the adapter after the asynchronous snapshot/readback.
        const latest = yield* resolveThreadShell(threadId);
        const live = yield* resolveActiveSession(threadId);
        if (
          latest &&
          rotationIdle(latest, live, true) &&
          (live
            ? live.providerInstanceId === desiredInstanceId &&
              sessionKey(live.provider, desiredInstanceId, live.resumeCursor) === sourceKey
            : !activeSession)
        ) {
          const verify = Effect.fnUntraced(function* (
            candidate: ProviderSession,
            original: boolean,
          ) {
            const key = sessionKey(candidate.provider, desiredInstanceId, candidate.resumeCursor);
            const persisted = Option.getOrUndefined(yield* sessionDirectory.getBinding(threadId));
            const current = yield* resolveActiveSession(threadId);
            if (
              !key ||
              (key === sourceKey) !== original ||
              !ready(candidate) ||
              !current ||
              !ready(current) ||
              sessionKey(current.provider, desiredInstanceId, current.resumeCursor) !== key ||
              !persisted ||
              persisted.providerInstanceId !== desiredInstanceId ||
              sessionKey(persisted.provider, desiredInstanceId, persisted.resumeCursor) !== key ||
              !readAssistantRuntime(threadId)?.agents
            ) {
              return yield* new ProviderAdapterRequestError({
                provider: preferredProvider,
                method: "thread.turn.start",
                detail: "Could not verify the manager session during rotation.",
              });
            }
          });
          const restoreCursor = sessionDirectory.upsert({
            ...binding,
            resumeCursor: cursor,
            status: "stopped",
            runtimePayload: rotationSourcePayload(null),
          });
          yield* Effect.gen(function* () {
            // Saved first, so a crash anywhere past this point can be undone.
            yield* saveRotationSource(binding, { cursor, sent: false });
            if (live) yield* providerService.stopSession({ threadId }, "rotation");
            const fresh = yield* spawnProviderSession({ fresh: true });
            yield* verify(fresh, false);
            yield* bindSessionToThread(fresh);
            options?.rotationActivity?.bind(
              !activeSession && thread.session?.lastError === CLAUDE_CONVERSATION_MISSING_DETAIL,
            );
          }).pipe(
            Effect.catch((failure) =>
              Effect.gen(function* () {
                // Restarting the old session would undo the stop. The binding
                // still returns to it below, for the next message to resume.
                if (isProviderValidationError(failure) && failure.stoppedWhileStarting) {
                  activity?.cancel();
                  yield* rotation.cancel(threadId, sourceKey);
                  return yield* failure;
                }
                const remaining = yield* resolveActiveSession(threadId);
                if (
                  remaining &&
                  sessionKey(remaining.provider, desiredInstanceId, remaining.resumeCursor) ===
                    sourceKey
                ) {
                  yield* verify(remaining, true);
                  yield* saveRotationSource(binding, null);
                } else {
                  if (remaining) {
                    if (
                      remaining.providerInstanceId !== desiredInstanceId ||
                      remaining.provider !== preferredProvider ||
                      remaining.activeTurnId ||
                      remaining.claudeHasBackgroundWork ||
                      remaining.status === "running"
                    )
                      return yield* new ProviderAdapterRequestError({
                        provider: preferredProvider,
                        method: "thread.turn.start",
                        detail: "Cannot safely stop the replacement session.",
                      });
                    yield* providerService.stopSession({ threadId }, "rotation");
                  }
                  yield* restoreCursor;
                  const restored = yield* spawnProviderSession({
                    resumeCursor: cursor,
                    verifyClaudeResume: preferredProvider === "claudeAgent",
                  });
                  // A provider may silently create another session if native resume fails.
                  // Do not send on it as though it had the original conversation.
                  yield* verify(restored, true);
                  yield* bindSessionToThread(restored);
                }
                activity?.rollback();
                yield* rotation.cancel(threadId, sourceKey);
                yield* Effect.logWarning("Session rotation rolled back", { threadId });
              }).pipe(
                // A failed cleanup or failed resume may already have updated the directory.
                Effect.catch((error) => restoreCursor.pipe(Effect.andThen(Effect.fail(error)))),
              ),
            ),
          );
          return { manager, rotated: true };
        }
        activity?.cancel();
        yield* rotation.cancel(threadId, sourceKey);
      }
    }

    const existingSessionThreadId =
      thread.session && thread.session.status !== "stopped" && activeSession ? thread.id : null;
    if (existingSessionThreadId) {
      const runtimeModeChanged = thread.runtimeMode !== thread.session?.runtimeMode;
      const cwdChanged = effectiveCwd !== activeSession?.cwd;
      // A Project role change or a Memory or role-file save rebuilds the session's role
      // block. A steer into a starting or running turn keeps the session; the next
      // idle turn restarts it.
      const assistantRoleChanged =
        thread.session?.status !== "starting" &&
        thread.session?.status !== "running" &&
        (readAssistantRuntime(threadId)?.roleKey ?? "none") !==
          assistantRoleKey({ project, thread });
      const sessionModelSwitch = (yield* providerService.getCapabilities(desiredInstanceId))
        .sessionModelSwitch;
      const modelChanged =
        requestedModelSelection !== undefined &&
        requestedModelSelection.model !== activeSession?.model;
      const instanceChanged =
        requestedModelSelection !== undefined &&
        activeSession?.providerInstanceId !== requestedModelSelection.instanceId;
      const shouldRestartForModelChange = modelChanged && sessionModelSwitch === "unsupported";
      // The binding records what the live session runs. The map is empty after a
      // server restart and does not see sessions started without a choice.
      const saved = binding?.runtimePayload;
      const liveModelSelection =
        saved && typeof saved === "object" && "modelSelection" in saved
          ? saved.modelSelection
          : threadModelSelections.get(threadId);
      const modelSelectionChanged =
        preferredProvider === "claudeAgent" &&
        requestedModelSelection !== undefined &&
        !Equal.equals(liveModelSelection, requestedModelSelection);
      // Replacing the session would cut off a turn that is starting or running.
      const postponeModelSelection =
        modelSelectionChanged &&
        !instanceChanged &&
        hasTurn(thread.session, activeSession, yield* providerService.isSessionBusy(threadId));
      const shouldRestartForModelSelectionChange = modelSelectionChanged && !postponeModelSelection;

      if (
        !accountChanged &&
        !runtimeModeChanged &&
        !cwdChanged &&
        !instanceChanged &&
        !shouldRestartForModelChange &&
        !shouldRestartForModelSelectionChange &&
        !assistantRoleChanged
      ) {
        if (postponeModelSelection) postponedModelSelections.set(threadId, requestedModelSelection);
        else postponedModelSelections.delete(threadId);
        yield* refreshWorkspaceSnapshot;
        return { manager, postponeModelSelection };
      }

      const resumeCursor = shouldRestartForModelChange
        ? undefined
        : (activeSession?.resumeCursor ?? undefined);
      yield* Effect.logInfo("provider command reactor restarting provider session", {
        threadId,
        existingSessionThreadId,
        currentProvider: activeSession?.provider,
        currentInstanceId,
        desiredInstanceId,
        desiredProvider: desiredModelSelection.instanceId,
        currentRuntimeMode: thread.session?.runtimeMode,
        desiredRuntimeMode: thread.runtimeMode,
        runtimeModeChanged,
        previousCwd: activeSession?.cwd,
        desiredCwd: effectiveCwd,
        cwdChanged,
        modelChanged,
        instanceChanged,
        shouldRestartForModelChange,
        shouldRestartForModelSelectionChange,
        assistantRoleChanged,
        hasResumeCursor: resumeCursor !== undefined,
      });
      const restartedSession = yield* startProviderSession(
        resumeCursor !== undefined ? { resumeCursor } : undefined,
      );
      yield* Effect.logInfo("provider command reactor restarted provider session", {
        threadId,
        previousSessionId: existingSessionThreadId,
        restartedSessionThreadId: restartedSession.threadId,
        provider: restartedSession.provider,
        runtimeMode: restartedSession.runtimeMode,
        cwd: restartedSession.cwd,
      });
      yield* bindSessionToThread(restartedSession);
      return { manager };
    }

    // The replacement may have taken its turn before a crash. Claude alone knows
    // whether it was saved. Only a confirmed absence returns to the source, and
    // a missing source stops with that error instead of starting empty.
    const startedSession =
      binding && unfinished && sameInstance && !accountChanged
        ? yield* spawnProviderSession({ verifyClaudeResume: true }).pipe(
            Effect.catch((error) =>
              isProviderAdapterRequestError(error) && error.method === CLAUDE_CONVERSATION_MISSING
                ? restoreRotationSource(binding, unfinished).pipe(
                    Effect.andThen(
                      spawnProviderSession({
                        resumeCursor: unfinished.cursor,
                        verifyClaudeResume: true,
                      }),
                    ),
                  )
                : Effect.fail(error),
            ),
          )
        : yield* startProviderSession(undefined).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                // Other providers have no signal that means "never saved", so a
                // failed resume proves nothing. Keep both sessions on record.
                if (
                  !binding ||
                  activeSession ||
                  !sameInstance ||
                  binding.provider === "claudeAgent" ||
                  !readRotationSource(binding.runtimePayload)?.sent ||
                  !(yield* rotation.hasHandoff(threadId)) ||
                  !(isProviderAdapterProcessError(error) || isProviderAdapterRequestError(error))
                )
                  return yield* error;
                return yield* new ProviderAdapterRequestError({
                  provider: binding.provider,
                  method: "thread.turn.start",
                  detail: `This thread was moving to a new session when it was interrupted, and that session could not be reopened (${error.detail}). Control Plane cannot tell whether your last message was delivered, so it was not sent again. Send a message to retry, or start a new thread if this keeps happening.`,
                  cause: error,
                });
              }),
            ),
          );
    yield* bindSessionToThread(startedSession);
    return { manager };
  });
  const ensureSessionForThread = (...input: Parameters<typeof startSessionForThread>) =>
    withRotationLease(input[0], startSessionForThread(...input));

  /**
   * Prefix the conversation so far when the thread's provider still owes it.
   * Slash commands pass through verbatim, and the next plain message carries it.
   */
  const withPendingProviderHandoff = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly turnSequence: number;
    readonly providerInput: string | undefined;
  }) {
    const binding = Option.getOrUndefined(yield* sessionDirectory.getBinding(input.threadId));
    const pending = readPendingProviderHandoff(binding?.runtimePayload);
    const budget = providerHandoffBudget(input.providerInput);
    if (
      pending === undefined ||
      input.providerInput?.startsWith("/") ||
      budget < MIN_PROVIDER_HANDOFF_CHARS
    ) {
      return { providerInput: input.providerInput, handoffDelivered: false };
    }
    const messages = (yield* resolveThreadDetail(input.threadId))?.messages ?? [];
    // Host clocks and client-provided message IDs cannot order a conversation
    // across machines. Use the local append sequence and the triggering turn
    // as its upper bound, including messages replayed by a coordinator move.
    const ordered = yield* sql<{ messageId: MessageId }>`
      WITH history AS (
        SELECT sequence,
          CASE WHEN event_type='thread.history-restored'
            THEN json_extract(payload_json, '$.event.type') ELSE event_type END AS kind,
          CASE WHEN event_type='thread.message-sent' THEN json_extract(payload_json, '$.messageId')
            WHEN event_type='thread.history-restored' THEN json_extract(payload_json, '$.event.payload.messageId') END AS id
        FROM orchestration_events
        WHERE aggregate_kind='thread' AND stream_id=${input.threadId}
          AND sequence < ${input.turnSequence}
          AND event_type IN ('thread.created', 'thread.message-sent', 'thread.history-restored')
      )
      SELECT id AS messageId FROM history
      WHERE kind='thread.message-sent' AND id != ${input.messageId}
        AND sequence > (SELECT COALESCE(MAX(sequence),0) FROM history WHERE kind='thread.created')
      GROUP BY id ORDER BY MIN(sequence)
    `;
    const byId = new Map(messages.map((message) => [message.id, message]));
    const orderedIds = new Set(ordered.map(({ messageId }) => messageId));
    const prunedThroughSequence = yield* readPrunedThroughSequence(sql);
    const fallbackRows =
      prunedThroughSequence > 0 &&
      orderedIds.size < messages.filter((message) => message.id !== input.messageId).length
        ? yield* sql<{ messageId: MessageId }>`
            SELECT message_id AS messageId
            FROM projection_thread_messages
            WHERE thread_id = ${input.threadId}
              AND message_id != ${input.messageId}
              AND NOT EXISTS (
                SELECT 1
                FROM orchestration_events
                WHERE aggregate_kind = 'thread'
                  AND stream_id = ${input.threadId}
                  AND sequence >= ${input.turnSequence}
                  AND (
                    (
                      event_type = 'thread.message-sent'
                      AND json_extract(payload_json, '$.messageId') = projection_thread_messages.message_id
                    )
                    OR (
                      event_type = 'thread.history-restored'
                      AND json_extract(payload_json, '$.event.type') = 'thread.message-sent'
                      AND json_extract(payload_json, '$.event.payload.messageId') = projection_thread_messages.message_id
                    )
                  )
              )
            ORDER BY created_at ASC, rowid ASC
          `
        : [];
    const fallbackPrevious = fallbackRows.flatMap(({ messageId }) => {
      if (orderedIds.has(messageId)) return [];
      const message = byId.get(messageId);
      return message
        ? [{ ...message, text: resultWithoutQuestions(message.text, message.source) }]
        : [];
    });
    const orderedPrevious = ordered.flatMap(({ messageId }) => {
      const message = byId.get(messageId);
      return message
        ? [{ ...message, text: resultWithoutQuestions(message.text, message.source) }]
        : [];
    });
    const previous = [...fallbackPrevious, ...orderedPrevious];
    const handoff = formatProviderHandoff({
      messages: previous,
      fromLabel: pending.fromLabel,
      maxChars: budget,
    });
    return {
      providerInput:
        handoff === undefined
          ? input.providerInput
          : input.providerInput
            ? `${handoff}\n\n${input.providerInput}`
            : handoff,
      handoffDelivered: true,
    };
  });

  const buildSendTurnRequestForThread = Effect.fnUntraced(function* (input: {
    readonly rotationActivity: ReturnType<typeof rotationActivity>;
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly turnSequence: number;
    readonly stopId?: string | undefined;
    readonly batch?: readonly MessageId[];
    readonly messageText: string;
    readonly peerDigest?: string;
    readonly moved?: boolean;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
    readonly modelSelection?: ModelSelection;
    readonly interactionMode?: "default" | "plan";
    readonly createdAt: string;
  }) {
    const thread = yield* resolveThreadShell(input.threadId);
    if (!thread) {
      return yield* Effect.die(
        new Error(`Thread '${input.threadId}' was not found in read model.`),
      );
    }
    const ensured = yield* ensureSessionForThread(input.threadId, input.createdAt, {
      request: { sequence: input.turnSequence, stopId: input.stopId },
      ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
      pendingTurnStart: true,
      allowProviderHandoff: true,
      ...(!input.moved && !input.messageText.trimStart().startsWith("/")
        ? { rotationInput: input.messageText, rotationActivity: input.rotationActivity }
        : {}),
    });
    if (input.modelSelection !== undefined) {
      threadModelSelections.set(input.threadId, input.modelSelection);
    }
    const { providerInput: normalizedInput, handoffDelivered } = yield* withPendingProviderHandoff({
      threadId: input.threadId,
      messageId: input.messageId,
      turnSequence: input.turnSequence,
      providerInput: toNonEmptyProviderInput(input.messageText),
    });
    const normalizedAttachments = input.attachments ?? [];
    const activeSession = yield* providerService
      .listSessions()
      .pipe(
        Effect.map((sessions) => sessions.find((session) => session.threadId === input.threadId)),
      );
    const sessionModelSwitch =
      activeSession === undefined
        ? "in-session"
        : activeSession.providerInstanceId === undefined
          ? yield* new ProviderAdapterRequestError({
              provider: providerErrorLabel(activeSession.provider),
              method: "thread.turn.start",
              detail: `Active provider session '${activeSession.threadId}' is missing a provider instance id.`,
            })
          : (yield* providerService.getCapabilities(activeSession.providerInstanceId))
              .sessionModelSwitch;
    const requestedModelSelection =
      input.modelSelection ?? threadModelSelections.get(input.threadId) ?? thread.modelSelection;
    const modelForTurn =
      sessionModelSwitch === "unsupported" && input.modelSelection === undefined
        ? activeSession?.model !== undefined
          ? {
              ...requestedModelSelection,
              model: activeSession.model,
            }
          : requestedModelSelection
        : "postponeModelSelection" in ensured && ensured.postponeModelSelection
          ? undefined
          : input.modelSelection;

    const { manager } = ensured;
    const key =
      manager &&
      activeSession?.providerInstanceId &&
      sessionKey(
        activeSession.provider,
        activeSession.providerInstanceId,
        activeSession.resumeCursor,
      );
    const pending =
      key && activeSession
        ? yield* rotation.observe(input.threadId, key, activeSession.createdAt)
        : undefined;
    const ordinary = !normalizedInput?.startsWith("/") && !handoffDelivered && !input.moved;
    const brief = ordinary && !sendingRotation.has(input.threadId) ? pending : undefined;
    const ready =
      ordinary &&
      manager &&
      !brief &&
      (isAgentPushMessageId(input.messageId) || isStatusMessageId(input.messageId))
        ? yield* linkedWorkersFor(input.threadId, thread.projectId).pipe(
            Effect.flatMap((linkedWorkers) =>
              readyWorkContext({
                threadId: input.threadId,
                messageId: input.messageId,
                batch: input.batch,
                linkedWorkers,
              }),
            ),
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.catch(() =>
              Effect.logWarning("Ready work context unavailable", {
                threadId: input.threadId,
              }).pipe(
                Effect.as(
                  "Hold follow-through. Work state could not be verified. Check current Status and owner before acting. Do not replay actions.",
                ),
              ),
            ),
          )
        : "";
    const base = [input.peerDigest, normalizedInput].filter(Boolean).join("\n\n");
    // Startup can outlive a permission change. The saved handoff proves
    // recoverability, but only a new snapshot may enter a provider prompt.
    const snapshot = brief ? yield* recoveryBrief(input.threadId, thread.projectId) : undefined;
    const extra = snapshot?.text ?? ready;
    const guard =
      brief || "rotated" in ensured
        ? Effect.gen(function* () {
            const current = yield* resolveThreadShell(input.threadId);
            const live = (yield* providerService.listSessions()).find(
              (s) => s.threadId === input.threadId,
            );
            if (
              !current ||
              current.projectId !== thread.projectId ||
              current.settledAt ||
              !live ||
              !rotationIdle(current, live, true) ||
              stoppingThreadIds.has(input.threadId) ||
              !key ||
              live.providerInstanceId !== activeSession?.providerInstanceId ||
              sessionKey(live.provider, String(live.providerInstanceId), live.resumeCursor) !==
                key ||
              !(yield* rotation.reserved(input.threadId, input.messageId, input.turnSequence)) ||
              (snapshot?.tasksEnabled &&
                (yield* serverSettingsService.getSettings).assistant.tasks === "off")
            ) {
              input.rotationActivity.cancel();
              return yield* new ProviderAdapterRequestError({
                provider: providerErrorLabel(activeSession?.provider),
                method: "thread.turn.start",
                detail:
                  "The manager turn was stopped or its permissions or pending work changed during rotation.",
              });
            }
          })
        : undefined;
    if (guard) yield* guard;
    // Drop the optional digest first. Never silently omit a hold instruction
    // when an event is near the provider input limit.
    const body =
      extra && extra.length + 2 + base.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
        ? normalizedInput
        : base;
    const providerInput = [extra, body].filter(Boolean).join("\n\n");
    return {
      guard,
      withoutDigest: input.peerDigest
        ? [extra, normalizedInput].filter(Boolean).join("\n\n")
        : providerInput,
      acknowledgeRotation: brief?.acknowledge,
      request: {
        threadId: input.threadId,
        ...(providerInput ? { input: providerInput } : {}),
        ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
        ...(modelForTurn !== undefined ? { modelSelection: modelForTurn } : {}),
        ...(input.interactionMode !== undefined ? { interactionMode: input.interactionMode } : {}),
      },
      handoffDelivered,
    };
  });

  const maybeGenerateAndRenameWorktreeBranchForFirstTurn = Effect.fn(
    "maybeGenerateAndRenameWorktreeBranchForFirstTurn",
  )(function* (input: {
    readonly threadId: ThreadId;
    readonly branch: string | null;
    readonly worktreePath: string | null;
    readonly messageText: string;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
  }) {
    if (!input.branch || !input.worktreePath) {
      return;
    }
    if (!isTemporaryWorktreeBranch(input.branch)) {
      return;
    }

    const oldBranch = input.branch;
    const cwd = input.worktreePath;
    const attachments = input.attachments ?? [];
    yield* Effect.gen(function* () {
      const settings = yield* projectSettingsForThread(input.threadId);
      const modelSelection =
        settings.sourceControlWriterModelSelection === null
          ? settings.textGenerationModelSelection
          : resolveSourceControlWriterModelSelection(
              settings,
              yield* providerRegistry.getProviders,
            );

      const generated = yield* textGeneration.generateBranchName({
        cwd,
        message: input.messageText,
        ...(attachments.length > 0 ? { attachments } : {}),
        modelSelection,
      });
      if (!generated) return;

      const targetBranch = buildGeneratedWorktreeBranchName(generated.branch);
      if (targetBranch === oldBranch) return;

      const renamed = yield* gitWorkflow.renameBranch({ cwd, oldBranch, newBranch: targetBranch });
      yield* orchestrationEngine.dispatch({
        type: "thread.meta.update",
        commandId: yield* serverCommandId("worktree-branch-rename"),
        threadId: input.threadId,
        branch: renamed.branch,
        worktreePath: cwd,
      });
      yield* vcsStatusBroadcaster.refreshStatus(cwd).pipe(Effect.ignoreCause({ log: true }));
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider command reactor failed to generate or rename worktree branch", {
          threadId: input.threadId,
          cwd,
          oldBranch,
          cause: Cause.pretty(cause),
        }),
      ),
    );
  });

  const maybeGenerateThreadTitleForFirstTurn = Effect.fn("maybeGenerateThreadTitleForFirstTurn")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly messageText: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly titleSeed?: string;
      readonly expectedTitle: string;
      readonly expectedVersion: CommandId | null;
    }) {
      const attachments = input.attachments ?? [];
      yield* Effect.gen(function* () {
        const { textGenerationModelSelection: modelSelection } = yield* projectSettingsForThread(
          input.threadId,
        );

        const generated = yield* textGeneration
          .generateThreadTitle({
            cwd: input.cwd,
            message: input.messageText,
            ...(attachments.length > 0 ? { attachments } : {}),
            modelSelection,
          })
          .pipe(
            Effect.retry({
              times: 2,
              schedule: Schedule.exponential("2 seconds"),
            }),
          );
        if (!generated) return;

        const thread = yield* resolveThreadShell(input.threadId);
        if (!thread) return;
        if (!canReplaceThreadTitle(thread.title, input.titleSeed)) {
          return;
        }

        yield* orchestrationEngine.dispatch({
          type: "thread.title.generate.complete",
          commandId: yield* serverCommandId("thread-title-rename"),
          threadId: input.threadId,
          title: generated.title === DEFAULT_THREAD_TITLE ? input.expectedTitle : generated.title,
          expectedTitle: input.expectedTitle,
          expectedVersion: input.expectedVersion,
          needsRefinement:
            generated.needsRefinement === true || generated.title === DEFAULT_THREAD_TITLE,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider command reactor failed to generate or rename thread title", {
            threadId: input.threadId,
            cwd: input.cwd,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    },
  );

  const maybeRefineThreadTitle = Effect.fn("maybeRefineThreadTitle")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* resolveThreadShell(threadId);
    if (
      !thread?.titleState?.needsRefinement ||
      thread.titleState.source !== "generated" ||
      thread.titleRegeneration != null ||
      thread.latestTurn?.state !== "completed" ||
      thread.session?.status !== "ready"
    )
      return;
    const detail = yield* resolveThreadDetail(threadId);
    if (
      !detail ||
      detail.messages.filter((message) => message.role === "user" && !isProgressExchange(message))
        .length !== 1
    )
      return;
    yield* orchestrationEngine.dispatch({
      type: "thread.title.refine",
      commandId: yield* serverCommandId("thread-title-refine"),
      threadId,
      expectedVersion: thread.titleState.version,
    });
  });

  const regenerateThreadTitle = Effect.fn("regenerateThreadTitle")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.meta-updated" }>,
    requestId: CommandId,
  ) {
    if (event.payload.regenerateTitle !== true) {
      return { _tag: "Superseded" } as const;
    }

    const thread = yield* resolveThreadDetail(event.payload.threadId);
    if (!thread || thread.titleRegeneration?.requestId !== requestId) {
      return { _tag: "Superseded" } as const;
    }

    const { message, attachments } = formatThreadTitleContext(thread.messages);
    if (message.length === 0) {
      return { _tag: "Completed", title: undefined } as const;
    }

    const previousTitle = event.payload.previousTitle ?? thread.title;
    if (thread.title !== previousTitle) {
      return { _tag: "Superseded" } as const;
    }
    const project = yield* resolveProject(thread.projectId);
    const cwd =
      resolveThreadWorkspaceCwd({
        thread,
        projects: project ? [project] : [],
      }) ?? process.cwd();
    const { textGenerationModelSelection: modelSelection } = resolveProjectSettings(
      yield* serverSettingsService.getSettings,
      thread.projectId,
    ).settings;
    const generated = yield* textGeneration.generateThreadTitle({
      cwd,
      message,
      previousTitle,
      ...(attachments.length > 0 ? { attachments } : {}),
      modelSelection,
    });
    if (generated.title === DEFAULT_THREAD_TITLE || generated.title === previousTitle) {
      return { _tag: "Completed", title: undefined } as const;
    }

    const latestThread = yield* resolveThreadShell(event.payload.threadId);
    if (
      !latestThread ||
      latestThread.titleRegeneration?.requestId !== requestId ||
      latestThread.title !== previousTitle
    ) {
      return { _tag: "Superseded" } as const;
    }

    return { _tag: "Completed", title: generated.title } as const;
  });
  const dispatchThreadTitleRegenerationCompletion = Effect.fn(
    "dispatchThreadTitleRegenerationCompletion",
  )(function* (input: {
    readonly threadId: ThreadId;
    readonly requestId: CommandId;
    readonly title?: string;
  }) {
    yield* orchestrationEngine.dispatch({
      type: "thread.title.regeneration.complete",
      commandId: yield* serverCommandId("thread-title-regeneration-complete"),
      threadId: input.threadId,
      requestId: input.requestId,
      ...(input.title !== undefined ? { title: input.title } : {}),
    });
  });
  const findPendingThreadTitles = Effect.fn("findPendingThreadTitles")(function* () {
    const readModel = yield* projectionSnapshotQuery.getCommandReadModel();
    return {
      interruptedRegenerations: readModel.threads.flatMap((thread) => {
        const requestId = thread.titleRegeneration?.requestId;
        return requestId === undefined ? [] : [{ threadId: thread.id, requestId }];
      }),
      refinementThreadIds: readModel.threads
        .filter((thread) => thread.titleState?.needsRefinement)
        .map((thread) => thread.id),
    };
  });
  const clearInterruptedThreadTitleRegenerations = Effect.fn(
    "clearInterruptedThreadTitleRegenerations",
  )(function* (
    interrupted: ReadonlyArray<{ readonly threadId: ThreadId; readonly requestId: CommandId }>,
  ) {
    yield* Effect.forEach(
      interrupted,
      ({ threadId, requestId }) => {
        return dispatchThreadTitleRegenerationCompletion({
          threadId,
          requestId,
        }).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) {
              return Effect.interrupt;
            }
            return Effect.logWarning(
              "provider command reactor failed to clear interrupted title regeneration",
              {
                threadId,
                cause: Cause.pretty(cause),
              },
            );
          }),
        );
      },
      { discard: true },
    );
  });
  const processThreadTitleRegenerationSafely = Effect.fn("processThreadTitleRegenerationSafely")(
    function* (event: Extract<ProviderIntentEvent, { type: "thread.meta-updated" }>) {
      if (event.payload.regenerateTitle !== true) {
        return;
      }

      const requestId = event.payload.titleRegeneration?.requestId ?? event.commandId;
      if (requestId === null) {
        return;
      }
      const result = yield* regenerateThreadTitle(event, requestId).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.failCause(cause);
          }
          return Effect.logWarning("provider command reactor failed to regenerate thread title", {
            threadId: event.payload.threadId,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as({ _tag: "Completed", title: undefined } as const));
        }),
      );
      if (result._tag === "Superseded") {
        return;
      }

      const completion = {
        threadId: event.payload.threadId,
        requestId,
        ...(result.title !== undefined ? { title: result.title } : {}),
      };
      yield* dispatchThreadTitleRegenerationCompletion(completion).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.failCause(cause);
          }
          return Effect.logWarning(
            "provider command reactor retrying title regeneration completion",
            {
              threadId: event.payload.threadId,
              cause: Cause.pretty(cause),
            },
          ).pipe(Effect.andThen(dispatchThreadTitleRegenerationCompletion(completion)));
        }),
      );
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.failCause(cause);
          }
          return Effect.logWarning(
            "provider command reactor failed to complete title regeneration",
            {
              threadId: event.payload.threadId,
              cause: Cause.pretty(cause),
            },
          );
        }),
      ),
  );
  const threadTitleRegenerationWorker = yield* makeDrainableWorker(
    processThreadTitleRegenerationSafely,
  );

  /**
   * For a Project coordinator, the heads-ups about peer messages since its
   * previous turn, which it reads instead of being woken for each one.
   */
  const coordinatorPeerDigest = (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly messageId: MessageId;
  }) =>
    Effect.gen(function* () {
      const project = Option.getOrUndefined(
        yield* projectionSnapshotQuery.getProjectShellById(input.projectId),
      );
      if (project?.assistant?.coordinatorThreadId !== input.threadId) return undefined;
      // The digest only needs the two prompt boundaries. Loading a coordinator's
      // entire history here can stall every socket on the SQLite event loop.
      const messages = yield* sql<{ id: string; role: string; createdAt: string }>`
        SELECT message_id AS id, role, created_at AS "createdAt"
        FROM projection_thread_messages INDEXED BY idx_projection_thread_messages_thread_created_id
        WHERE thread_id = ${input.threadId} AND role = 'user'
          AND (created_at, message_id) <= (
            SELECT created_at, message_id FROM projection_thread_messages
            WHERE thread_id = ${input.threadId} AND message_id = ${input.messageId} AND role = 'user'
          )
        ORDER BY created_at DESC, message_id DESC LIMIT 2
      `;
      const current = messages[0];
      if (current?.id !== input.messageId) return undefined;
      const activities = yield* sql<{
        kind: string;
        summary: string;
        detail: string | null;
        createdAt: string;
      }>`
        SELECT kind, summary, json_extract(payload_json, '$.detail') AS detail, created_at AS "createdAt"
        FROM projection_thread_activities INDEXED BY idx_projection_thread_activities_thread_kind
        WHERE thread_id = ${input.threadId} AND kind = ${AGENT_PEER_FYI_KIND}
          AND created_at > ${messages[1]?.createdAt ?? ""} AND created_at <= ${current.createdAt}
        ORDER BY sequence, created_at, activity_id
      `;
      return peerFyiDigest({
        messageId: input.messageId,
        messages: messages.toReversed(),
        activities: activities.map((row) => ({ ...row, payload: { detail: row.detail } })),
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("peer message heads-ups not read", {
          threadId: input.threadId,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(undefined)),
      ),
    );

  const processTurnStartRequested = Effect.fn("processTurnStartRequested")(function* (
    receivedEvent: Extract<ProviderIntentEvent, { type: "thread.turn-start-requested" }>,
  ) {
    const resumed =
      receivedEvent.commandId !== null ? resumedTurnStarts.get(receivedEvent.commandId) : undefined;
    const event = resumed ? { ...receivedEvent, payload: resumed.event.payload } : receivedEvent;
    const key = turnStartKeyForEvent(event);
    if (yield* hasHandledTurnStartRecently(key)) {
      return;
    }

    const thread = yield* resolveThreadShell(event.payload.threadId);
    if (!thread) {
      return;
    }
    const turnStart = yield* projectionSnapshotQuery.getTurnStartMessage({
      threadId: thread.id,
      messageId: event.payload.messageId,
    });
    if (Option.isNone(turnStart) || turnStart.value.message.role !== "user") {
      yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.start.failed",
        summary: "Provider turn start failed",
        detail: `User message '${event.payload.messageId}' was not found for turn start request.`,
        turnId: null,
        createdAt: event.payload.createdAt,
        requestId: event.payload.messageId,
      });
      return;
    }
    const { message, hasOtherUserMessages, handoffTranscript } = turnStart.value;
    const owner = message.source?.kind === "agent" ? message.source.replyTo : undefined;
    const stopId = owner ? agentStopId(owner, thread.id, message.id) : undefined;
    const stoppable: StoppableRequest = { sequence: event.sequence, stopId };
    let refusedBeforeSend = false;
    let resultDelivery: "registry-deferred" | "uncertain" | undefined;
    const appendTurnStartFailure = (summary: string, detail: string, deliveryHeld = false) =>
      appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.start.failed",
        summary,
        detail,
        deliveryHeld,
        refusedBeforeSend,
        turnId: null,
        createdAt: event.payload.createdAt,
        ...(resultDelivery ? { resultDelivery } : {}),
        requestId: event.payload.messageId,
      });
    if (isProgressQuestion(message.text))
      return yield* appendTurnStartFailure(
        "Clarification held",
        "Progress questions cannot start or steer a provider turn.",
      );
    const answerTurnId = message.source?.kind === "agent" ? message.source.answerTurnId : undefined;
    const staleAnswer = () =>
      appendTurnStartFailure(
        "Worker clarification was not sent",
        "The original worker turn is no longer running. Start a fresh request to continue.",
      );
    const stillAnswering = Effect.gen(function* () {
      const current = yield* resolveThreadShell(thread.id);
      if (
        current?.session?.status !== "running" ||
        current.session.activeTurnId !== answerTurnId ||
        stoppingThreadIds.has(thread.id)
      )
        return false;
      return (yield* providerService.listSessions()).some(
        (session) => session.threadId === thread.id && session.activeTurnId === answerTurnId,
      );
    });
    if (answerTurnId && !(yield* stillAnswering)) return yield* staleAnswer();
    if (resumed && turnsAfterCompaction.get(event.payload.threadId) !== resumed.queued) {
      return yield* appendTurnStartFailure(
        "Queued message was not sent",
        "The queued message was canceled before it could resume. Send it again to continue.",
      );
    }

    /**
     * From here on the provider may have the message, so a restart must not send it again.
     * A server that shuts down keeps the message instead, and the next start sends it.
     */
    const handOver = Effect.suspend(() =>
      shutdown.begun
        ? Effect.interrupt
        : markHandedOver(sql, thread.id, message.id, receivedEvent.sequence),
    );
    const noLongerWaiting = removeWaitingStart(sql, thread.id, message.id).pipe(
      Effect.ignore({ log: true, message: "failed to clear a message that is no longer waiting" }),
    );

    /** The user or a manager stopped this turn before it reached the agent. That is not an error. */
    const settleStoppedStart = Effect.gen(function* () {
      yield* noLongerWaiting;
      const session = (yield* resolveThreadShell(thread.id))?.session;
      const live = (yield* providerService.listSessions()).some((s) => s.threadId === thread.id);
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      // Only while this start still owns the session: a queued Stop or a newer
      // turn sets its own status.
      if (session?.status === "starting")
        yield* orchestrationEngine.dispatch(
          {
            type: "thread.session.set",
            commandId: yield* serverCommandId("provider-session-set"),
            threadId: thread.id,
            session: { ...session, status: live ? "ready" : "stopped", updatedAt: createdAt },
            createdAt,
          },
          { canceledPushSequence: event.sequence },
        );
      if (owner) {
        // The manager's own Stop or a session stop settles a managed request.
        // After any other Stop, only this entry tells its sender.
        const settled = yield* sql`
          SELECT 1 FROM orchestration_command_receipts
          WHERE command_id = ${stopId ?? null} AND status = 'accepted'
          UNION ALL
          SELECT 1 FROM orchestration_events
          WHERE aggregate_kind = 'thread' AND stream_id = ${thread.id}
            AND sequence > ${event.sequence}
            AND event_type = 'thread.session-stop-requested'
          LIMIT 1`;
        if (settled.length) return;
      }
      yield* appendTurnStartFailure(
        "Message was not sent",
        "The agent was stopped before it started on this message. Send it again to continue.",
      );
    });

    const handleTurnStartFailure = (cause: Cause.Cause<unknown>) => {
      // A shutdown takes the provider down as well. The next start decides on the message.
      if (shutdown.begun || Cause.hasInterruptsOnly(cause)) {
        return Effect.void;
      }
      const only = cause.reasons.length === 1 ? cause.reasons[0] : undefined;
      if (
        only &&
        Cause.isFailReason(only) &&
        isProviderValidationError(only.error) &&
        only.error.stoppedWhileStarting &&
        !answerTurnId
      )
        return settleStoppedStart;
      if (
        only &&
        Cause.isFailReason(only) &&
        isProviderValidationError(only.error) &&
        only.error.modelRefusedBeforeSend
      )
        refusedBeforeSend = true;
      const detail = formatFailureDetail(cause);
      // Failure of an answer to T1 must never fail a newer T2.
      if (answerTurnId)
        return appendTurnStartFailure("Worker clarification was not sent", detail).pipe(
          Effect.asVoid,
        );
      // The session is fine, and "error" would end the messages that still wait for it.
      if (
        only &&
        Cause.isFailReason(only) &&
        isProviderValidationError(only.error) &&
        only.error.untracked
      )
        return appendTurnStartFailure("Provider turn start failed", detail).pipe(Effect.asVoid);
      return setThreadSessionErrorOnTurnStartFailure({
        threadId: event.payload.threadId,
        detail,
        createdAt: event.payload.createdAt,
        refused: refusedBeforeDispatch(cause),
      }).pipe(
        Effect.flatMap(() => appendTurnStartFailure("Provider turn start failed", detail)),
        Effect.asVoid,
      );
    };

    const recoverTurnStartFailure = (cause: Cause.Cause<unknown>) =>
      handleTurnStartFailure(cause).pipe(
        Effect.catchCause((recoveryCause) =>
          Effect.logWarning("provider command reactor failed to recover turn start failure", {
            eventType: event.type,
            threadId: event.payload.threadId,
            cause: Cause.pretty(recoveryCause),
            originalCause: Cause.pretty(cause),
          }),
        ),
      );

    // Reuse the lazy check at each delivery boundary, including commands
    // handled without a normal provider turn.
    let requiredModel = message.source?.kind === "agent" ? message.source.requiredModel : undefined;
    // A local continuation may carry only the sender. Recover an explicit
    // creation requirement from the original message even after compaction.
    if (message.source?.kind === "agent" && hasOtherUserMessages && !requiredModel) {
      const [first] = yield* sql<{
        model: string | null;
      }>`SELECT json_extract(source_json,'$.requiredModel') AS model
        FROM projection_thread_messages WHERE thread_id=${thread.id} AND role='user'
          AND message_id GLOB ${AGENT_FIRST_MESSAGE_PREFIX + "*"} AND json_extract(source_json,'$.kind')='agent'
        ORDER BY created_at, message_id LIMIT 1`;
      requiredModel = first?.model ?? undefined;
    }
    if (event.payload.messageId.startsWith(MANAGER_PHASE_PREFIX)) {
      const [mismatch] = yield* sql`SELECT 1 FROM manager_phases
        WHERE request_id=${event.payload.messageId}
        AND json_extract(scope_json,'$.requestedModel') IS NOT NULL
        AND json_extract(scope_json,'$.requestedModel') IS NOT ${requiredModel ?? null}`;
      if (mismatch) {
        refusedBeforeSend = true;
        return yield* appendTurnStartFailure(
          "Assignment blocked",
          "The delivered model requirement differs from the approved scope.",
        );
      }
    }
    if (requiredModel !== undefined && message.text.trimStart().startsWith("/")) {
      refusedBeforeSend = true;
      return yield* appendTurnStartFailure(
        "Assignment blocked",
        "Cannot verify a required model for a native command.",
      );
    }
    const phaseAuthorized = event.payload.messageId.startsWith(MANAGER_PHASE_PREFIX)
      ? managerPhases(sql).canDeliver(event.payload.messageId, thread.projectId, thread.id)
      : undefined;
    const authCommandHandled = yield* Effect.gen(function* () {
      // Native account commands belong to the thread's existing provider session.
      const instanceId =
        thread.session?.providerInstanceId ??
        event.payload.modelSelection?.instanceId ??
        thread.modelSelection.instanceId;
      const handled = yield* providerAuthService.tryHandlePromptCommand({
        instanceId,
        text: message.text,
        ...(phaseAuthorized ? { phaseAuthorized } : {}),
        hasAttachments: (message.attachments?.length ?? 0) > 0,
        beforeHandover: Effect.orDie(handOver),
      });
      if (!handled) {
        return false;
      }
      yield* noLongerWaiting;

      const instanceInfo = yield* providerService.getInstanceInfo(instanceId);
      yield* setThreadSession({
        threadId: thread.id,
        session: {
          threadId: thread.id,
          status: "stopped",
          providerName: instanceInfo.driverKind,
          providerInstanceId: instanceId,
          runtimeMode: thread.runtimeMode,
          activeTurnId: null,
          lastError: null,
          updatedAt: event.payload.createdAt,
        },
        createdAt: event.payload.createdAt,
      });
      yield* orchestrationEngine.dispatch({
        type: "thread.activity.append",
        commandId: yield* serverCommandId("provider-sign-out"),
        threadId: thread.id,
        activity: {
          id: yield* serverEventId(),
          tone: "info",
          kind: "provider.auth.signed-out",
          summary: "Provider signed out",
          payload: { providerInstanceId: instanceId },
          turnId: null,
          createdAt: event.payload.createdAt,
        },
        createdAt: event.payload.createdAt,
      });
      return true;
    }).pipe(
      // An authorization refusal can precede session creation. A synthetic
      // error session would make a queued Stop look for a nonexistent binding.
      Effect.catchTag("ProviderSetupError", (error) =>
        Effect.gen(function* () {
          if (!phaseAuthorized || error.operation !== "authorizePhaseLogout") return yield* error;
          yield* appendTurnStartFailure("Provider sign-out withheld", error.detail);
          return true;
        }),
      ),
      Effect.catchCause((cause) => recoverTurnStartFailure(cause).pipe(Effect.as(true))),
    );
    if (authCommandHandled) {
      return;
    }

    const ready = yield* ensureThreadWorktree(thread).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : recoverTurnStartFailure(cause).pipe(Effect.as(false)),
      ),
    );
    if (!ready) return;

    const isCompactCommand = isCompactCommandMessage(message);
    if (!hasOtherUserMessages && !isCompactCommand) {
      const project = yield* resolveProject(thread.projectId);
      const generationCwd =
        resolveThreadWorkspaceCwd({
          thread,
          projects: project ? [project] : [],
        }) ?? process.cwd();
      const generationInput = {
        messageText: assistantCitationsToPlainText(message.text),
        ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
        ...(event.payload.titleSeed !== undefined ? { titleSeed: event.payload.titleSeed } : {}),
      };

      yield* maybeGenerateAndRenameWorktreeBranchForFirstTurn({
        threadId: event.payload.threadId,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        ...generationInput,
      }).pipe(forkTracked);

      if (
        thread.titleState?.source !== "manual" &&
        canReplaceThreadTitle(thread.title, event.payload.titleSeed)
      ) {
        yield* maybeGenerateThreadTitleForFirstTurn({
          threadId: event.payload.threadId,
          cwd: generationCwd,
          expectedTitle: thread.title,
          expectedVersion: thread.titleState?.version ?? null,
          ...generationInput,
        }).pipe(forkTracked);
      }
    }

    let compactionSessionEnsured = false;
    const handleCompactionFailure = (cause: Cause.Cause<unknown>) => {
      if (shutdown.begun || Cause.hasInterruptsOnly(cause)) {
        return Effect.void;
      }
      if (
        cause.reasons.some(
          (reason) =>
            Cause.isFailReason(reason) &&
            isProviderValidationError(reason.error) &&
            reason.error.stoppedWhileStarting,
        )
      )
        return settleStoppedStart;
      const detail = formatFailureDetail(cause);
      if (!compactionSessionEnsured) {
        return setThreadSessionErrorOnTurnStartFailure({
          threadId: event.payload.threadId,
          detail,
          createdAt: event.payload.createdAt,
        }).pipe(
          Effect.flatMap(() => appendTurnStartFailure("Context compaction failed", detail)),
          Effect.asVoid,
        );
      }
      return appendTurnStartFailure("Context compaction failed", detail).pipe(
        Effect.ensuring(
          restoreCompaction(event.payload.threadId).pipe(
            Effect.catchCause((restoreCause) =>
              Effect.logWarning("failed to restore provider session after compaction failure", {
                threadId: event.payload.threadId,
                cause: Cause.pretty(restoreCause),
              }),
            ),
          ),
        ),
        Effect.asVoid,
      );
    };
    const recoverCompactionFailure = (cause: Cause.Cause<unknown>) =>
      handleCompactionFailure(cause).pipe(
        Effect.catchCause((recoveryCause) =>
          Effect.logWarning("provider command reactor failed to recover compaction failure", {
            eventType: event.type,
            threadId: event.payload.threadId,
            cause: Cause.pretty(recoveryCause),
            originalCause: Cause.pretty(cause),
          }),
        ),
      );
    if (isCompactCommand) {
      if (!hasOtherUserMessages) {
        return yield* appendTurnStartFailure(
          "Context compaction failed",
          "Context compaction requires an existing conversation.",
        );
      }
      const latestThread = yield* resolveThreadShell(event.payload.threadId);
      if (
        compactingThreadIds.has(event.payload.threadId) ||
        turnsAfterCompaction.has(event.payload.threadId) ||
        latestThread?.session?.status === "starting" ||
        latestThread?.session?.status === "running"
      ) {
        yield* appendTurnStartFailure(
          "Context compaction failed",
          "Context compaction is unavailable while a provider turn is running.",
        );
        return;
      }
      compactingThreadIds.add(event.payload.threadId);
      unsettledAfterCompaction.delete(event.payload.threadId);
      const clearCompacting = Effect.sync(
        () => void compactingThreadIds.delete(event.payload.threadId),
      );
      yield* withProjectWriter(
        sql,
        thread.projectId,
        Effect.gen(function* () {
          yield* ensureSessionForThread(
            event.payload.threadId,
            event.payload.createdAt,
            event.payload.modelSelection !== undefined
              ? {
                  request: stoppable,
                  modelSelection: event.payload.modelSelection,
                  pendingTurnStart: true,
                }
              : { request: stoppable, pendingTurnStart: true },
          );
          compactionSessionEnsured = true;
          if (event.payload.modelSelection !== undefined) {
            threadModelSelections.set(event.payload.threadId, event.payload.modelSelection);
          }
          yield* handOver;
          yield* providerService.compactThread(
            event.payload.threadId,
            event.payload.modelSelection,
            event.payload.messageId,
            phaseAuthorized,
          );
          yield* noLongerWaiting;
        }),
        "provider",
      ).pipe(
        Effect.andThen(restoreCompaction(event.payload.threadId, true)),
        Effect.andThen(clearCompacting),
        Effect.andThen(resumeTurnsAfterCompaction(event.payload.threadId)),
        Effect.catchCause((cause) =>
          recoverCompactionFailure(cause).pipe(
            Effect.ensuring(clearCompacting),
            Effect.andThen(
              cancelTurnsAfterCompaction(
                event.payload.threadId,
                "Context compaction failed. Send this message again to continue.",
              ),
            ),
            Effect.andThen(
              Effect.suspend(() => {
                const unsettled = unsettledAfterCompaction.get(event.payload.threadId);
                return unsettled ? settleRefusedStart(unsettled) : Effect.void;
              }),
            ),
          ),
        ),
        forkTracked,
      );
      return;
    }
    if (
      !resumed &&
      (compactingThreadIds.has(event.payload.threadId) ||
        turnsAfterCompaction.has(event.payload.threadId))
    ) {
      const queued = turnsAfterCompaction.get(event.payload.threadId) ?? [];
      queued.push(event);
      turnsAfterCompaction.set(event.payload.threadId, queued);
      return;
    }
    const blockedSwitch = yield* describeSwitchBlockedByRunningTurn({
      session: thread.session,
      claude: event.payload.modelSelection
        ? (yield* providerService.listSessions()).find(
            (live) => live.threadId === thread.id && live.provider === "claudeAgent",
          )
        : undefined,
      modelSelection: event.payload.modelSelection ?? thread.modelSelection,
    });
    if (blockedSwitch !== undefined) {
      return yield* appendTurnStartFailure("Provider switch failed", blockedSwitch);
    }
    const results = isAgentPushMessageId(event.payload.messageId)
      ? yield* readResults({ messageId: event.payload.messageId }).pipe(
          Effect.catchCause((cause) => recoverTurnStartFailure(cause).pipe(Effect.as(null))),
        )
      : [];
    if (!results) return;
    const linked = results.some(
      (item) => item.source?.kind === "agent" && item.source.linkedResult,
    );
    const batched = results.length > 1;
    const renderBatch = (members: typeof results) =>
      members
        .map(
          (item, index) =>
            `[${index + 1}/${members.length}] ${resultWithoutQuestions(item.text, item.source)}`,
        )
        .join("\n\n");
    const providerText = batched
      ? renderBatch(results)
      : projectComposerContextForProvider({
          text: resultWithoutQuestions(message.text, message.source),
          records: message.context?.records ?? [],
        });
    const peerDigest = providerText.startsWith("/")
      ? undefined
      : yield* coordinatorPeerDigest({
          threadId: thread.id,
          projectId: thread.projectId,
          messageId: event.payload.messageId,
        });
    const activity = rotationActivity(event.payload.threadId, event.sequence);
    const sendTurnRequest = yield* buildSendTurnRequestForThread({
      rotationActivity: activity,
      threadId: event.payload.threadId,
      messageId: event.payload.messageId,
      turnSequence: event.sequence,
      stopId,
      ...(batched ? { batch: results.map((item) => item.messageId) } : {}),
      ...(peerDigest ? { peerDigest } : {}),
      moved: Boolean(handoffTranscript),
      messageText: [
        handoffTranscript && !providerText.startsWith("/")
          ? `Recent conversation on the original machine:\n${handoffTranscript}`
          : undefined,
        providerText,
      ]
        .filter((part) => part !== undefined)
        .join("\n\n"),
      ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
      ...(event.payload.modelSelection !== undefined
        ? { modelSelection: event.payload.modelSelection }
        : {}),
      interactionMode: event.payload.interactionMode,
      createdAt: event.payload.createdAt,
    }).pipe(
      Effect.onError(() =>
        activity.isBound() ? abandonRotation(event.payload.threadId) : Effect.void,
      ),
      // A bound replacement is only a success once it accepts the turn below.
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && activity.isBound() ? Effect.void : activity.finish(exit),
      ),
      Effect.map(Option.some),
      Effect.catchCause((cause) => {
        if (
          linked &&
          cause.reasons.find(Cause.isFailReason)?.error instanceof LinkedRegistryUnavailable
        ) {
          resultDelivery = "registry-deferred";
        }
        // Building the request failed before sendTurn could run. Never infer
        // non-delivery from a transport error after entering the adapter.
        refusedBeforeSend = requiredModel !== undefined && !linked && !answerTurnId;
        return handleTurnStartFailure(cause).pipe(Effect.as(Option.none()));
      }),
    );

    if (Option.isNone(sendTurnRequest)) {
      return;
    }

    // Never hold the Project writer while waiting for a peer. The final
    // Stop check below covers the entire refresh.
    const refreshed =
      machines && placements && results.length
        ? yield* refreshQuestionsByMessage(
            machines,
            placements,
            thread.projectId,
            thread.id,
            results,
          )
        : [];
    const deliveringRotation = sendTurnRequest.value.acknowledgeRotation !== undefined;
    if (deliveringRotation) sendingRotation.add(thread.id);
    let dispatched = false;
    let markedSent = false;
    const send = withProjectWriter(
      sql,
      thread.projectId,
      Effect.gen(function* () {
        const { guard, request } = sendTurnRequest.value;
        const statusNote = batched
          ? "Control Plane supersedes all Status instructions above. Treat each result separately. Never reopen completed or unlinked work. Before any Status action, verify with cp_status_list that the visible row still lists that worker and matches that request. Otherwise take no Status action. Never repeat an update on retry."
          : yield* resultStatusNote(
              thread.projectId,
              thread.id,
              event.payload.messageId,
              message.source?.kind === "agent" ? message.source.threadId : undefined,
            );
        // A sibling can be archived while another peer is answering. Read
        // one atomic registry snapshot after all refreshes, before delivery.
        // A failed read is a known pre-send failure. Let the existing bounded
        // start recovery reconstruct the original batch and refresh it again.
        const records = linked
          ? yield* readLinkedRegistry.pipe(Effect.orElseSucceed(() => null))
          : [];
        const eligible = records?.length
          ? results.filter((item) => !archivedResult(item, thread.projectId, records))
          : results;
        const empty = results.length > 0 && !eligible.length;
        if (guard) yield* guard;
        if (!guard || empty) {
          // Stop may have committed while an ordinary session was spawning,
          // before its queued shutdown runs. Match only this managed request
          // or a shutdown after this start. For results, the same untargeted
          // interrupt that bars retry also cancels the entire pending send.
          if (owner || isAgentPushMessageId(event.payload.messageId)) {
            const canceled = yield* sql`
              SELECT 1 FROM orchestration_command_receipts
              WHERE command_id = ${stopId ?? null} AND status = 'accepted'
              UNION ALL
              SELECT 1 FROM orchestration_events
              WHERE aggregate_kind = 'thread' AND stream_id = ${thread.id}
                AND sequence > ${event.sequence}
                AND (event_type = 'thread.session-stop-requested'
                  OR (${isAgentPushMessageId(event.payload.messageId) ? 1 : 0} = 1
                    AND event_type = 'thread.turn-interrupt-requested'
                    AND json_extract(payload_json, '$.turnId') IS NULL))
              LIMIT 1`;
            if (empty || canceled.length) {
              // A ready adapter is projected as starting until adoption. An
              // unsent result has no provider completion to release that slot.
              if (isAgentPushMessageId(event.payload.messageId)) {
                const release = Effect.gen(function* () {
                  const session = (yield* resolveThreadShell(thread.id))?.session;
                  if (session?.status !== "starting" || session.activeTurnId !== null) return;
                  const live = (yield* providerService.listSessions()).find(
                    (item) => item.threadId === thread.id,
                  );
                  if (
                    live?.status !== "ready" ||
                    live.activeTurnId != null ||
                    live.providerInstanceId !== session.providerInstanceId ||
                    stoppingThreadIds.has(thread.id)
                  ) {
                    return;
                  }
                  const createdAt = DateTime.formatIso(yield* DateTime.now);
                  yield* orchestrationEngine.dispatch(
                    {
                      type: "thread.session.set",
                      commandId: yield* serverCommandId("provider-session-set"),
                      threadId: thread.id,
                      session: { ...session, status: "ready", updatedAt: createdAt },
                      createdAt,
                    },
                    { canceledPushSequence: event.sequence },
                  );
                });
                yield* release.pipe(
                  Effect.ignore({
                    log: true,
                    message: "failed to release canceled result startup",
                  }),
                );
              }
              yield* noLongerWaiting;
              // Skip success hooks and failure retries. Stop owns the transition.
              return yield* Effect.interrupt;
            }
          }
        }
        if (!records) {
          resultDelivery = "registry-deferred";
          return yield* registryUnavailable();
        }
        // Dispatch and provider delivery are asynchronous. Never move an old
        // answer to the next human turn, or mark that turn as failed.
        if (answerTurnId && !(yield* stillAnswering)) {
          yield* staleAnswer();
          return yield* Effect.interrupt;
        }
        // Keep the correction last, outside the optional digest and snapshot.
        const note = statusNote
          ? localResultNote(thread.id, statusNote)
          : message.source?.kind === "agent" && !answerTurnId
            ? placedManagerTurnNote(thread.id, event.payload.messageId)
            : "";
        const questions = refreshed.flatMap((group) =>
          eligible.some((item) => item.messageId === group.messageId) &&
          records.some((record) =>
            matchesQuestionPlacement(record, group.source, thread.projectId, thread.id),
          )
            ? group.questions
            : [],
        );
        // Session preparation only prepends context to this normalized suffix.
        // Rebuild from the original member rows without searching worker text.
        const reduced = eligible.length !== results.length;
        const body = (prepared: string) =>
          reduced
            ? prepared.slice(0, -providerText.trim().length) + renderBatch(eligible).trim()
            : prepared;
        const hasQuestions = questions.some(Boolean);
        const input =
          note || reduced || hasQuestions
            ? {
                ...request,
                input: hasQuestions
                  ? linkedResultInput(
                      body(request.input ?? ""),
                      body(sendTurnRequest.value.withoutDigest),
                      questions,
                      note,
                    )
                  : [body(request.input ?? ""), note].filter(Boolean).join("\n\n"),
              }
            : request;
        // A correction can commit after dequeue, including during session startup.
        if (
          (thread.quietThread || isStatusMessageId(message.id)) &&
          message.source?.kind !== "agent"
        ) {
          const held = yield* sql`
            SELECT 1 FROM projection_thread_activities
            WHERE thread_id=${thread.id} AND kind='status.answer-held'
              AND json_extract(payload_json,'$.requestId')=${message.id} LIMIT 1`;
          if (held.length) {
            yield* appendTurnStartFailure(
              "Decision delivery held",
              "A correction arrived before delivery. Confirm the current instruction with the coordinator.",
              true,
            );
            return yield* Effect.interrupt;
          }
        }
        yield* handOver;
        if (isStopped(thread.id, stoppable)) return yield* stoppedBeforeSend;
        markedSent = yield* markRotationSent(thread.id);
        dispatched = true;
        if (linked) resultDelivery = "uncertain";
        // A turn that starts late, with no row left that names this request, would
        // answer nobody. Its sender is told that it did not start instead.
        const isTracked = sql`
          SELECT 1 FROM projection_turns
          WHERE thread_id = ${thread.id} AND pending_message_id = ${message.id} LIMIT 1`.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.orElseSucceed(() => false),
        );
        return yield* phaseAuthorized || requiredModel !== undefined || owner
          ? providerService.sendTurn(input, {
              ...(owner ? { isTracked } : {}),
              ...(requiredModel !== undefined ? { requiredModel } : {}),
              ...(phaseAuthorized ? { phaseAuthorized } : {}),
              ...(answerTurnId ? { expectedTurnId: answerTurnId } : {}),
            })
          : answerTurnId
            ? providerService.sendTurn(input, { expectedTurnId: answerTurnId })
            : providerService.sendTurn(input);
      }).pipe(
        // An error after dispatch may still have delivered the turn. Keep the
        // replacement then, and let the next start check what it saved.
        Effect.onError((cause) => {
          if (!activity.isBound()) return Effect.void;
          if (!dispatched) return abandonRotation(thread.id);
          return markedSent && refusedBeforeDispatch(cause)
            ? abandonRotation(thread.id, true)
            : Effect.void;
        }),
      ),
      "provider",
    ).pipe(
      Effect.onExit((exit) => {
        if (!activity.isBound()) return Effect.void;
        const refused = Exit.isFailure(exit) && (!dispatched || refusedBeforeDispatch(exit.cause));
        return (refused ? Effect.void : activity.reportLostSource).pipe(
          Effect.andThen(activity.finish(exit)),
        );
      }),
      Effect.tap((accepted) => {
        // A same-turn steer leaves projection_turns.pending_message_id on
        // the original prompt. Record only an acknowledged user message.
        const userSteer =
          !!thread.session?.activeTurnId &&
          accepted.turnId === thread.session.activeTurnId &&
          accepted.threadId === thread.id &&
          message.source?.kind !== "agent";
        return Effect.gen(function* () {
          const replyTo = message.source?.kind === "agent" ? message.source.replyTo : undefined;
          const [joined] =
            replyTo && accepted.threadId === thread.id
              ? yield* sql<{ sameSender: number }>`
                  SELECT json_extract(own.source_json, '$.replyTo') IS ${replyTo} AS "sameSender"
                  FROM projection_turns t
                  LEFT JOIN projection_thread_messages own ON own.message_id = t.pending_message_id
                  WHERE t.thread_id = ${thread.id} AND t.turn_id = ${accepted.turnId}
                    AND t.pending_message_id IS NOT ${message.id}`
              : [];
          yield* markAccepted(
            sql,
            { threadId: thread.id, messageId: message.id, sequence: receivedEvent.sequence },
            accepted.turnId,
            userSteer || !!joined,
          ).pipe(Effect.ignore({ log: true, message: "failed to note an accepted message" }));
          if (!userSteer && !joined) return;
          const createdAt = DateTime.formatIso(yield* DateTime.now);
          yield* orchestrationEngine.dispatch({
            type: "thread.activity.append",
            // The result of the turn answers both requests of one sender: this one is handled.
            commandId: joined?.sameSender
              ? CommandId.make(agentPushId(thread.id, message.id))
              : yield* serverCommandId(joined ? "request-joined" : "user-steer"),
            threadId: thread.id,
            createdAt,
            activity: {
              id: yield* serverEventId(),
              kind: joined ? REQUEST_JOINED_KIND : "provider.user-steer.accepted",
              tone: "info",
              summary: joined
                ? "Request added to the running turn"
                : "User message delivered to the active turn",
              turnId: accepted.turnId,
              createdAt,
              payload: { requestId: message.id },
            },
          });
        }).pipe(Effect.ignore({ log: true, message: "Failed to record user steer" }));
      }),
      Effect.tap(
        () =>
          sendTurnRequest.value.acknowledgeRotation?.pipe(
            Effect.ignore({ log: true, message: "failed to acknowledge session rotation" }),
          ) ?? Effect.void,
      ),
      Effect.tap(() =>
        sendTurnRequest.value.handoffDelivered
          ? clearPendingProviderHandoff(event.payload.threadId).pipe(
              Effect.ignore({ log: true, message: "failed to clear delivered provider handoff" }),
            )
          : Effect.void,
      ),
      Effect.asVoid,
      Effect.catchCause(recoverTurnStartFailure),
      Effect.ensuring(
        deliveringRotation ? Effect.sync(() => sendingRotation.delete(thread.id)) : Effect.void,
      ),
    );
    // The forked send settles `sent` from here on, so drop the entry the post-processing hook uses.
    if (resumed && event.commandId !== null) resumedTurnStarts.delete(event.commandId);
    yield* send.pipe(
      Effect.ensuring(resumed ? Deferred.succeed(resumed.sent, undefined) : Effect.void),
      forkTracked,
    );
  });

  /**
   * An interrupted start leaves its thread "starting" when a newer request is
   * waiting, for that request to take over. If it was refused instead, nothing
   * is left to run, so the thread is stopped. While the thread compacts, a
   * failed compaction runs this again once it has ended.
   */
  const settleRefusedStart = (event: QueuedTurnStart) =>
    Effect.gen(function* () {
      const { threadId } = event.payload;
      const session = (yield* resolveThreadShell(threadId))?.session;
      if (session?.status !== "starting") return;
      if (compactingThreadIds.has(threadId) || turnsAfterCompaction.has(threadId)) {
        unsettledAfterCompaction.set(threadId, event);
        return;
      }
      if (
        (yield* providerService.isSessionBusy(threadId)) ||
        (yield* providerService.listSessions()).some((live) => live.threadId === threadId)
      )
        return;
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      yield* setThreadSession({
        threadId,
        session: { ...session, status: "stopped", updatedAt: createdAt },
        createdAt,
        unlessNewerThan: event.sequence,
      });
    }).pipe(Effect.ignoreCause({ log: true, message: "failed to settle a refused start" }));

  const processSessionStopRequested = Effect.fn("processSessionStopRequested")(function* (
    event: Extract<
      ProviderIntentEvent,
      { type: "thread.session-stop-requested" | "thread.turn-interrupt-requested" }
    >,
  ) {
    const thread = yield* resolveThreadShell(event.payload.threadId);
    if (!thread) {
      return;
    }

    const now = event.payload.createdAt;
    const wasCompacting = compactingThreadIds.has(thread.id);
    stoppingThreadIds.add(thread.id);
    const clearStopping = Effect.sync(() => void stoppingThreadIds.delete(thread.id));
    yield* cancelTurnsAfterCompaction(
      thread.id,
      "The session was stopped during context compaction. Send this message again to continue.",
    ).pipe(
      Effect.andThen(
        endedStart(event) || (thread.session && thread.session.status !== "stopped")
          ? providerService.stopSession({ threadId: thread.id })
          : Effect.void,
      ),
      Effect.matchCauseEffect({
        onFailure: (cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.interrupt;
          }
          const detail = formatFailureDetail(cause);
          return Effect.sync(() => {
            stoppingThreadIds.delete(thread.id);
            return wasCompacting && !compactingThreadIds.has(thread.id);
          }).pipe(
            Effect.flatMap((compactionSettled) =>
              compactionSettled ? restoreCompaction(thread.id) : Effect.void,
            ),
            Effect.andThen(
              appendProviderFailureActivity({
                threadId: thread.id,
                kind: "provider.session.stop.failed",
                summary: "Provider session stop failed",
                detail,
                turnId: null,
                createdAt: now,
              }),
            ),
          );
        },
        onSuccess: () =>
          setThreadSession({
            threadId: thread.id,
            session: {
              threadId: thread.id,
              status: "stopped",
              providerName: thread.session?.providerName ?? null,
              ...(thread.session?.providerInstanceId !== undefined
                ? { providerInstanceId: thread.session.providerInstanceId }
                : {}),
              runtimeMode: thread.session?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
              activeTurnId: null,
              lastError: thread.session?.lastError ?? null,
              updatedAt: now,
            },
            createdAt: now,
            // Writing "stopped" drops the waiting message. Still "starting" here
            // means one arrived after this interrupt, and its start comes next.
            unlessNewerThan:
              event.type === "thread.turn-interrupt-requested" &&
              thread.session?.status === "starting"
                ? event.sequence
                : undefined,
          }),
      }),
      Effect.ensuring(clearStopping),
    );
  });

  const processTurnInterruptRequested = Effect.fn("processTurnInterruptRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-interrupt-requested" }>,
  ) {
    // Native interrupts act on the whole session. A delayed interrupt for
    // an older turn must leave a pending result alone.
    if (event.payload.turnId !== undefined) {
      const pending = yield* sql`
        SELECT 1 FROM projection_turns
        WHERE thread_id = ${event.payload.threadId} AND state = 'pending' AND turn_id IS NULL
          AND pending_message_id GLOB ${AGENT_PUSH_MESSAGE_PREFIX + "*"}
          AND checkpoint_turn_count IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM projection_thread_sessions
            WHERE thread_id = ${event.payload.threadId} AND active_turn_id = ${event.payload.turnId}
          )
        LIMIT 1`;
      if (pending.length) return;
    }
    yield* cancelTurnsAfterCompaction(
      event.payload.threadId,
      "Context compaction was interrupted. Send this message again to continue.",
    );
    const thread = yield* resolveThreadShell(event.payload.threadId);
    if (!thread) {
      return;
    }
    // This interrupt ended a start, so there is no turn left for the provider to
    // interrupt, and asking it to would resume the agent.
    if (
      endedStart(event) &&
      !(yield* providerService.listSessions()).some((live) => live.threadId === thread.id)
    )
      return yield* processSessionStopRequested(event);
    const session = thread.session;
    // Adoption replaces the pending row. A targeted Stop can only act
    // on the same running turn, even if the send won the race above.
    if (
      event.payload.turnId !== undefined &&
      session?.activeTurnId != null &&
      session.activeTurnId !== event.payload.turnId
    ) {
      return;
    }
    if (!session || session.status === "stopped") {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.interrupt.failed",
        summary: "Provider turn interrupt failed",
        detail: "No active provider session is bound to this thread.",
        turnId: event.payload.turnId ?? null,
        createdAt: event.payload.createdAt,
      });
    }

    const recoverInterruptFailure = (cause: Cause.Cause<unknown>) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.interrupt;
      }

      const detail = formatFailureDetail(cause);
      return Effect.gen(function* () {
        const latestThread = yield* resolveThreadShell(event.payload.threadId);
        const latestSession = latestThread?.session;
        if (
          !latestSession ||
          latestSession.status === "stopped" ||
          latestSession.status === "ready" ||
          (event.payload.turnId !== undefined &&
            latestSession.activeTurnId !== null &&
            latestSession.activeTurnId !== event.payload.turnId)
        ) {
          return;
        }

        yield* providerService.stopSession({ threadId: event.payload.threadId }).pipe(
          Effect.catchCause((stopCause) => {
            if (Cause.hasInterruptsOnly(stopCause)) {
              return Effect.interrupt;
            }
            return Effect.logWarning(
              "provider command reactor failed to stop session after interrupt failure",
              {
                threadId: event.payload.threadId,
                cause: Cause.pretty(stopCause),
                originalCause: Cause.pretty(cause),
              },
            );
          }),
        );
        const stoppedThread = yield* resolveThreadShell(event.payload.threadId);
        const stoppedSession = stoppedThread?.session;
        if (
          !stoppedSession ||
          stoppedSession.status === "stopped" ||
          stoppedSession.status === "ready" ||
          (event.payload.turnId !== undefined &&
            stoppedSession.activeTurnId !== null &&
            stoppedSession.activeTurnId !== event.payload.turnId)
        ) {
          return;
        }

        yield* setThreadSession({
          threadId: event.payload.threadId,
          session: {
            ...stoppedSession,
            status: "stopped",
            activeTurnId: null,
            lastError: detail,
            updatedAt: event.payload.createdAt,
          },
          createdAt: event.payload.createdAt,
        });
        yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.turn.interrupt.failed",
          summary: "Provider turn interrupt failed",
          detail,
          turnId: event.payload.turnId ?? null,
          createdAt: event.payload.createdAt,
        });
      });
    };

    // Orchestration turn ids are not provider turn ids, so interrupt by session.
    yield* providerService
      .interruptTurn(
        { threadId: event.payload.threadId },
        { olderTurn: event.payload.turnId !== undefined || isNamedStop(event) },
      )
      .pipe(Effect.catchCause(recoverInterruptFailure));
  });

  const processApprovalResponseRequested = Effect.fn("processApprovalResponseRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.approval-response-requested" }>,
  ) {
    const thread = yield* resolveThreadShell(event.payload.threadId);
    if (!thread) {
      return;
    }
    const hasSession = thread.session && thread.session.status !== "stopped";
    if (!hasSession) {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.approval.respond.failed",
        summary: "Provider approval response failed",
        detail: "No active provider session is bound to this thread.",
        turnId: null,
        createdAt: event.payload.createdAt,
        requestId: event.payload.requestId,
      });
    }

    yield* providerService
      .respondToRequest({
        threadId: event.payload.threadId,
        requestId: event.payload.requestId,
        decision: event.payload.decision,
      })
      .pipe(
        Effect.catchCause((cause) =>
          appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.approval.respond.failed",
            summary: "Provider approval response failed",
            detail: isUnknownPendingApprovalRequestError(cause)
              ? stalePendingRequestDetail("approval", event.payload.requestId)
              : Cause.pretty(cause),
            turnId: null,
            createdAt: event.payload.createdAt,
            requestId: event.payload.requestId,
          }),
        ),
      );
  });

  const processUserInputResponseRequested = Effect.fn("processUserInputResponseRequested")(
    function* (
      event: Extract<ProviderIntentEvent, { type: "thread.user-input-response-requested" }>,
    ) {
      const thread = yield* resolveThreadShell(event.payload.threadId);
      if (!thread) {
        return;
      }
      const hasSession = thread.session && thread.session.status !== "stopped";
      if (!hasSession) {
        return yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.user-input.respond.failed",
          summary: "Provider user input response failed",
          detail: "No active provider session is bound to this thread.",
          turnId: null,
          createdAt: event.payload.createdAt,
          requestId: event.payload.requestId,
        });
      }

      yield* providerService
        .respondToUserInput({
          threadId: event.payload.threadId,
          requestId: event.payload.requestId,
          answers: event.payload.answers,
          ...(event.payload.attachmentsByQuestionId
            ? { attachmentsByQuestionId: event.payload.attachmentsByQuestionId }
            : {}),
        })
        .pipe(
          Effect.catchCause((cause) =>
            appendProviderFailureActivity({
              threadId: event.payload.threadId,
              kind: "provider.user-input.respond.failed",
              summary: "Provider user input response failed",
              detail: isUnknownPendingUserInputRequestError(cause)
                ? stalePendingRequestDetail("user-input", event.payload.requestId)
                : Cause.pretty(cause),
              turnId: null,
              createdAt: event.payload.createdAt,
              requestId: event.payload.requestId,
            }),
          ),
        );
    },
  );

  const processDomainEvent = Effect.fn("processDomainEvent")(function* (
    event: ProviderIntentEvent,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration.event_type": event.type,
      "orchestration.thread_id": event.payload.threadId,
      ...(event.commandId ? { "orchestration.command_id": event.commandId } : {}),
    });
    yield* increment(orchestrationEventsProcessedTotal, {
      eventType: event.type,
    });
    switch (event.type) {
      case "thread.meta-updated":
        if (event.payload.regenerateTitle) yield* threadTitleRegenerationWorker.enqueue(event);
        else if (event.payload.titleState?.needsRefinement)
          yield* maybeRefineThreadTitle(event.payload.threadId);
        return;
      case "thread.session-set":
        if (event.payload.session.status === "ready")
          yield* maybeRefineThreadTitle(event.payload.threadId);
        return;
      case "thread.runtime-mode-set": {
        const thread = yield* resolveThreadShell(event.payload.threadId);
        if (!thread?.session || thread.session.status === "stopped") {
          return;
        }
        const cachedModelSelection = threadModelSelections.get(event.payload.threadId);
        const resume = ensureSessionForThread(event.payload.threadId, event.occurredAt, {
          request: { sequence: event.sequence },
          ...(cachedModelSelection !== undefined ? { modelSelection: cachedModelSelection } : {}),
        });
        yield* thread.worktreePath
          ? withWorkspaceLease(path.resolve(thread.worktreePath), resume)
          : resume;
        return;
      }
      case "thread.turn-start-requested": {
        const thread = yield* resolveThreadShell(event.payload.threadId);
        const process = processTurnStartRequested(event);
        const start =
          thread?.session?.status === "starting"
            ? process.pipe(
                Effect.onExit((exit) =>
                  Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
                    ? Effect.void
                    : settleRefusedStart(event),
                ),
              )
            : process;
        yield* thread?.worktreePath
          ? withWorkspaceLease(path.resolve(thread.worktreePath), start)
          : start;
        return;
      }
      case "thread.turn-interrupt-requested":
        yield* processTurnInterruptRequested(event).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (event.commandId !== null)
                stopRequests.get(event.payload.threadId)?.named.delete(event.commandId);
            }),
          ),
        );
        return;
      case "thread.approval-response-requested":
        yield* processApprovalResponseRequested(event);
        return;
      case "thread.user-input-response-requested":
        yield* processUserInputResponseRequested(event);
        return;
      case "thread.session-stop-requested":
        yield* processSessionStopRequested(event);
        return;
      case "thread.settled": {
        const thread = yield* projectionSnapshotQuery.getThreadShellById(event.payload.threadId);
        if (
          Option.isNone(thread) ||
          thread.value.session == null ||
          thread.value.session.status === "stopped"
        ) {
          return;
        }
        yield* orchestrationEngine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make(`session-stop-for-settle:${event.commandId ?? event.eventId}`),
          threadId: event.payload.threadId,
          createdAt: event.occurredAt,
          onlyIfSettled: true,
        });
        return;
      }
    }
  });

  const processDomainEventSafely = (event: ProviderIntentEvent) =>
    Effect.gen(function* () {
      if (event.type === "thread.meta-updated" || event.type === "thread.session-set") {
        return yield* processDomainEvent(event);
      }
      // An intent may already be in the reactor queue when a move fences the
      // Project. Recheck at the provider side effect as well as at event commit.
      const [thread] = yield* sql<{ project_id: string }>`
        SELECT project_id FROM projection_threads WHERE thread_id = ${event.payload.threadId}
      `;
      if (thread)
        yield* withProjectWriter(sql, thread.project_id, processDomainEvent(event), "provider");
    }).pipe(
      // A replay that returned before forking its send still holds its entry; settle it so
      // the compaction queue moves on. Forked sends drop the entry first and settle it themselves.
      Effect.ensuring(
        Effect.suspend(() => {
          const resumed = event.commandId !== null && resumedTurnStarts.get(event.commandId);
          return resumed ? Deferred.succeed(resumed.sent, undefined) : Effect.void;
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logWarning("provider command reactor failed to process event", {
          eventType: event.type,
          cause: Cause.pretty(cause),
        });
      }),
    );

  // A provider start or Stop can hang, so one thread must never hold up another.
  const worker = yield* makeKeyedDrainableWorker({
    key: (event: ProviderIntentEvent) => event.payload.threadId,
    process: processDomainEventSafely,
  });

  // Only fresh, committed questions enter this path. Claim before calling
  // the isolated generator, never retry an uncertain generation on replay.
  const clarify = Effect.fn("clarify")(function* (
    event: Extract<OrchestrationEvent, { type: "thread.message-sent" }>,
  ) {
    const { threadId, messageId, text } = event.payload;
    const reply = parseQuoteReply(text);
    const thread = yield* resolveThreadShell(threadId);
    if (
      !reply ||
      !thread?.quietThread ||
      thread.archivedAt ||
      !clarificationDestinationMatches(text, threadId, thread.quietThread)
    )
      return;
    const project = yield* resolveProject(thread.projectId);
    const owner = project?.assistant;
    if (
      !owner ||
      owner.scope ||
      owner.archivedAt ||
      owner.retiredAt ||
      owner.coordinatorThreadId !== threadId
    )
      return;
    const facts = publishedAnswer(thread.quietThread, text, threadId);
    if (!facts) return;
    const [claim] = yield* sql`INSERT INTO orchestration_command_receipts
      (command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status)
      SELECT ${"clarification-claim:" + messageId},'thread',${threadId},${event.occurredAt},${event.sequence},'accepted'
      FROM orchestration_command_receipts WHERE command_id=${event.commandId}
        AND aggregate_id=${threadId} AND result_sequence=${event.sequence} AND status='accepted'
      ON CONFLICT(command_id) DO NOTHING RETURNING command_id`;
    if (!claim) return;
    const prior = yield* sql<{ question: string; answer: string }>`
      SELECT q.text AS question,a.text AS answer FROM projection_thread_messages q
      JOIN projection_thread_messages a ON a.thread_id=q.thread_id
        AND a.message_id='clarification:' || q.message_id AND a.role='assistant'
      WHERE q.thread_id=${threadId} AND q.role='user' AND q.source_json IS NULL
        AND a.rowid < (SELECT rowid FROM projection_thread_messages WHERE message_id=${messageId})
      ORDER BY a.rowid DESC LIMIT 4`;
    const recentDiscussion = prior.toReversed().flatMap((row) => {
      const previous = parseQuoteReply(row.question);
      return previous?.messageId === reply.messageId && previous.text === reply.text
        ? [
            { role: "user" as const, text: previous.body },
            { role: "assistant" as const, text: row.answer },
          ]
        : [];
    });
    const answer = yield* generateCoordinatorAnswer({
      modelSelection: thread.modelSelection,
      frozenPublication: reply.text,
      verifiedContext: facts,
      recentDiscussion,
      question: reply.body,
    }).pipe(
      Effect.provideService(TextGeneration, textGeneration),
      Effect.timeout("45 seconds"),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.succeed(
              "An isolated answer is unavailable for this model or configuration. No action was taken.\n\nSelected update\n" +
                reply.text +
                "\n\n" +
                facts,
            ),
      ),
    );
    yield* orchestrationEngine.dispatch(
      {
        type: "thread.message.assistant.complete",
        threadId,
        commandId: CommandId.make("clarification-answer:" + messageId),
        messageId: MessageId.make("clarification:" + messageId),
        createdAt: DateTime.formatIso(yield* DateTime.now),
      },
      { clarificationText: answer },
    );
  });

  const start: ProviderCommandReactorShape["start"] = Effect.fn("start")(function* () {
    const pendingTitles = yield* findPendingThreadTitles().pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logWarning("provider command reactor failed to find pending thread titles", {
          failureKind: Cause.hasDies(cause) ? "defect" : "failure",
          reasonCount: cause.reasons.length,
        }).pipe(Effect.as({ interruptedRegenerations: [], refinementThreadIds: [] }));
      }),
    );
    const processEvent = Effect.fn("processEvent")(function* (event: OrchestrationEvent) {
      if (
        event.type === "thread.message-sent" &&
        event.payload.role === "user" &&
        !event.metadata?.historyImport &&
        isProgressQuestion(event.payload.text)
      ) {
        yield* clarify(event).pipe(
          Effect.catchCause(() => Effect.logWarning("Isolated clarification unavailable")),
          forkTracked,
        );
        return;
      }
      if (
        (event.type === "thread.meta-updated" &&
          (event.payload.regenerateTitle === true ||
            event.payload.titleState?.needsRefinement === true)) ||
        (event.type === "thread.session-set" && event.payload.session.status === "ready") ||
        event.type === "thread.runtime-mode-set" ||
        event.type === "thread.turn-start-requested" ||
        event.type === "thread.turn-interrupt-requested" ||
        event.type === "thread.approval-response-requested" ||
        event.type === "thread.user-input-response-requested" ||
        event.type === "thread.session-stop-requested" ||
        event.type === "thread.settled"
      ) {
        yield* receiveStop(event);
        yield* worker.enqueue(event);
        commands.received(event);
      }
    });

    // Subscribe before returning, even while event handling waits for server activation.
    const domainEvents = yield* orchestrationEngine.subscribeDomainEvents;
    yield* forkParked(Stream.runForEach(domainEvents, processEvent));

    // Earlier events do not replay. Clear interrupted requests by their captured
    // IDs, then schedule persisted refinements after subscribing to their events.
    const recoverTitles = clearInterruptedThreadTitleRegenerations(
      pendingTitles.interruptedRegenerations,
    ).pipe(
      Effect.andThen(
        Effect.forEach(pendingTitles.refinementThreadIds, maybeRefineThreadTitle, {
          discard: true,
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logWarning(
          "provider command reactor failed to recover pending thread titles",
          {
            failureKind: Cause.hasDies(cause) ? "defect" : "failure",
            reasonCount: cause.reasons.length,
          },
        );
      }),
    );
    const activation = yield* ServerActivation;
    if (activation === undefined) {
      yield* recoverTitles;
    } else {
      yield* forkParked(recoverTitles);
    }
  });

  return {
    start,
    drain: Effect.gen(function* () {
      yield* worker.drain;
      yield* threadTitleRegenerationWorker.drain;
    }),
  } satisfies ProviderCommandReactorShape;
});

export const ProviderCommandReactorLive = Layer.effect(ProviderCommandReactor, make);
