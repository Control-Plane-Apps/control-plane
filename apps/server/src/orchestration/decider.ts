import { isProgressQuestion } from "./progressClarification.ts";
import { clarificationDestinationMatches, quietRetryCommand } from "@cp/contracts";
import { matchesAnswerVersion, numberedChoices } from "./quietStatus.ts";
import * as NodeCrypto from "node:crypto";
import {
  EventId,
  HistoricalOrchestrationEvent,
  ProjectMetaUpdatedPayload,
  MAX_SCRIPT_ID_LENGTH,
  SCRIPT_RUN_COMMAND_PATTERN,
  MessageId,
  ThreadLinkedPullRequest,
  UserInputRequestedPayload,
  isAgentPushMessageId,
  isImportedAgentSessionMessageId,
  isScheduleMessageId,
  isStatusAnswerMessageId,
  isStatusMessageId,
  type OrchestrationCommand,
  type RemoteManagerIdentity,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type OrchestrationThread,
  type ThreadPullRequestKey,
  type ThreadPullRequestLink,
  type OrchestrationThreadActivity,
} from "@cp/contracts";
import {
  legacyLinkedPullRequestOf,
  legacyThreadPullRequestKey,
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
} from "@cp/shared/threadPullRequests";
import { compareDateTimeStrings } from "@cp/shared/dateTime";
import * as DateTime from "effect/DateTime";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as PlatformError from "effect/PlatformError";
import { pinOrderKeyBetween } from "@cp/shared/pinOrderKey";

import {
  OrchestrationCommandInvariantError,
  OrchestrationThreadSettleBlockedError,
  type OrchestrationCommandRejection,
} from "./Errors.ts";
import {
  listThreadsByProjectId,
  requireActiveProjectWorkspaceRootAbsent,
  requireProject,
  requireProjectAbsent,
  requireThread,
  requireThreadArchived,
  requireThreadAbsent,
  requireThreadNotArchived,
} from "./commandInvariants.ts";
import {
  type VerifiedManager,
  decideAssistantMetaUpdate,
  requireAgentCreator,
  requireNotCoordinator,
  requireReplyTo,
  resolveSettlementPinPolicy,
  resolveCoordinatorMetaUpdate,
} from "./assistantDecider.ts";
import { agentDeliveryStartId } from "./agentProtocol.ts";
import { decidePeerBudget, isPeerDelivery, peerWindow } from "./agentPeers.ts";
import { withEventBase, type PlannedOrchestrationEvent } from "./eventBase.ts";
import { projectEvent } from "./projector.ts";
import { decideAgentScheduleChange, decideScheduleRecord } from "./scheduleDecider.ts";
import {
  decideStatusAutomate,
  decideStatusDismiss,
  decideStatusAction,
  decideStatusDeadline,
  decideStatusSet,
  type StatusPlacement,
  statusReplyEvents,
  requireOpenStatusQuestion,
} from "./statusDecider.ts";
import {
  decideTaskCreate,
  decideTaskDelete,
  decideTaskHandoff,
  decideTaskIntentSet,
  decideTaskAgentCreate,
  decideTaskAgentUpdate,
  decideTaskAgentDelete,
  decideTaskAgentRestore,
  decideTaskAgentRespond,
  decideTaskAgentHandoff,
  handoffDeliveryCommand,
  decideTaskPropose,
  decideTaskSyncApply,
  decideTaskProposalRespond,
  decideTaskUndoTurn,
  decideTaskUpdate,
  withAssistantTaskLog,
} from "./taskDecider.ts";
import { threadHasQueuedTurnStart } from "./ThreadSettlementPolicy.ts";

function rejectUnavailablePeerDelivery(
  readModel: OrchestrationReadModel,
  command: Extract<
    OrchestrationCommand,
    { type: "thread.turn.start" | "thread.message.user.append" }
  >,
  thread: OrchestrationThread,
  resendsWaitingStart = false,
) {
  if (!isPeerDelivery(command.message.messageId)) return Effect.void;
  const source = command.message.source;
  const senderThreadId = source?.kind === "agent" ? source.threadId : undefined;
  // The reactor starts an already admitted queue item using its stable command receipt.
  // Its append consumed the budget. The later start must still require an active recipient.
  if (
    command.type === "thread.turn.start" &&
    thread.settledAt === null &&
    thread.archivedAt === null &&
    senderThreadId &&
    // A resend was admitted too, so it must not count as a duplicate of itself.
    (resendsWaitingStart ||
      command.commandId === agentDeliveryStartId(command.message.messageId)) &&
    thread.messages.some(
      (row) =>
        row.id === command.message.messageId &&
        row.role === "user" &&
        row.turnId === null &&
        row.text === command.message.text &&
        row.source?.kind === "agent" &&
        row.source.threadId === senderThreadId,
    )
  )
    return Effect.void;
  const available =
    senderThreadId &&
    thread.settledAt === null &&
    thread.archivedAt === null &&
    decidePeerBudget({
      limits:
        command.type === "thread.turn.start" &&
        command.message.messageId.startsWith(`cp-remote-send:${thread.id}:peer:`)
          ? command.remotePeerLimits
          : readModel.projects.find((p) => p.id === thread.projectId)?.assistant?.peerMessageLimits,
      senderThreadId,
      text: command.message.text,
      // Identity, not wording: an exact replay returned above, and a new
      // delivery repeating an earlier handoff's text is a new message.
      messageId: command.message.messageId,
      window: peerWindow(
        thread.messages.map((message) => ({
          messageId: message.id,
          role: message.role,
          text: message.text,
          senderThreadId:
            message.source?.kind === "agent" ? (message.source.threadId ?? null) : null,
        })),
      ),
    }).kind === "send";
  return available
    ? Effect.void
    : Effect.fail(
        new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail:
            "Peer delivery requires an active recipient and an available peer message budget.",
        }),
      );
}

const monogramSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const decodeProjectMeta = Schema.decodeUnknownEffect(ProjectMetaUpdatedPayload);
const decodeHistoryEvent = Schema.decodeUnknownEffect(HistoricalOrchestrationEvent);
const isScriptRunCommand = Schema.is(SCRIPT_RUN_COMMAND_PATTERN);

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const decodeUserInputRequestedPayload = Schema.decodeUnknownOption(UserInputRequestedPayload);
const threadPullRequestLinksEqual = Schema.toEquivalence(Schema.NullOr(ThreadLinkedPullRequest));

/**
 * Blocked-on-you work derived from the thread's retained activities: an
 * approval or user-input request with no later resolution for the same
 * requestId. The server-side twin of the shell's hasPendingApprovals /
 * hasPendingUserInput flags, which the decider read model does not carry.
 * The clearing rules MUST match ProjectionPipeline's pending accounting —
 * resolved activities always clear, respond.failed clears only when the
 * failure detail marks the request stale/unknown — or settle would be
 * rejected on threads whose shell flags read as clear.
 */
function isStaleRequestFailureDetail(payload: Record<string, unknown> | null): boolean {
  const detail = typeof payload?.detail === "string" ? payload.detail.toLowerCase() : null;
  if (detail === null) return false;
  return (
    detail.includes("stale pending approval request") ||
    detail.includes("unknown pending approval request") ||
    detail.includes("unknown pending permission request") ||
    detail.includes("stale pending user-input request") ||
    detail.includes("unknown pending user-input request") ||
    detail.includes("unknown pending user input request") ||
    detail.includes("unknown pending codex user input request")
  );
}

// Scans the read model's activities, which the projector caps at the most
// recent 500 plus pending async questions. Async questions remain actionable
// while the agent works, so they must not expire with the activity window.
function openRequests(thread: Pick<OrchestrationThread, "activities">) {
  const requests = new Map<string, OrchestrationThreadActivity>();
  for (const activity of thread.activities) {
    const payload =
      typeof activity.payload === "object" && activity.payload !== null
        ? (activity.payload as Record<string, unknown>)
        : null;
    const requestId = typeof payload?.requestId === "string" ? payload.requestId : null;
    if (requestId === null) continue;
    if (activity.kind === "approval.requested" || activity.kind === "user-input.requested") {
      requests.set(requestId, activity);
    } else if (activity.kind === "approval.resolved" || activity.kind === "user-input.resolved") {
      requests.delete(requestId);
    } else if (
      (activity.kind === "provider.approval.respond.failed" ||
        activity.kind === "provider.user-input.respond.failed") &&
      isStaleRequestFailureDetail(payload)
    ) {
      requests.delete(requestId);
    }
  }
  return requests;
}

/** Apply the shared shell-level rule to the detailed command read model. */
function hasQueuedTurnStartForThread(
  thread: Pick<OrchestrationThread, "messages" | "latestTurn" | "session">,
  now: string,
): boolean {
  let latestUserMessageAt: string | null = null;
  let latestUserMessageAtMs = Number.NEGATIVE_INFINITY;
  for (const message of thread.messages) {
    if (
      message.role !== "user" ||
      isImportedAgentSessionMessageId(message.id) ||
      isProgressQuestion(message.text)
    )
      continue;
    const messageAtMs = Date.parse(message.createdAt);
    latestUserMessageAtMs = Math.max(latestUserMessageAtMs, messageAtMs);
    if (messageAtMs === latestUserMessageAtMs) {
      latestUserMessageAt = message.createdAt;
    }
  }
  return threadHasQueuedTurnStart(
    {
      latestUserMessageAt: Number.isFinite(latestUserMessageAtMs) ? latestUserMessageAt : null,
      latestTurn: thread.latestTurn,
      session: thread.session,
    },
    now,
  );
}

function findPullRequestLink(
  thread: Pick<OrchestrationThread, "pullRequests">,
  key: ThreadPullRequestKey,
): ThreadPullRequestLink | undefined {
  return thread.pullRequests.find((link) => threadPullRequestKeysEqual(link, key));
}

/**
 * The pull request sweep works from a list of threads it read earlier. A thread archived
 * or deleted since then keeps the pull request state it had.
 */
const requireLiveForPullRequestSync = (
  command: OrchestrationCommand,
  thread: Pick<OrchestrationThread, "id" | "archivedAt" | "deletedAt">,
) =>
  thread.archivedAt === null && thread.deletedAt === null
    ? Effect.void
    : Effect.fail(
        new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `thread ${thread.id} was archived or deleted before pull request sync`,
        }),
      );

type DecideOrchestrationCommandResult =
  | PlannedOrchestrationEvent
  | ReadonlyArray<PlannedOrchestrationEvent>;

const decideCommandSequence = Effect.fn("decideCommandSequence")(function* ({
  commands,
  readModel,
}: {
  readonly commands: ReadonlyArray<OrchestrationCommand>;
  readonly readModel: OrchestrationReadModel;
}): Effect.fn.Return<
  ReadonlyArray<PlannedOrchestrationEvent>,
  OrchestrationCommandRejection | PlatformError.PlatformError,
  Crypto.Crypto
> {
  let nextReadModel = readModel;
  let nextSequence = readModel.snapshotSequence;
  const plannedEvents: PlannedOrchestrationEvent[] = [];

  for (const nextCommand of commands) {
    const decided = yield* decideOrchestrationCommand({
      command: nextCommand,
      readModel: nextReadModel,
    });
    const nextEvents = Array.isArray(decided) ? decided : [decided];
    for (const nextEvent of nextEvents) {
      plannedEvents.push(nextEvent);
      nextSequence += 1;
      nextReadModel = yield* projectEvent(nextReadModel, {
        ...nextEvent,
        sequence: nextSequence,
      }).pipe(Effect.orDie);
    }
  }

  return plannedEvents;
});

/** Slot for a fresh pin: the caller's key, else one above every pinned thread. */
function freshPinOrderKey(
  readModel: OrchestrationReadModel,
  requested: string | undefined,
): { readonly pinOrderKey?: string } {
  if (requested !== undefined) return { pinOrderKey: requested };
  let topKey: string | null = null;
  for (const thread of readModel.threads) {
    const key = thread.pinOrderKey;
    if (thread.pinnedAt == null || thread.deletedAt !== null || key == null) continue;
    if (topKey === null || key < topKey) topKey = key;
  }
  const pinOrderKey = pinOrderKeyBetween(null, topKey);
  return pinOrderKey === null ? {} : { pinOrderKey };
}

export const decideOrchestrationCommand = Effect.fn("decideOrchestrationCommand")(function* ({
  command,
  readModel,
  userInputActivity,
  handoffActivities,
  heldAnswers,
  remoteManager,
  managerSettlement,
  placements,
  verifiedManager,
  resendsWaitingStart = false,
}: {
  /** Server-only. See the dispatch option of the same name. */
  readonly resendsWaitingStart?: boolean;
  readonly verifiedManager?: VerifiedManager | undefined;
  readonly command: OrchestrationCommand;
  readonly readModel: OrchestrationReadModel;
  readonly remoteManager?: RemoteManagerIdentity;
  readonly managerSettlement?: boolean;
  readonly placements?: readonly StatusPlacement[];
  readonly heldAnswers?: readonly string[];
  readonly handoffActivities?: ReadonlyArray<OrchestrationThreadActivity>;
  readonly userInputActivity?: OrchestrationThreadActivity;
}): Effect.fn.Return<
  DecideOrchestrationCommandResult,
  OrchestrationCommandRejection | PlatformError.PlatformError,
  Crypto.Crypto
> {
  if (remoteManager && command.type !== "thread.create")
    return yield* new OrchestrationCommandInvariantError({
      commandType: command.type,
      detail: "Manager placement requires a new thread.",
    });
  let replacesHeldDestination = false;
  if ("threadId" in command) {
    const thread = readModel.threads.find((entry) => entry.id === command.threadId);
    const markers = handoffActivities ?? thread?.activities ?? [];
    const release = command.type === "thread.unarchive" ? command.handoffRelease : undefined;
    const released = (waitId: string) =>
      markers.some(
        (m) => m.kind === "agent.handoff.released" && m.id === `cp-handoff-release:${waitId}`,
      );
    const fence = markers.find((m) => {
      if (m.kind !== "agent.handoff.fenced" && m.kind !== "agent.handoff.held") return false;
      return !released((m.payload as { waitId: string }).waitId);
    });
    const pendingFence =
      command.type === "thread.archive"
        ? command.handoff?.waitId
        : command.type === "thread.session.stop"
          ? command.handoffWaitId
          : undefined;
    if (pendingFence && released(pendingFence))
      return yield* new OrchestrationCommandInvariantError({
        commandType: command.type,
        detail: "This handoff was cancelled.",
      });
    if ((thread?.archivedAt && fence) || release) {
      const payload = fence?.payload as { releaseHash?: string; waitId: string } | undefined;
      if (
        command.type === "thread.create" &&
        command.handoffHold &&
        thread?.archivedAt &&
        thread.projectId === command.projectId &&
        fence?.kind === "agent.handoff.held"
      ) {
        const old = fence.payload as {
          waitId: string;
          replacementHash?: string;
          machineId: string;
          projectId: string;
        };
        const next = command.handoffHold;
        replacesHeldDestination =
          next.waitId !== old.waitId &&
          old.machineId === next.machineId &&
          old.projectId === next.projectId &&
          !!command.replaceHolds?.some(
            (proof) =>
              proof.waitId === old.waitId &&
              old.replacementHash ===
                NodeCrypto.createHash("sha256").update(proof.key).digest("hex"),
          );
      }
      const allowed =
        release &&
        (fence
          ? payload?.waitId === release.waitId &&
            payload.releaseHash ===
              NodeCrypto.createHash("sha256").update(release.key).digest("hex") &&
            fence.kind ===
              (release.role === "source" ? "agent.handoff.fenced" : "agent.handoff.held")
          : release.role === "source" && !!thread && thread.archivedAt === null);
      if (!allowed && !replacesHeldDestination)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This agent was moved to another machine. Its original thread is read-only.",
        });
    }
  }
  switch (command.type) {
    case "project.create": {
      yield* requireProjectAbsent({
        readModel,
        command,
        projectId: command.projectId,
      });
      yield* requireActiveProjectWorkspaceRootAbsent({
        readModel,
        command,
        workspaceRoot: command.workspaceRoot,
        exceptProjectId: command.projectId,
      });

      return {
        ...(yield* withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "project.created",
        payload: {
          projectId: command.projectId,
          title: command.title,
          workspaceRoot: command.workspaceRoot,
          // Project creation has no user model choice. Older clients sent an
          // automatic seed here, but only a metadata update records an
          // explicit project default.
          defaultModelSelection: null,
          faviconPath: null,
          projectIcon: null,
          ...(command.mark !== undefined ? { mark: command.mark } : {}),
          scripts: [],
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "project.coordinator.restore": {
      yield* requireProject({ readModel, command, projectId: command.projectId });
      const invalid = () =>
        new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Invalid Project recovery snapshot.",
        });
      const meta = yield* decodeProjectMeta(command.meta).pipe(Effect.mapError(invalid));
      if (
        meta.projectId !== command.projectId ||
        meta.workspaceRoot !== undefined ||
        meta.assistant?.scope === "global"
      )
        return yield* invalid();
      const events: PlannedOrchestrationEvent[] = [];
      for (const threadId of command.removeThreads) {
        const thread = yield* requireThread({ readModel, command, threadId });
        if (thread.projectId !== command.projectId || meta.assistant != null)
          return yield* invalid();
        events.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: meta.updatedAt,
            commandId: command.commandId,
            metadata: { historyImport: true },
          })),
          type: "thread.deleted",
          payload: { threadId, deletedAt: meta.updatedAt },
        });
      }
      for (const encoded of command.events) {
        const event = yield* decodeHistoryEvent(encoded).pipe(Effect.mapError(invalid));
        if (
          event.aggregateKind !== "thread" ||
          !("threadId" in event.payload) ||
          event.payload.threadId !== event.aggregateId ||
          ("projectId" in event.payload && event.payload.projectId !== command.projectId)
        )
          return yield* invalid();
        events.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: event.aggregateId,
            occurredAt: event.occurredAt,
            commandId: command.commandId,
            metadata: { historyImport: true },
          })),
          type: "thread.history-restored",
          payload: { threadId: event.payload.threadId, event },
        });
      }
      events.push({
        ...(yield* withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt: meta.updatedAt,
          commandId: command.commandId,
          metadata: { historyImport: true },
        })),
        type: "project.meta-updated",
        payload: meta,
      });
      return events;
    }

    case "project.meta.update": {
      const project = yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (
        command.projectIcon?.kind === "monogram" &&
        Array.from(monogramSegmenter.segment(command.projectIcon.text)).length > 2
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Project monograms must contain at most two characters.",
        });
      }
      if (command.scripts !== undefined) {
        // Persisted IDs predate shortcut validation. Let users edit or remove them
        // without allowing another invalid ID to enter the project.
        const existingIds = new Set(project.scripts.map((script) => script.id));
        for (const script of command.scripts) {
          if (!existingIds.has(script.id) && !isScriptRunCommand(`script.${script.id}.run`)) {
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: `Script ID '${script.id}' must be 1-${MAX_SCRIPT_ID_LENGTH} lowercase letters, digits or hyphens, starting with a letter or digit.`,
            });
          }
        }
      }
      if (command.workspaceRoot !== undefined) {
        yield* requireActiveProjectWorkspaceRootAbsent({
          readModel,
          command,
          workspaceRoot: command.workspaceRoot,
          exceptProjectId: command.projectId,
        });
      }
      const occurredAt = yield* nowIso;
      const { assistant, companions } = yield* decideAssistantMetaUpdate({
        readModel,
        project,
        command,
        occurredAt,
        hasQueuedTurnStart: hasQueuedTurnStartForThread,
      });
      const metaUpdatedEvent = {
        ...(yield* withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "project.meta-updated" as const,
        payload: {
          projectId: command.projectId,
          ...(command.title !== undefined ? { title: command.title } : {}),
          ...(command.workspaceRoot !== undefined ? { workspaceRoot: command.workspaceRoot } : {}),
          ...(command.defaultModelSelection !== undefined
            ? { defaultModelSelection: command.defaultModelSelection }
            : {}),
          ...(command.defaultThreadEnvMode !== undefined
            ? { defaultThreadEnvMode: command.defaultThreadEnvMode }
            : {}),
          ...(command.autoPull !== undefined ? { autoPull: command.autoPull } : {}),
          ...(command.faviconPath !== undefined ? { faviconPath: command.faviconPath } : {}),
          ...(command.mark !== undefined ? { mark: command.mark } : {}),
          ...(command.projectIcon !== undefined ? { projectIcon: command.projectIcon } : {}),
          ...(command.scripts !== undefined ? { scripts: command.scripts } : {}),
          ...(assistant !== undefined ? { assistant } : {}),
          // Projects and Tasks folders are separate lists, so a key from one would drop the
          // project at an arbitrary place in the other.
          ...(assistant !== undefined && (assistant === null) !== (project.assistant == null)
            ? { orderKey: null }
            : {}),
          updatedAt: occurredAt,
        },
      };
      // The project event goes last: the command receipt records the last
      // event's aggregate, and a retry must match this project command.
      return companions.length > 0 ? [...companions, metaUpdatedEvent] : metaUpdatedEvent;
    }

    case "project.reorder": {
      const project = yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (project.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Project '${command.projectId}' is deleted and cannot be reordered.`,
        });
      }
      // A seed from a client's saved local order must not overwrite an arrangement that
      // another client already published. Rejecting is the no-op: a command has to produce
      // an event, and the seeding client ignores this failure.
      if (command.ifKeyless === true && project.orderKey != null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Project '${command.projectId}' already has an order key.`,
        });
      }
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "project.meta-updated" as const,
        payload: {
          projectId: command.projectId,
          orderKey: command.orderKey,
          // Arranging the list is not project activity: keep activity sorts and the
          // duplicate-workspace winner where they were.
          updatedAt: project.updatedAt,
        },
      };
    }

    case "project.delete": {
      const project = yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      const activeThreads = listThreadsByProjectId(readModel, command.projectId).filter(
        (thread) => thread.deletedAt === null,
      );
      if (activeThreads.length > 0 && command.force !== true) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Project '${command.projectId}' is not empty and cannot be deleted without force=true.`,
        });
      }
      // A Project's marker is cleared first so the coordinator guard lets
      // the cascade delete it, atomically with the rest of the sequence.
      const clearsAssistant = command.force === true && project.assistant != null;
      if (activeThreads.length > 0 || clearsAssistant) {
        return yield* decideCommandSequence({
          readModel,
          commands: [
            ...(clearsAssistant
              ? [
                  {
                    type: "project.meta.update" as const,
                    commandId: command.commandId,
                    projectId: command.projectId,
                    assistant: null,
                  },
                ]
              : []),
            ...activeThreads.map(
              (thread): Extract<OrchestrationCommand, { type: "thread.delete" }> => ({
                type: "thread.delete",
                commandId: command.commandId,
                threadId: thread.id,
              }),
            ),
            {
              type: "project.delete",
              commandId: command.commandId,
              projectId: command.projectId,
            },
          ],
        });
      }

      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "project.deleted" as const,
        payload: {
          projectId: command.projectId,
          deletedAt: occurredAt,
        },
      };
    }

    case "project.schedule.record":
      return yield* decideScheduleRecord(readModel, command);

    case "project.schedule.agent-change":
      return yield* decideAgentScheduleChange(readModel, command);

    case "project.status.set":
      return yield* decideStatusSet(readModel, command, placements);

    case "project.status.deadline":
      return yield* decideStatusDeadline(readModel, command);

    case "project.status.automate":
      return yield* decideStatusAutomate(readModel, command);

    case "project.status.action":
      return yield* decideStatusAction(readModel, command);
    case "project.status.expire":
    case "project.status.dismiss":
      return yield* decideStatusDismiss(readModel, command);

    case "task.create":
      return yield* decideTaskCreate(readModel, command);

    case "task.update":
      return yield* decideTaskUpdate(readModel, command);

    case "task.delete":
      return yield* decideTaskDelete(readModel, command);

    case "task.proposal.respond":
      return yield* decideTaskProposalRespond(readModel, command);

    case "task.handoff":
    case "task.agent.handoff": {
      const handed =
        command.type === "task.handoff"
          ? yield* decideTaskHandoff(readModel, command)
          : yield* decideTaskAgentHandoff(readModel, command);
      // With `deliver`, the receiving thread also gets one handoff message.
      const append = handoffDeliveryCommand(readModel, command);
      if (append === null) {
        return command.type === "task.agent.handoff"
          ? yield* withAssistantTaskLog(readModel, command, handed)
          : handed;
      }
      if (typeof append === "string") {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: append,
        });
      }
      const sent = yield* decideOrchestrationCommand({ command: append, readModel });
      const all = [
        ...(Array.isArray(handed) ? handed : [handed]),
        ...(Array.isArray(sent) ? sent : [sent]),
      ];
      return command.type === "task.agent.handoff"
        ? yield* withAssistantTaskLog(readModel, command, all)
        : all;
    }

    case "task.intent.set":
      return yield* decideTaskIntentSet(readModel, command);

    case "task.undo-turn":
      return yield* decideTaskUndoTurn(readModel, command);

    case "task.propose":
      return yield* decideTaskPropose(readModel, command);

    case "task.agent.create":
      return yield* withAssistantTaskLog(
        readModel,
        command,
        yield* decideTaskAgentCreate(readModel, command),
      );

    case "task.agent.update":
      return yield* withAssistantTaskLog(
        readModel,
        command,
        yield* decideTaskAgentUpdate(readModel, command),
      );

    case "task.agent.delete":
      return yield* withAssistantTaskLog(
        readModel,
        command,
        yield* decideTaskAgentDelete(readModel, command),
      );

    case "task.agent.restore":
      return yield* withAssistantTaskLog(
        readModel,
        command,
        yield* decideTaskAgentRestore(readModel, command),
      );

    case "task.agent.respond":
      return yield* withAssistantTaskLog(
        readModel,
        command,
        yield* decideTaskAgentRespond(readModel, command),
      );

    case "task.sync.apply":
      return yield* decideTaskSyncApply(readModel, command);

    case "thread.create": {
      const destination = yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (remoteManager) {
        const prefix = `cp-agent-create:${remoteManager.creatorThreadId}:`;
        if (
          destination.assistant != null ||
          command.historyImport ||
          command.handoffHold ||
          command.replaceHolds ||
          command.createdByThreadId !== undefined ||
          !command.commandId.startsWith(prefix) ||
          command.commandId.length === prefix.length
        )
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Invalid manager placement or destination workspace.",
          });
      }
      if (!replacesHeldDestination)
        yield* requireThreadAbsent({
          readModel,
          command,
          threadId: command.threadId,
        });
      yield* requireAgentCreator(readModel, command, verifiedManager);
      const created = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          ...(command.historyImport === true ? { metadata: { historyImport: true } } : {}),
          ...(remoteManager ? { metadata: { remoteManager } } : {}),
        })),
        type: "thread.created" as const,
        payload: {
          threadId: command.threadId,
          projectId: command.projectId,
          title: command.title,
          modelSelection: command.modelSelection,
          runtimeMode: command.runtimeMode,
          interactionMode: command.interactionMode,
          branch: command.branch,
          worktreePath: command.worktreePath,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
          ...(command.createdByThreadId !== undefined
            ? { createdByThreadId: command.createdByThreadId }
            : {}),
        },
      };
      if (remoteManager) {
        const { threadId, createdAt, commandId } = command;
        return [
          created,
          {
            ...(yield* withEventBase({
              aggregateKind: "thread",
              aggregateId: threadId,
              occurredAt: createdAt,
              commandId,
            })),
            type: "thread.pinned" as const,
            payload: {
              threadId,
              pinnedAt: createdAt,
              updatedAt: createdAt,
              ...freshPinOrderKey(readModel, undefined),
            },
          },
        ];
      }
      if (!command.handoffHold) return created;
      const { threadId, commandId, createdAt: occurredAt, handoffHold } = command;
      const base = () =>
        withEventBase({ aggregateKind: "thread", aggregateId: threadId, commandId, occurredAt });
      return [
        created,
        {
          ...(yield* base()),
          type: "thread.archived" as const,
          payload: { threadId, archivedAt: occurredAt, updatedAt: occurredAt },
        },
        {
          ...(yield* base()),
          type: "thread.activity-appended" as const,
          payload: {
            threadId,
            activity: {
              id: EventId.make(`cp-handoff-hold:${handoffHold.waitId}`),
              tone: "info" as const,
              kind: "agent.handoff.held",
              summary: "Waiting for home ownership confirmation",
              turnId: null,
              createdAt: occurredAt,
              payload: handoffHold,
            },
          },
        },
      ];
    }

    case "thread.delete": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      yield* requireNotCoordinator(readModel, command.threadId, command.type);
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.deleted",
        payload: {
          threadId: command.threadId,
          deletedAt: occurredAt,
        },
      };
    }

    case "thread.archive": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      yield* requireNotCoordinator(readModel, command.threadId, command.type);
      const occurredAt = yield* nowIso;
      const archived = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.archived" as const,
        payload: {
          threadId: command.threadId,
          archivedAt: occurredAt,
          updatedAt: occurredAt,
        },
      };
      if (!command.handoff) return archived;
      if (
        thread.updatedAt !== command.handoff.expectedUpdatedAt ||
        (thread.session && thread.session.status !== "stopped") ||
        thread.latestTurn?.state === "running" ||
        openRequests(thread).size > 0 ||
        hasQueuedTurnStartForThread(thread, occurredAt)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The original agent must be stopped and idle before handoff.",
        });
      }
      return [
        archived,
        {
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: thread.id,
            occurredAt,
            commandId: command.commandId,
          })),
          type: "thread.activity-appended" as const,
          payload: {
            threadId: thread.id,
            activity: {
              id: EventId.make(`cp-handoff-fence:${command.handoff.waitId}`),
              tone: "info" as const,
              kind: "agent.handoff.fenced",
              summary: "Moved to another machine",
              turnId: null,
              payload: {
                waitId: command.handoff.waitId,
                ...(command.handoff.releaseHash
                  ? { releaseHash: command.handoff.releaseHash }
                  : {}),
              },
              createdAt: occurredAt,
            },
          },
        },
      ];
    }

    case "thread.unarchive": {
      const release = command.handoffRelease;
      const thread = yield* (release ? requireThread : requireThreadArchived)({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      const marker = release
        ? {
            ...(yield* withEventBase({
              aggregateKind: "thread",
              aggregateId: command.threadId,
              occurredAt,
              commandId: command.commandId,
            })),
            type: "thread.activity-appended" as const,
            payload: {
              threadId: command.threadId,
              activity: {
                id: EventId.make(`cp-handoff-release:${release.waitId}`),
                kind: "agent.handoff.released",
                tone: "info" as const,
                summary:
                  release.role === "source"
                    ? "Handoff cancelled on original machine"
                    : "Home confirmed ownership",
                createdAt: occurredAt,
                turnId: null,
                payload: { waitId: release.waitId },
              },
            },
          }
        : null;
      if (marker && !thread.archivedAt) return marker;
      const unarchived = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.unarchived" as const,
        payload: {
          threadId: command.threadId,
          updatedAt: occurredAt,
        },
      };
      return marker ? [unarchived, marker] : unarchived;
    }

    case "thread.quiet.retry": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      const project = readModel.projects.find((p) => p.id === thread.projectId && !p.deletedAt);
      const owner = project?.assistant;
      const message = thread.messages.findLast(
        (m) => m.role === "user" && m.source?.kind !== "agent",
      );
      const receipts = thread.quietThread?.answerReceipts?.filter(
        (r) => r.messageId === command.messageId,
      );
      // Retry only the original persisted text. Never split a mixed reply or replay
      // a superseded answer, an uncertain turn or a correction from another device.
      if (
        !project ||
        !owner ||
        owner.scope === "global" ||
        owner.archivedAt ||
        owner.retiredAt ||
        owner.coordinatorThreadId !== thread.id ||
        thread.session?.status === "running" ||
        !message ||
        message.id !== command.messageId ||
        message.turnId !== null ||
        command.commandId !==
          quietRetryCommand(thread.id, command.messageId, command.createdAt).commandId ||
        !receipts?.length ||
        !receipts.every((r) => {
          return (
            r.projectId === project.id &&
            r.coordinatorThreadId === thread.id &&
            r.stage === "failed" &&
            r.retryable &&
            owner.statuses?.some((row) => matchesAnswerVersion(row, r))
          );
        }) ||
        thread.activities.some(
          (a) =>
            [
              "status.answer-held",
              "status.answer-retried",
              "provider.user-steer.accepted",
            ].includes(a.kind) &&
            a.payload &&
            typeof a.payload === "object" &&
            "requestId" in a.payload &&
            a.payload.requestId === command.messageId,
        )
      )
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Check the latest question and delivery before retrying.",
        });
      const base = {
        aggregateKind: "thread" as const,
        aggregateId: thread.id,
        occurredAt: command.createdAt,
        commandId: command.commandId,
      };
      const marker = yield* withEventBase(base);
      return [
        {
          ...marker,
          type: "thread.activity-appended" as const,
          payload: {
            threadId: thread.id,
            activity: {
              id: marker.eventId,
              kind: "status.answer-retried",
              tone: "info" as const,
              summary: "Answer queued again",
              turnId: null,
              createdAt: command.createdAt,
              payload: { requestId: message.id },
            },
          },
        },
        {
          ...(yield* withEventBase(base)),
          type: "thread.turn-start-requested" as const,
          payload: {
            threadId: thread.id,
            messageId: message.id,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            createdAt: command.createdAt,
          },
        },
      ];
    }
    case "thread.quiet.read":
    case "thread.quiet.publish": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      const project = readModel.projects.find((entry) => entry.id === thread.projectId);
      const current = thread.quietThread;
      if (
        project?.assistant?.coordinatorThreadId !== thread.id ||
        (command.type === "thread.quiet.read" &&
          (!current || command.revision > current.revision)) ||
        (command.type === "thread.quiet.publish" &&
          current &&
          command.quietThread.revision < current.revision)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Quiet thread revision is unavailable.",
        });
      }
      const state = command.type === "thread.quiet.publish" ? command.quietThread : current!;
      const readRevision = Math.max(
        current?.readRevision ?? 0,
        command.type === "thread.quiet.read" ? command.revision : state.readRevision,
      );
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: thread.id,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.meta-updated" as const,
        payload: {
          threadId: thread.id,
          updatedAt: thread.updatedAt,
          quietThread: { ...state, readRevision },
        },
      };
    }

    case "thread.settle":
    case "thread.auto-settle": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (managerSettlement && command.type === "thread.auto-settle")
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Linked managers do not settle automatically.",
        });
      const pinPolicy = managerSettlement
        ? "preserve"
        : yield* resolveSettlementPinPolicy(readModel, thread, command.type);
      if (command.type === "thread.auto-settle" && thread.settledOverride !== null) {
        return yield* Effect.fail(
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `thread ${command.threadId} changed before automatic settlement`,
          }),
        );
      }
      // The server owns settle eligibility. A stale command must not settle
      // a thread whose session is coming alive or working.
      if (thread.session?.status === "starting" || thread.session?.status === "running") {
        return yield* new OrchestrationThreadSettleBlockedError({ threadId: command.threadId });
      }
      const pendingRequests = openRequests(thread);
      // Manual settlement dismisses async questions without answering them.
      // Native callbacks and approvals still need a response or interruption.
      if (
        Array.from(pendingRequests.values()).some(
          (activity) =>
            command.type === "thread.auto-settle" ||
            activity.kind !== "user-input.requested" ||
            !Predicate.isObject(activity.payload) ||
            activity.payload.responseMode !== "message",
        )
      ) {
        return yield* new OrchestrationThreadSettleBlockedError({ threadId: command.threadId });
      }
      const occurredAt = yield* nowIso;
      // Settling inside the adoption window would hide just-requested work.
      if (hasQueuedTurnStartForThread(thread, occurredAt)) {
        return yield* new OrchestrationThreadSettleBlockedError({ threadId: command.threadId });
      }
      // Settling an already-settled thread re-emits with the original
      // settledAt: the engine rejects zero-event commands, and bulk-settle /
      // double-click must stay silent no-ops rather than surface errors.
      const alreadySettled = thread.settledOverride === "settled" && thread.settledAt !== null;
      const settledEvent = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.settled" as const,
        payload: {
          threadId: command.threadId,
          settledAt: alreadySettled
            ? thread.settledAt
            : command.type === "thread.auto-settle"
              ? command.settledAt
              : occurredAt,
          // A re-emission is a projected no-op: keep the existing updatedAt
          // so duplicate settles neither rewind nor churn ordering. A fresh
          // settle stamps the command time.
          updatedAt: alreadySettled ? thread.updatedAt : occurredAt,
        },
      };
      // A standing agent moves to Settled with its role and pin order intact.
      const companionEvents: Array<Omit<OrchestrationEvent, "sequence">> = [];
      for (const [requestId, request] of pendingRequests) {
        companionEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt,
            commandId: command.commandId,
          })),
          type: "thread.activity-appended",
          payload: {
            threadId: command.threadId,
            activity: {
              id: EventId.make(`settle:${command.commandId}:${requestId}`),
              kind: "user-input.resolved",
              summary: "User input dismissed",
              tone: "info",
              turnId: request.turnId,
              createdAt: occurredAt,
              payload: { requestId, responseMode: "message" },
            },
          },
        });
      }
      if (thread.pinnedAt != null && pinPolicy === "clear") {
        companionEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt,
            commandId: command.commandId,
          })),
          type: "thread.unpinned" as const,
          payload: {
            threadId: command.threadId,
            updatedAt: occurredAt,
          },
        });
      }
      if (thread.snoozedUntil != null) {
        companionEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt,
            commandId: command.commandId,
          })),
          type: "thread.unsnoozed",
          payload: {
            threadId: command.threadId,
            reason: "user",
            updatedAt: occurredAt,
          },
        });
      }
      return companionEvents.length > 0 ? [settledEvent, ...companionEvents] : settledEvent;
    }

    case "thread.unsettle": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Idempotent by re-emission (see thread.settle): reducing the event a
      // second time lands on the same override state. A re-emission keeps
      // the existing updatedAt so duplicates do not churn ordering.
      const alreadyPinnedActive = thread.settledOverride === "active";
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.unsettled",
        payload: {
          threadId: command.threadId,
          reason: command.reason,
          updatedAt: alreadyPinnedActive ? thread.updatedAt : occurredAt,
        },
      };
    }

    case "thread.snooze": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      yield* requireNotCoordinator(readModel, command.threadId, command.type);
      const occurredAt = yield* nowIso;
      // A wake time in the past would create a thread that is snoozed and
      // woken at once — the row would never leave the inbox but still carry
      // snooze state. Reject instead of silently normalizing. The negated
      // comparison also catches unparseable wake times (IsoDateTime is
      // structurally just a string): NaN fails every comparison, and an
      // unparseable snoozedUntil must never persist.
      if (!(Date.parse(command.snoozedUntil) > Date.parse(occurredAt))) {
        return yield* Effect.fail(
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `thread ${command.threadId} snooze wake time ${command.snoozedUntil} is not in the future`,
          }),
        );
      }
      // Blocked-on-you work must not be snoozed away: a pending approval or
      // user-input request is the agent waiting on the user, and hiding it
      // defeats the request. (A running session IS snoozable — snooze only
      // affects visibility, never the agent.)
      if (openRequests(thread).size > 0) {
        return yield* Effect.fail(
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `thread ${command.threadId} has a pending approval or user-input request and cannot be snoozed`,
          }),
        );
      }
      // A queued turn start — a user message no turn has adopted yet — is
      // invisible pending work: no session, no pending flags. Snoozing in
      // that window would hide a just-requested turn exactly the way settle
      // would.
      if (hasQueuedTurnStartForThread(thread, occurredAt)) {
        return yield* Effect.fail(
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `thread ${command.threadId} has a queued turn start and cannot be snoozed`,
          }),
        );
      }
      // Re-snoozing an already-snoozed thread to the SAME wake time is a
      // duplicate (double-click, raced clients): re-emit with the original
      // timestamps so the projection is a no-op. A different wake time is a
      // real change and stamps fresh.
      const existingSnoozedAt =
        thread.snoozedUntil === command.snoozedUntil && thread.snoozedAt != null
          ? thread.snoozedAt
          : null;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.snoozed",
        payload: {
          threadId: command.threadId,
          snoozedUntil: command.snoozedUntil,
          snoozedAt: existingSnoozedAt ?? occurredAt,
          updatedAt: existingSnoozedAt !== null ? thread.updatedAt : occurredAt,
        },
      };
    }

    case "thread.unsnooze": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Idempotent by re-emission (see thread.settle): waking a thread that
      // is not snoozed lands on the same null state without churning
      // updatedAt.
      const alreadyAwake = thread.snoozedUntil == null;
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.unsnoozed",
        payload: {
          threadId: command.threadId,
          reason: command.reason,
          updatedAt: alreadyAwake ? thread.updatedAt : occurredAt,
        },
      };
    }

    case "thread.pin": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      yield* requireNotCoordinator(readModel, command.threadId, command.type);
      const occurredAt = yield* nowIso;
      // Re-pinning an already-pinned thread is a duplicate (double-click,
      // raced clients): re-emit with the original timestamps so the
      // projection is a no-op. Pinning has no lifecycle invariants — a pin
      // only ever promotes visibility, so it can never hide pending work.
      const existingPinnedAt = thread.pinnedAt ?? null;
      const pinnedEvent = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.pinned" as const,
        payload: {
          threadId: command.threadId,
          pinnedAt: existingPinnedAt ?? occurredAt,
          // A fresh pin takes the client's slot in the arranged order, or the
          // top of the pinned threads when the caller sent none (a standing
          // agent a coordinator creates). On a re-pin the existing key wins
          // so raced duplicates cannot move a thread the user already placed.
          ...(existingPinnedAt === null ? freshPinOrderKey(readModel, command.orderKey) : {}),
          updatedAt: existingPinnedAt !== null ? thread.updatedAt : occurredAt,
        },
      };
      // Pinning is a promotion: it clears the parked states rather than
      // silently outranking them. An explicit settle un-settles (reason
      // "user", same override the un-settle button stamps), and a snooze's
      // return ticket is spent — the thread is on top NOW, not on Tuesday.
      const promotionEvents: Array<Omit<OrchestrationEvent, "sequence">> = [];
      if (thread.settledOverride === "settled") {
        promotionEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt,
            commandId: command.commandId,
          })),
          type: "thread.unsettled",
          payload: {
            threadId: command.threadId,
            reason: "user",
            updatedAt: occurredAt,
          },
        });
      }
      if (thread.snoozedUntil != null) {
        promotionEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt,
            commandId: command.commandId,
          })),
          type: "thread.unsnoozed",
          payload: {
            threadId: command.threadId,
            reason: "user",
            updatedAt: occurredAt,
          },
        });
      }
      return promotionEvents.length > 0 ? [pinnedEvent, ...promotionEvents] : pinnedEvent;
    }

    case "thread.unpin": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Idempotent by re-emission (see thread.settle): unpinning a thread
      // that is not pinned lands on the same null state without churning
      // updatedAt.
      const alreadyUnpinned = thread.pinnedAt == null;
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.unpinned",
        payload: {
          threadId: command.threadId,
          updatedAt: alreadyUnpinned ? thread.updatedAt : occurredAt,
        },
      };
    }

    case "thread.pin.reorder": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Only pinned threads have a slot in the arranged order. Rejecting
      // (rather than silently pinning) keeps a raced reorder-after-unpin
      // from resurrecting a pin the user just cleared.
      if (thread.pinnedAt == null) {
        return yield* Effect.fail(
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `thread ${command.threadId} is not pinned and cannot be reordered`,
          }),
        );
      }
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.pin-reordered",
        payload: {
          threadId: command.threadId,
          orderKey: command.orderKey,
          // Arranging is not thread activity (see thread.active.reorder):
          // a drag must not reset the row's time or its activity sort.
          updatedAt: thread.updatedAt,
        },
      };
    }

    case "thread.active.reorder": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      // Snooze retains this slot. Changing it cannot wake the thread, and
      // accepting it handles races with snooze and retained wake timestamps.
      if (
        thread.deletedAt !== null ||
        thread.pinnedAt != null ||
        thread.settledOverride === "settled"
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `thread ${command.threadId} is not active and cannot be reordered`,
        });
      }
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.meta-updated",
        payload: {
          threadId: command.threadId,
          activeOrderKey: command.orderKey,
          // Arranging the list is not thread activity or a lifecycle transition.
          updatedAt: thread.updatedAt,
        },
      };
    }

    case "thread.meta.update": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const coordinatorCommand = yield* resolveCoordinatorMetaUpdate(readModel, command);
      if (coordinatorCommand !== command) {
        return yield* decideOrchestrationCommand({ command: coordinatorCommand, readModel });
      }
      // Old clients only see the derived single link. Unlink that request through
      // the same command path as modern clients, including stack dismissal, while
      // retaining other links they cannot see. Historical metadata events still replay unchanged.
      const legacy = legacyLinkedPullRequestOf(
        thread.pullRequests,
        thread.projectId,
        readModel.projects.find((project) => project.id === thread.projectId)?.repositoryIdentity,
      );
      const currentPullRequest =
        legacy === null
          ? null
          : (thread.pullRequests.find(
              (link) => link.url === legacy.url && link.number === legacy.number,
            ) ?? null);
      if (command.linkedPullRequest != null) {
        const { linkedPullRequest: linked, ...metadata } = command;
        const project = readModel.projects.find((project) => project.id === thread.projectId);
        let host = project?.repositoryIdentity?.canonicalKey.split("/")[0] ?? "unknown";
        try {
          host = new URL(linked.url).hostname;
        } catch {
          // Historical clients can send links without a parseable URL.
        }
        const hasMetadata = Object.entries(metadata).some(
          ([key, value]) => !["type", "commandId", "threadId"].includes(key) && value !== undefined,
        );
        return yield* decideCommandSequence({
          readModel,
          commands: [
            ...(hasMetadata ? [metadata] : []),
            ...(currentPullRequest?.source === "manual"
              ? [
                  {
                    type: "thread.pull-request.unlink" as const,
                    commandId: command.commandId,
                    threadId: command.threadId,
                    host: currentPullRequest.host,
                    repository: currentPullRequest.repository,
                    number: currentPullRequest.number,
                  },
                ]
              : []),
            {
              type: "thread.pull-request.link",
              commandId: command.commandId,
              threadId: command.threadId,
              ...legacyThreadPullRequestKey(linked, host),
              url: linked.url,
              source: "manual",
            },
          ],
        });
      }

      if (command.linkedPullRequest === null && currentPullRequest !== null) {
        const { linkedPullRequest: _linkedPullRequest, ...metadata } = command;
        const hasMetadata = Object.entries(metadata).some(
          ([key, value]) => !["type", "commandId", "threadId"].includes(key) && value !== undefined,
        );
        return yield* decideCommandSequence({
          readModel,
          commands: [
            ...(hasMetadata ? [metadata] : []),
            {
              type: "thread.pull-request.unlink",
              commandId: command.commandId,
              threadId: command.threadId,
              host: currentPullRequest.host,
              repository: currentPullRequest.repository,
              number: currentPullRequest.number,
            },
          ],
        });
      }
      const branch =
        command.branch !== undefined &&
        command.expectedBranch !== undefined &&
        thread.branch !== command.expectedBranch
          ? thread.branch
          : command.branch;
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.meta-updated",
        payload: {
          threadId: command.threadId,
          ...(command.title !== undefined
            ? {
                title: command.title,
                titleState: {
                  source: "manual" as const,
                  version: command.commandId,
                  needsRefinement: false,
                },
              }
            : {}),
          ...(command.regenerateTitle === true
            ? {
                titleState: {
                  source: "generated" as const,
                  version: command.commandId,
                  needsRefinement: false,
                },
                regenerateTitle: true as const,
                previousTitle: thread.title,
                titleRegeneration: {
                  requestId: command.commandId,
                  startedAt: occurredAt,
                },
              }
            : {}),
          ...(command.title !== undefined && thread.titleRegeneration != null
            ? { titleRegeneration: null }
            : {}),
          ...(command.modelSelection !== undefined
            ? { modelSelection: command.modelSelection }
            : {}),
          ...(branch !== undefined ? { branch } : {}),
          ...(command.worktreePath !== undefined ? { worktreePath: command.worktreePath } : {}),
          ...(command.linkedPullRequest !== undefined
            ? { linkedPullRequest: command.linkedPullRequest }
            : {}),
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.pull-request.link": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (command.source === "stack") yield* requireLiveForPullRequestSync(command, thread);
      const key = normalizeThreadPullRequestKey(command);
      const existing = findPullRequestLink(thread, key);
      // An explicit link on a dismissed stack member un-dismisses it; any
      // other duplicate is a no-op the engine would reject as zero-event.
      const undismisses =
        existing?.source === "stack-dismissed" &&
        (command.source === "manual" || command.source === "agent" || command.source === "created");
      if (existing !== undefined && !undismisses) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `pull request ${key.host}/${key.repository}#${key.number} is already linked to thread ${command.threadId}`,
        });
      }
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.pull-request-linked",
        payload: {
          threadId: command.threadId,
          link:
            existing !== undefined
              ? { ...existing, url: command.url, source: command.source }
              : {
                  ...key,
                  url: command.url,
                  source: command.source,
                  linkedAt: occurredAt,
                  snapshot: null,
                  stack: null,
                },
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.pull-request.unlink": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const key = normalizeThreadPullRequestKey(command);
      const existing = findPullRequestLink(thread, key);
      if (existing === undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `pull request ${key.host}/${key.repository}#${key.number} is not linked to thread ${command.threadId}`,
        });
      }
      const occurredAt = yield* nowIso;
      const eventBase = yield* withEventBase({
        aggregateKind: "thread",
        aggregateId: command.threadId,
        occurredAt,
        commandId: command.commandId,
      });
      // Any known native-stack member needs a tombstone, regardless of who linked it.
      // A sibling can rediscover it even before this link has its own stack snapshot.
      const belongsToStack =
        existing.source === "stack" ||
        existing.stack !== null ||
        thread.pullRequests.some(
          (link) =>
            link.host.toLowerCase() === key.host &&
            link.repository.toLowerCase() === key.repository &&
            link.stack?.layers.some((layer) => layer.number === key.number),
        );
      if (belongsToStack) {
        return {
          ...eventBase,
          type: "thread.pull-request-linked",
          payload: {
            threadId: command.threadId,
            link: { ...existing, source: "stack-dismissed" },
            updatedAt: occurredAt,
          },
        };
      }
      return {
        ...eventBase,
        type: "thread.pull-request-unlinked",
        payload: {
          threadId: command.threadId,
          ...key,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.pull-request-link.sync": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      yield* requireLiveForPullRequestSync(command, thread);
      const key = normalizeThreadPullRequestKey(command);
      if (findPullRequestLink(thread, key) === undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `pull request ${key.host}/${key.repository}#${key.number} is not linked to thread ${command.threadId}`,
        });
      }
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.pull-request-synced",
        payload: {
          threadId: command.threadId,
          ...key,
          snapshot: command.snapshot,
          stack: command.stack,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.pull-request.sync": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (thread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `thread ${command.threadId} was deleted before pull request discovery`,
        });
      }
      if (
        thread.projectId !== command.projectId ||
        thread.branch !== command.expected.branch ||
        thread.worktreePath !== command.expected.worktreePath ||
        !threadPullRequestLinksEqual(
          thread.linkedPullRequest ?? null,
          command.expected.linkedPullRequest,
        ) ||
        !threadPullRequestLinksEqual(
          thread.branchPullRequest ?? null,
          command.expected.branchPullRequest,
        )
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `thread ${command.threadId} changed before pull request discovery`,
        });
      }
      const project = yield* requireProject({ readModel, command, projectId: command.projectId });
      if (project.deletedAt !== null || project.workspaceRoot !== command.expected.workspaceRoot) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `project ${command.projectId} changed before pull request discovery`,
        });
      }
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.meta-updated",
        payload: {
          threadId: command.threadId,
          branchPullRequest: command.branchPullRequest,
          ...(command.linkedPullRequest !== undefined
            ? { linkedPullRequest: command.linkedPullRequest }
            : {}),
          updatedAt: thread.updatedAt,
        },
      };
    }

    case "thread.title.generate.complete": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const current =
        thread.deletedAt === null &&
        thread.titleState?.source !== "manual" &&
        thread.title === command.expectedTitle &&
        (thread.titleState?.version ?? null) === command.expectedVersion &&
        thread.titleRegeneration == null;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: yield* nowIso,
          commandId: command.commandId,
        })),
        type: "thread.meta-updated",
        payload: {
          threadId: command.threadId,
          ...(current
            ? {
                title: command.title,
                titleState: {
                  source: "generated" as const,
                  version: command.commandId,
                  needsRefinement: command.needsRefinement,
                },
              }
            : {}),
          updatedAt: thread.updatedAt,
        },
      };
    }

    case "thread.title.refine": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const current =
        thread.deletedAt === null &&
        thread.latestTurn?.state === "completed" &&
        thread.session?.status === "ready" &&
        thread.titleState?.source === "generated" &&
        thread.titleState.version === command.expectedVersion &&
        thread.titleState.needsRefinement &&
        thread.titleRegeneration == null;
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.meta-updated",
        payload: {
          threadId: command.threadId,
          ...(current
            ? {
                titleState: {
                  source: "generated" as const,
                  version: command.commandId,
                  needsRefinement: false,
                },
                regenerateTitle: true as const,
                previousTitle: thread.title,
                titleRegeneration: { requestId: command.commandId, startedAt: occurredAt },
              }
            : {}),
          updatedAt: thread.updatedAt,
        },
      };
    }

    case "thread.title.regeneration.complete": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const requestIsCurrent = thread.titleRegeneration?.requestId === command.requestId;
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.meta-updated",
        payload: {
          threadId: command.threadId,
          ...(requestIsCurrent && command.title !== undefined ? { title: command.title } : {}),
          ...(requestIsCurrent ? { titleRegeneration: null } : {}),
          updatedAt: requestIsCurrent ? occurredAt : thread.updatedAt,
        },
      };
    }

    case "thread.runtime-mode.set": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.runtime-mode-set",
        payload: {
          threadId: command.threadId,
          runtimeMode: command.runtimeMode,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.interaction-mode.set": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.interaction-mode-set",
        payload: {
          threadId: command.threadId,
          interactionMode: command.interactionMode,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.turn.start": {
      if (isImportedAgentSessionMessageId(command.message.messageId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Message id '${command.message.messageId}' uses the reserved imported-session namespace.`,
        });
      }
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const answerTurnId =
        command.message.source?.kind === "agent" ? command.message.source.answerTurnId : undefined;
      if (
        answerTurnId &&
        (targetThread.session?.status !== "running" ||
          targetThread.session.activeTurnId !== answerTurnId)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The worker turn changed before the clarification could be delivered.",
        });
      }
      yield* rejectUnavailablePeerDelivery(readModel, command, targetThread, resendsWaitingStart);
      const sourceProposedPlan = command.sourceProposedPlan;
      const sourceThread = sourceProposedPlan
        ? yield* requireThread({
            readModel,
            command,
            threadId: sourceProposedPlan.threadId,
          })
        : null;
      const sourcePlan =
        sourceProposedPlan && sourceThread
          ? sourceThread.proposedPlans.find((entry) => entry.id === sourceProposedPlan.planId)
          : null;
      if (sourceProposedPlan && !sourcePlan) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Proposed plan '${sourceProposedPlan.planId}' does not exist on thread '${sourceProposedPlan.threadId}'.`,
        });
      }
      if (sourceThread && sourceThread.projectId !== targetThread.projectId) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Proposed plan '${sourceProposedPlan?.planId}' belongs to thread '${sourceThread.id}' in a different project.`,
        });
      }
      // A worktree bootstrap persists the message ahead of the turn with
      // `thread.message.user.append`; the turn then only references it.
      // A resent message is in the conversation too. Sending it as new would move it
      // to the end and drop what only the server may set on its source.
      const persistedUserMessage =
        resendsWaitingStart ||
        targetThread.messages.some(
          (message) =>
            message.id === command.message.messageId &&
            message.role === "user" &&
            message.turnId === null,
        );
      yield* requireReplyTo(
        readModel,
        command.threadId,
        persistedUserMessage ? null : command.message,
        command.type,
        verifiedManager,
      );
      if (
        !clarificationDestinationMatches(
          command.message.text,
          command.threadId,
          targetThread.quietThread,
        )
      )
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail:
            "This update is no longer available here. Select the update again before replying.",
        });
      if (isProgressQuestion(command.message.text)) {
        if (
          command.bootstrap ||
          persistedUserMessage ||
          command.message.source?.kind === "agent" ||
          command.sourceProposedPlan ||
          command.message.attachments.length ||
          command.message.context
        )
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "This clarification is no longer available or has already been submitted.",
          });
        // Commit the question without requesting a provider turn or steer.
        return {
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          })),
          type: "thread.message-sent",
          payload: {
            threadId: command.threadId,
            messageId: command.message.messageId,
            role: "user",
            text: command.message.text,
            turnId: null,
            streaming: false,
            createdAt: command.createdAt,
            updatedAt: command.createdAt,
          },
        };
      }
      const numbered =
        !persistedUserMessage &&
        command.message.source === undefined &&
        command.quietRevision !== undefined
          ? numberedChoices(
              command.message.text,
              command.quietRevision,
              targetThread.quietThread,
              readModel.projects.find(
                (p) => p.assistant?.coordinatorThreadId === targetThread.id && !p.deletedAt,
              ),
            )
          : undefined;
      if (numbered && "error" in numbered)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: numbered.error ?? "Review the current decision list.",
        });
      const userMessageEvent: Omit<OrchestrationEvent, "sequence"> | null = persistedUserMessage
        ? null
        : {
            ...(yield* withEventBase({
              aggregateKind: "thread",
              aggregateId: command.threadId,
              occurredAt: command.createdAt,
              commandId: command.commandId,
            })),
            type: "thread.message-sent",
            payload: {
              threadId: command.threadId,
              messageId: command.message.messageId,
              role: "user",
              text: numbered?.text ?? command.message.text,
              attachments: command.message.attachments,
              ...(command.message.context !== undefined
                ? { context: command.message.context }
                : {}),
              ...(command.message.source !== undefined ? { source: command.message.source } : {}),
              turnId: null,
              streaming: false,
              createdAt: command.createdAt,
              updatedAt: command.createdAt,
            },
          };
      const turnStartRequestedEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        ...(userMessageEvent ? { causationEventId: userMessageEvent.eventId } : {}),
        type: "thread.turn-start-requested",
        payload: {
          threadId: command.threadId,
          messageId: command.message.messageId,
          ...(command.modelSelection !== undefined
            ? { modelSelection: command.modelSelection }
            : {}),
          ...(command.titleSeed !== undefined ? { titleSeed: command.titleSeed } : {}),
          runtimeMode: targetThread.runtimeMode,
          interactionMode: targetThread.interactionMode,
          ...(sourceProposedPlan !== undefined ? { sourceProposedPlan } : {}),
          createdAt: command.createdAt,
        },
      };
      // Real activity resets ANY override: it wakes an explicitly settled
      // thread, and it clears a keep-active pin back to neutral so the
      // thread can auto-settle again after this burst of work goes stale.
      // A snooze clears the same way — sending a message to a snoozed
      // thread is the user re-engaging, so the return ticket is spent.
      const lifecycleResetEvents: Array<Omit<OrchestrationEvent, "sequence">> = [];
      if (targetThread.settledOverride !== null) {
        lifecycleResetEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          })),
          type: "thread.unsettled",
          payload: {
            threadId: command.threadId,
            reason: "activity",
            updatedAt: command.createdAt,
          },
        });
      }
      if (
        targetThread.snoozedUntil != null &&
        !isAgentPushMessageId(command.message.messageId) &&
        !isScheduleMessageId(command.message.messageId) &&
        !isStatusMessageId(command.message.messageId)
      ) {
        lifecycleResetEvents.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          })),
          type: "thread.unsnoozed",
          payload: {
            threadId: command.threadId,
            reason: "activity",
            updatedAt: command.createdAt,
          },
        });
      }
      const statusReplies: PlannedOrchestrationEvent[] = [];
      if (userMessageEvent && heldAnswers?.length) {
        for (const requestId of heldAnswers) {
          const base = yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          });
          statusReplies.push({
            ...base,
            type: "thread.activity-appended",
            payload: {
              threadId: command.threadId,
              activity: {
                id: base.eventId,
                kind: "status.answer-held",
                summary: "Pending decision delivery held for clarification",
                tone: "info",
                turnId: null,
                createdAt: command.createdAt,
                payload: { requestId },
              },
            },
          });
        }
      } else if (userMessageEvent) {
        for (const text of numbered?.replies ?? [command.message.text]) {
          statusReplies.push(
            ...(yield* statusReplyEvents(readModel, {
              hold: numbered?.holds.has(text) ?? false,
              messageId: command.message.messageId,
              threadId: command.threadId,
              text,
              source: command.message.source,
              commandId: command.commandId,
              createdAt: command.createdAt,
            })),
          );
        }
      }
      return [
        ...lifecycleResetEvents,
        ...(userMessageEvent ? [userMessageEvent] : []),
        ...statusReplies,
        turnStartRequestedEvent,
      ];
    }

    case "thread.message.user.append": {
      if (isImportedAgentSessionMessageId(command.message.messageId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Message id '${command.message.messageId}' uses the reserved imported-session namespace.`,
        });
      }
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      yield* rejectUnavailablePeerDelivery(readModel, command, thread);
      if (isProgressQuestion(command.message.text))
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail:
            "This update is no longer available here. Select the update again before replying.",
        });
      yield* requireOpenStatusQuestion(readModel, command, thread);
      yield* requireReplyTo(
        readModel,
        command.threadId,
        command.message,
        command.type,
        verifiedManager,
      );
      if (thread.messages.some((message) => message.id === command.message.messageId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Message '${command.message.messageId}' already exists on thread '${command.threadId}'.`,
        });
      }
      const appended: PlannedOrchestrationEvent = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: { deferredTurn: true },
        })),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.message.messageId,
          role: "user",
          text: command.message.text,
          attachments: command.message.attachments,
          ...(command.message.context !== undefined ? { context: command.message.context } : {}),
          ...(command.message.source !== undefined ? { source: command.message.source } : {}),
          turnId: null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
      const statusReplies = yield* statusReplyEvents(readModel, {
        ...(command.statusAnswers ? { answers: command.statusAnswers } : {}),
        messageId: command.message.messageId,
        threadId: command.threadId,
        text: command.message.text,
        source: command.message.source,
        commandId: command.commandId,
        createdAt: command.createdAt,
      });
      // An answer from an iPhone notification counts only if it answers the
      // exact question version it names; anything else is refused, not sent.
      if (statusReplies.length === 0 && isStatusAnswerMessageId(command.message.messageId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Status answer '${command.message.messageId}' no longer matches an open question.`,
        });
      }
      // The command's own event goes last: its receipt records the last event's aggregate.
      return statusReplies.length === 0 ? appended : [...statusReplies, appended];
    }

    case "thread.turn.interrupt": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.turn-interrupt-requested",
        payload: {
          threadId: command.threadId,
          ...(command.turnId !== undefined ? { turnId: command.turnId } : {}),
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.approval.respond": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {
            requestId: command.requestId,
          },
        })),
        type: "thread.approval-response-requested",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          decision: command.decision,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.user-input.respond": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const request = userInputActivity;
      const attachments = Object.values(command.attachmentsByQuestionId ?? {}).flat();
      let questionTextById: Record<string, string> = {};
      if (attachments.length > 0) {
        const payload =
          request?.kind === "user-input.requested"
            ? decodeUserInputRequestedPayload(request.payload)
            : Option.none();
        if (Option.isNone(payload)) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail:
              request?.kind === "user-input.resolved"
                ? "This question has already been answered."
                : "This question is no longer pending.",
          });
        }
        questionTextById = Object.fromEntries(
          payload.value.questions.map((question) => [question.id, question.question]),
        );
        for (const questionId of Object.keys(command.attachmentsByQuestionId ?? {})) {
          const question = payload.value.questions.find((question) => question.id === questionId);
          if (!question || question.allowCustomAnswer === false) {
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: "This question does not accept file references.",
            });
          }
        }
      }
      if (
        request &&
        Predicate.isObject(request.payload) &&
        request.payload.responseMode === "message"
      ) {
        const payload = decodeUserInputRequestedPayload(request.payload);
        if (request.kind !== "user-input.requested" || Option.isNone(payload)) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "This question has already been answered.",
          });
        }
        const replies: string[] = [];
        for (const question of payload.value.questions) {
          const answer = command.answers[question.id];
          if (
            typeof answer !== "string" ||
            (answer.trim().length === 0 && !command.attachmentsByQuestionId?.[question.id]?.length)
          ) {
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: "Answer each question before sending.",
            });
          }
          const questionAttachments = command.attachmentsByQuestionId?.[question.id] ?? [];
          const attachmentLabels = questionAttachments
            .map((attachment) => `Attached file: ${attachment.name} (${attachment.id})`)
            .join("\n");
          replies.push(
            [`${question.question}\n${answer.trim()}`, attachmentLabels].filter(Boolean).join("\n"),
          );
        }
        // Commit the answer and its message together. The normal turn path
        // steers a running agent or resumes an idle session.
        return yield* decideCommandSequence({
          readModel,
          commands: [
            {
              type: "thread.activity.append",
              commandId: command.commandId,
              threadId: command.threadId,
              createdAt: command.createdAt,
              activity: {
                id: EventId.make(`async-answer:${command.requestId}`),
                kind: "user-input.resolved",
                summary: "User input submitted",
                tone: "info",
                turnId: request.turnId,
                createdAt: command.createdAt,
                payload: {
                  requestId: command.requestId,
                  responseMode: "message",
                  answers: command.answers,
                  ...(command.attachmentsByQuestionId
                    ? { attachmentsByQuestionId: command.attachmentsByQuestionId }
                    : {}),
                },
              },
            },
            {
              type: "thread.turn.start",
              commandId: command.commandId,
              threadId: command.threadId,
              createdAt: command.createdAt,
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              message: {
                messageId: MessageId.make(`async-answer:${command.requestId}`),
                role: "user",
                text: replies.join("\n\n"),
                attachments,
              },
            },
          ],
        });
      }
      const responseEvent = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: { requestId: command.requestId },
        })),
        type: "thread.user-input-response-requested" as const,
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          answers: command.answers,
          ...(command.attachmentsByQuestionId
            ? { attachmentsByQuestionId: command.attachmentsByQuestionId }
            : {}),
          createdAt: command.createdAt,
        },
      };
      if (attachments.length === 0) return responseEvent;
      const historyEvent = yield* decideOrchestrationCommand({
        readModel,
        command: {
          type: "thread.activity.append",
          commandId: command.commandId,
          threadId: command.threadId,
          createdAt: command.createdAt,
          activity: {
            id: EventId.make(`question-answer:${command.commandId}`),
            kind: "user-input.answer-submitted",
            summary: "Question answer submitted",
            tone: "info",
            turnId: request?.turnId ?? null,
            createdAt: command.createdAt,
            payload: {
              requestId: command.requestId,
              answers: command.answers,
              questionTextById,
              attachmentsByQuestionId: command.attachmentsByQuestionId,
              detail: attachments.map((attachment) => attachment.name).join("\n"),
            },
          },
        },
      });
      return [...(Array.isArray(historyEvent) ? historyEvent : [historyEvent]), responseEvent];
    }

    case "thread.user-input.dismiss": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const request = userInputActivity;
      if (request === undefined || request.kind !== "user-input.requested") {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This question has already been answered.",
        });
      }
      // Only async questions can be dropped silently. A native callback
      // question leaves the provider blocked until it gets a reply, so it
      // still needs an answer or an interrupted turn.
      if (!Predicate.isObject(request.payload) || request.payload.responseMode !== "message") {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This question needs an answer. Answer it or stop the turn.",
        });
      }
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.activity-appended",
        payload: {
          threadId: command.threadId,
          activity: {
            id: EventId.make(`async-dismiss:${command.requestId}`),
            kind: "user-input.resolved",
            summary: "User input dismissed",
            tone: "info",
            turnId: request.turnId,
            createdAt: command.createdAt,
            payload: { requestId: command.requestId, responseMode: "message" },
          },
        },
      };
    }

    case "thread.conversation.revert":
    case "thread.checkpoint.revert": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.checkpoint-revert-requested",
        payload: {
          threadId: command.threadId,
          turnCount: command.turnCount,
          ...(command.type === "thread.conversation.revert" ? { restoreFiles: false } : {}),
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.session.stop": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Settle-cleanup stops are conditional: between the settle landing and
      // this command, another client may have re-engaged the thread (a turn
      // start unsettles it and brings the session alive). Commands are
      // decided serially against this read model, so checking here — not in
      // the dispatcher's pre-settle snapshot — closes that race.
      if (command.onlyIfSettled === true) {
        const sessionComingAlive =
          thread.session?.status === "starting" || thread.session?.status === "running";
        if (
          thread.settledOverride !== "settled" ||
          sessionComingAlive ||
          hasQueuedTurnStartForThread(thread, command.createdAt)
        ) {
          return yield* Effect.fail(
            new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: `thread ${command.threadId} was re-engaged after settle; skipping session stop`,
            }),
          );
        }
      }
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.session-stop-requested",
        payload: {
          threadId: command.threadId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.session.set": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const sessionSetEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {},
        })),
        type: "thread.session-set",
        payload: {
          threadId: command.threadId,
          session: command.session,
        },
      };
      // Only a session coming alive is activity worth waking a settled thread
      // for — status writes like ready/stopped/error arrive after the fact and
      // must not fight a user's explicit settle. Snooze is deliberately NOT
      // cleared here: snooze never pauses the agent, so its session starting
      // or erroring is not the user re-engaging. Blocked/failed work still
      // surfaces immediately — effectiveSnoozed refuses to classify a thread
      // with a raised hand (approval / input / failure / fresh completion)
      // as snoozed, without spending the return ticket.
      const isSessionActivity =
        command.session.status === "starting" || command.session.status === "running";
      // Real activity resets ANY override (settled wakes, active unpins).
      if (thread.settledOverride === null || !isSessionActivity) {
        return sessionSetEvent;
      }
      const unsettledEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.unsettled",
        payload: {
          threadId: command.threadId,
          reason: "activity",
          updatedAt: command.createdAt,
        },
      };
      return [unsettledEvent, sessionSetEvent];
    }

    case "thread.message.assistant.delta":
    case "thread.message.reasoning.delta": {
      if (isImportedAgentSessionMessageId(command.messageId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Message id '${command.messageId}' uses the reserved imported-session namespace.`,
        });
      }
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: command.type === "thread.message.reasoning.delta" ? "reasoning" : "assistant",
          text: command.delta,
          turnId: command.turnId ?? null,
          streaming: true,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.message.assistant.complete":
    case "thread.message.reasoning.complete": {
      if (isImportedAgentSessionMessageId(command.messageId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Message id '${command.messageId}' uses the reserved imported-session namespace.`,
        });
      }
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: command.type === "thread.message.reasoning.complete" ? "reasoning" : "assistant",
          text: "",
          turnId: command.turnId ?? null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.history.import": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const backfill = command.backfill === true;
      const running =
        thread.session !== null &&
        (thread.session.status === "starting" || thread.session.status === "running");
      if (
        thread.deletedAt !== null ||
        thread.archivedAt !== null ||
        (backfill
          ? running
          : (command.append !== true && thread.messages.length > 0) ||
            thread.latestTurn !== null ||
            thread.session !== null) ||
        openRequests(thread).size > 0
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: backfill
            ? `Thread '${command.threadId}' is busy; bring older history in when its turn ends.`
            : command.append === true
              ? `Thread '${command.threadId}' must be active and have no turns before more history can be imported.`
              : `Thread '${command.threadId}' must be active and empty before history can be imported.`,
        });
      }
      // A page sent again (a retried move) adds nothing twice. A backfill may
      // give a message already here the attachments an older move left behind.
      const present = new Map(thread.messages.map((message) => [message.id, message] as const));
      const incoming = command.messages.flatMap((message) => {
        const known = present.get(message.messageId);
        if (known === undefined) return [{ message, turnId: null }];
        if (backfill && (message.attachments?.length ?? 0) > (known.attachments?.length ?? 0)) {
          return [{ message: { ...message, text: known.text }, turnId: known.turnId }];
        }
        return [];
      });
      const firstMessage = incoming[0]?.message ?? command.messages[0];
      if (firstMessage === undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Thread history imports require at least one message.",
        });
      }

      const events: Array<PlannedOrchestrationEvent> = [];
      for (const { message, turnId } of incoming) {
        events.push({
          ...(yield* withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: message.createdAt,
            commandId: command.commandId,
            metadata: { historyImport: true },
          })),
          type: "thread.message-sent",
          payload: {
            threadId: command.threadId,
            messageId: message.messageId,
            role: message.role,
            text: message.text,
            ...(message.attachments !== undefined && message.attachments.length > 0
              ? { attachments: message.attachments }
              : {}),
            turnId,
            streaming: false,
            createdAt: message.createdAt,
            updatedAt: message.createdAt,
          },
        });
      }
      if (backfill) {
        if (events.length === 0) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "All of that history is already here.",
          });
        }
        // A live thread keeps its own settle state.
        return events;
      }
      const settledAt = command.messages.reduce(
        (latest, message) =>
          compareDateTimeStrings(message.createdAt, latest) > 0 ? message.createdAt : latest,
        firstMessage.createdAt,
      );
      events.push({
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: settledAt,
          commandId: command.commandId,
          metadata: { historyImport: true },
        })),
        type: "thread.settled",
        payload: {
          threadId: command.threadId,
          settledAt,
          updatedAt: settledAt,
        },
      });
      return events;
    }

    case "thread.proposed-plan.upsert": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.proposed-plan-upserted",
        payload: {
          threadId: command.threadId,
          proposedPlan: command.proposedPlan,
        },
      };
    }

    case "thread.turn.diff.complete": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // A placeholder (status "missing") must never replace a checkpoint that
      // was already captured with a real git ref. Provider diff ingestion
      // checks this before dispatching, but CheckpointReactor can commit the
      // real capture in between; the decider runs under the engine's command
      // lock, so rejecting here closes that window.
      const existingCheckpoint = thread.checkpoints.find(
        (checkpoint) => checkpoint.turnId === command.turnId,
      );
      if (
        command.status === "missing" &&
        existingCheckpoint !== undefined &&
        existingCheckpoint.status !== "missing"
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `turn ${command.turnId} already has a captured checkpoint`,
        });
      }
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.turn-diff-completed",
        payload: {
          threadId: command.threadId,
          turnId: command.turnId,
          checkpointTurnCount: command.checkpointTurnCount,
          checkpointRef: command.checkpointRef,
          status: command.status,
          files: command.files,
          assistantMessageId: command.assistantMessageId ?? null,
          completedAt: command.completedAt,
        },
      };
    }

    case "thread.revert.complete": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.reverted",
        payload: {
          threadId: command.threadId,
          turnCount: command.turnCount,
        },
      };
    }

    case "thread.activity.append": {
      if (
        command.activity.kind.startsWith("agent.handoff.") ||
        command.activity.id.startsWith("cp-handoff-")
      )
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Only a verified handoff archive can write the execution fence.",
        });
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const requestId =
        typeof command.activity.payload === "object" &&
        command.activity.payload !== null &&
        "requestId" in command.activity.payload &&
        typeof (command.activity.payload as { requestId?: unknown }).requestId === "string"
          ? ((command.activity.payload as { requestId: string })
              .requestId as OrchestrationEvent["metadata"]["requestId"])
          : undefined;
      const activityAppendedEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          ...(requestId !== undefined ? { metadata: { requestId } } : {}),
        })),
        type: "thread.activity-appended",
        payload: {
          threadId: command.threadId,
          activity: command.activity,
        },
      };
      // An approval or user-input request is blocked-on-you work — it must
      // never stay hidden inside a settled slim row.
      const wakesSettledThread =
        command.activity.kind === "approval.requested" ||
        command.activity.kind === "user-input.requested";
      // Real activity resets ANY override (settled wakes, active unpins).
      if (thread.settledOverride === null || !wakesSettledThread) {
        return activityAppendedEvent;
      }
      const unsettledEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.unsettled",
        payload: {
          threadId: command.threadId,
          reason: "activity",
          updatedAt: command.createdAt,
        },
      };
      return [unsettledEvent, activityAppendedEvent];
    }

    default: {
      command satisfies never;
      const fallback = command as never as { type: string };
      return yield* new OrchestrationCommandInvariantError({
        commandType: fallback.type,
        detail: `Unknown command type: ${fallback.type}`,
      });
    }
  }
});
