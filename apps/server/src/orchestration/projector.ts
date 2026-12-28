import { isProgressQuestion } from "./progressClarification.ts";
import type {
  OrchestrationEvent,
  OrchestrationProject,
  OrchestrationProposedPlan,
  OrchestrationReadModel,
  OrchestrationThreadActivity,
  ProjectId,
  ThreadId,
  ThreadLinkedPullRequest,
  ThreadPullRequestKey,
  ThreadPullRequestLink,
} from "@cp/contracts";
import {
  isAgentPushMessageId,
  isImportedAgentSessionMessageId,
  OrchestrationCheckpointSummary,
  OrchestrationMessage,
  OrchestrationSession,
  OrchestrationThread,
  ProjectScheduleRunRecordedPayload,
  ProjectStatusUpdatedPayload,
  TaskIntentUpdatedPayload,
  TaskRecordUpdatedPayload,
  WORKTREE_SETUP_ACTIVITY_KIND,
} from "@cp/contracts";
import {
  legacyLinkedPullRequestOf,
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
} from "@cp/shared/threadPullRequests";
import { compareDateTimeStrings } from "@cp/shared/dateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Predicate from "effect/Predicate";

import { isPeerDelivery } from "./agentPeers.ts";
import { isAgentNoticeId } from "./agentProtocol.ts";
import { toProjectorDecodeError, type OrchestrationProjectorDecodeError } from "./Errors.ts";
import {
  MessageSentPayloadSchema,
  ProjectCreatedPayload,
  ProjectDeletedPayload,
  ProjectMetaUpdatedPayload,
  ThreadActivityAppendedPayload,
  ThreadArchivedPayload,
  ThreadCreatedPayload,
  ThreadDeletedPayload,
  ThreadInteractionModeSetPayload,
  ThreadMetaUpdatedPayload,
  ThreadProposedPlanUpsertedPayload,
  ThreadRuntimeModeSetPayload,
  ThreadSettledPayload,
  ThreadPinnedPayload,
  ThreadPinReorderedPayload,
  ThreadPullRequestLinkedPayload,
  ThreadPullRequestSyncedPayload,
  ThreadPullRequestUnlinkedPayload,
  ThreadSnoozedPayload,
  ThreadUnpinnedPayload,
  ThreadUnarchivedPayload,
  ThreadUnsettledPayload,
  ThreadUnsnoozedPayload,
  ThreadRevertedPayload,
  ThreadSessionSetPayload,
  ThreadTurnDiffCompletedPayload,
} from "./Schemas.ts";
import { withStatus } from "./statusDecider.ts";
import { withTask } from "./taskDecider.ts";

type ProjectionMode = "full" | "command";

const MAX_THREAD_MESSAGES = 2_000;
const MAX_THREAD_CHECKPOINTS = 500;
const MAX_THREAD_PROPOSED_PLANS = 200;

const MAX_COMMAND_THREAD_MESSAGES = 32;
const MAX_COMMAND_THREAD_CHECKPOINTS = 64;
const MAX_COMMAND_THREAD_PROPOSED_PLANS = 200;
const MAX_COMMAND_HANDOFF_RELEASES = 16;

const HANDOFF_RELEASE_ID_PREFIX = "cp-handoff-release:";

// Async questions can stay open while the agent produces more activity.
// Match the database snapshot's pending-question retention.
function retainThreadActivities(activities: OrchestrationThread["activities"]) {
  const recentStart = activities.length - 500;
  if (recentStart <= 0) return activities;
  const pending = new Map<string, OrchestrationThread["activities"][number]>();
  for (const activity of activities) {
    if (!Predicate.isObject(activity.payload)) continue;
    const requestId = activity.payload.requestId;
    if (typeof requestId !== "string") continue;
    if (activity.kind === "user-input.requested" && activity.payload.responseMode === "message") {
      pending.set(requestId, activity);
    } else if (activity.kind === "user-input.resolved") {
      pending.delete(requestId);
    }
  }
  const pendingActivities = new Set(pending.values());
  return activities.filter(
    (activity, index) =>
      index >= recentStart ||
      pendingActivities.has(activity) ||
      // The worktree setup record is upserted under one id for the thread's
      // whole life and is the only durable copy of a running setup; an async
      // setup script can outlast a chatty first turn.
      activity.kind === WORKTREE_SETUP_ACTIVITY_KIND,
  );
}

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

function asRecord(value: unknown): Record<string, unknown> | null {
  return Predicate.isObject(value) ? (value as Record<string, unknown>) : null;
}

function retainCommandThreadMessages(
  messages: ReadonlyArray<OrchestrationMessage>,
): ReadonlyArray<OrchestrationMessage> {
  let lastReleaseIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (
      message.role === "user" &&
      !isPeerDelivery(message.id) &&
      !isAgentPushMessageId(message.id) &&
      !isAgentNoticeId(message.id)
    ) {
      lastReleaseIndex = index;
      break;
    }
  }

  const recentStart = Math.max(0, messages.length - MAX_COMMAND_THREAD_MESSAGES);
  const retained: OrchestrationMessage[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    const isPending = message.turnId === null;
    const inActivePeerWindow =
      lastReleaseIndex === -1 ? isPeerDelivery(message.id) : index >= lastReleaseIndex;
    if (!isPending && !inActivePeerWindow && index < recentStart) {
      continue;
    }

    // Peer delivery text and source are only needed while pending adoption or
    // inside the active peer budget window (after the latest normal user turn).
    if (
      !isPending &&
      !inActivePeerWindow &&
      (message.text.length > 0 || message.source !== undefined)
    ) {
      retained.push({
        id: message.id,
        role: message.role,
        text: "",
        turnId: message.turnId,
        streaming: false,
        createdAt: message.createdAt,
        updatedAt: message.updatedAt,
      });
      continue;
    }

    retained.push(message);
  }
  return retained;
}

function projectCommandThreadMessage(
  thread: OrchestrationThread,
  event: OrchestrationEvent,
  payload: Schema.Schema.Type<typeof MessageSentPayloadSchema>,
): ReadonlyArray<OrchestrationMessage> {
  // Imported transcripts and non-user (assistant/system) messages are never
  // consulted by command invariants at runtime (and startup command snapshots
  // already start with messages: []).
  if (
    event.metadata?.historyImport === true ||
    payload.role !== "user" ||
    isProgressQuestion(payload.text)
  ) {
    return thread.messages;
  }

  const peerDelivery = isPeerDelivery(payload.messageId);
  const existingIndex = thread.messages.findIndex((entry) => entry.id === payload.messageId);
  let nextMessages: OrchestrationMessage[];

  if (existingIndex !== -1) {
    const existing = thread.messages[existingIndex]!;
    const nextText = peerDelivery
      ? payload.streaming
        ? `${existing.text}${payload.text}`
        : payload.text.length > 0
          ? payload.text
          : existing.text
      : "";
    const nextSource = peerDelivery ? (payload.source ?? existing.source) : undefined;
    const updated: OrchestrationMessage = {
      id: existing.id,
      role: "user",
      text: nextText,
      ...(nextSource !== undefined ? { source: nextSource } : {}),
      turnId: payload.turnId,
      streaming: false,
      createdAt: existing.createdAt,
      updatedAt: payload.updatedAt,
    };
    nextMessages = thread.messages.slice();
    nextMessages[existingIndex] = updated;
  } else {
    const created: OrchestrationMessage = {
      id: payload.messageId,
      role: "user",
      text: peerDelivery ? payload.text : "",
      ...(peerDelivery && payload.source !== undefined ? { source: payload.source } : {}),
      turnId: payload.turnId,
      streaming: false,
      createdAt: payload.createdAt,
      updatedAt: payload.updatedAt,
    };
    nextMessages = [...thread.messages, created];
  }

  return retainCommandThreadMessages(nextMessages);
}

function projectCommandThreadActivity(
  thread: OrchestrationThread,
  activity: OrchestrationThreadActivity,
): ReadonlyArray<OrchestrationThreadActivity> {
  const payload = asRecord(activity.payload);

  if (activity.kind === "approval.requested" || activity.kind === "user-input.requested") {
    const requestId = typeof payload?.requestId === "string" ? payload.requestId : null;
    const responseMode =
      typeof payload?.responseMode === "string" ? payload.responseMode : undefined;
    const leanActivity: OrchestrationThreadActivity = {
      id: activity.id,
      tone: activity.tone,
      kind: activity.kind,
      summary: "",
      payload:
        requestId !== null
          ? {
              requestId,
              ...(responseMode !== undefined ? { responseMode } : {}),
            }
          : {},
      turnId: activity.turnId,
      ...(activity.sequence !== undefined ? { sequence: activity.sequence } : {}),
      createdAt: activity.createdAt,
    };
    return [
      ...thread.activities.filter((entry) => entry.id !== leanActivity.id),
      leanActivity,
    ].toSorted(compareThreadActivities);
  }

  if (
    activity.kind === "approval.resolved" ||
    activity.kind === "user-input.resolved" ||
    ((activity.kind === "provider.approval.respond.failed" ||
      activity.kind === "provider.user-input.respond.failed") &&
      isStaleRequestFailureDetail(payload))
  ) {
    const requestId = typeof payload?.requestId === "string" ? payload.requestId : null;
    if (requestId === null || thread.activities.length === 0) {
      return thread.activities;
    }
    let removed = false;
    const remaining = thread.activities.filter((entry) => {
      if (entry.kind !== "approval.requested" && entry.kind !== "user-input.requested") {
        return true;
      }
      const entryPayload = asRecord(entry.payload);
      if (entryPayload?.requestId === requestId) {
        removed = true;
        return false;
      }
      return true;
    });
    return removed ? remaining : thread.activities;
  }

  if (activity.kind === "agent.handoff.fenced" || activity.kind === "agent.handoff.held") {
    const leanActivity: OrchestrationThreadActivity = {
      id: activity.id,
      tone: activity.tone,
      kind: activity.kind,
      summary: "",
      payload: activity.payload,
      turnId: activity.turnId,
      ...(activity.sequence !== undefined ? { sequence: activity.sequence } : {}),
      createdAt: activity.createdAt,
    };
    return [
      ...thread.activities.filter((entry) => entry.id !== leanActivity.id),
      leanActivity,
    ].toSorted(compareThreadActivities);
  }

  if (activity.kind === "agent.handoff.released") {
    const waitId = activity.id.startsWith(HANDOFF_RELEASE_ID_PREFIX)
      ? activity.id.slice(HANDOFF_RELEASE_ID_PREFIX.length)
      : null;
    const leanRelease: OrchestrationThreadActivity = {
      id: activity.id,
      tone: activity.tone,
      kind: activity.kind,
      summary: "",
      payload: {},
      turnId: null,
      ...(activity.sequence !== undefined ? { sequence: activity.sequence } : {}),
      createdAt: activity.createdAt,
    };
    const filtered = thread.activities.filter((entry) => {
      if (entry.id === leanRelease.id) return false;
      if (
        waitId !== null &&
        (entry.kind === "agent.handoff.fenced" || entry.kind === "agent.handoff.held")
      ) {
        const entryPayload = asRecord(entry.payload);
        if (entryPayload?.waitId === waitId) {
          return false;
        }
      }
      return true;
    });
    const sorted = [...filtered, leanRelease].toSorted(compareThreadActivities);
    let releaseCount = 0;
    for (const entry of sorted) {
      if (entry.kind === "agent.handoff.released") {
        releaseCount += 1;
      }
    }
    if (releaseCount <= MAX_COMMAND_HANDOFF_RELEASES) {
      return sorted;
    }
    let toDrop = releaseCount - MAX_COMMAND_HANDOFF_RELEASES;
    return sorted.filter((entry) => {
      if (toDrop > 0 && entry.kind === "agent.handoff.released") {
        toDrop -= 1;
        return false;
      }
      return true;
    });
  }

  // All other activity kinds (tool calls, reasoning, context, errors, etc.)
  // are never inspected by command invariants.
  return thread.activities;
}

function checkpointStatusToLatestTurnState(status: "ready" | "missing" | "error") {
  if (status === "error") return "error" as const;
  // Match SQL and client projections: a missing git ref is not an interruption.
  return "completed" as const;
}

/**
 * Turn state to settle a still-running latest turn with when its session
 * leaves the "running" status, or null while the session is (re)starting or
 * running and the turn must stay unsettled.
 */
function settledTurnStateForSessionStatus(
  status: OrchestrationSession["status"],
): "completed" | "interrupted" | "error" | null {
  switch (status) {
    case "idle":
    case "ready":
      return "completed";
    case "error":
      return "error";
    case "interrupted":
    case "stopped":
      return "interrupted";
    case "starting":
    case "running":
      return null;
  }
}

/** Patch that swaps a thread's links and re-derives the legacy single-PR field from them. */
function pullRequestsPatch(
  thread: Pick<OrchestrationThread, "projectId">,
  pullRequests: ReadonlyArray<ThreadPullRequestLink>,
  project: OrchestrationProject | undefined,
): Pick<OrchestrationThread, "pullRequests" | "linkedPullRequest"> {
  return {
    pullRequests,
    linkedPullRequest: legacyLinkedPullRequestOf(
      pullRequests,
      thread.projectId,
      project?.repositoryIdentity,
    ),
  };
}

function upsertPullRequestLink(
  pullRequests: ReadonlyArray<ThreadPullRequestLink>,
  link: ThreadPullRequestLink,
): ReadonlyArray<ThreadPullRequestLink> {
  const index = pullRequests.findIndex((entry) => threadPullRequestKeysEqual(entry, link));
  return index === -1
    ? [...pullRequests, link]
    : pullRequests.map((entry, entryIndex) => (entryIndex === index ? link : entry));
}

function removePullRequestLink(
  pullRequests: ReadonlyArray<ThreadPullRequestLink>,
  key: ThreadPullRequestKey,
): ReadonlyArray<ThreadPullRequestLink> {
  return pullRequests.filter((entry) => !threadPullRequestKeysEqual(entry, key));
}

/**
 * Host for a legacy `linkedPullRequest` being replayed into the link array.
 * Legacy links never carried one; the project's canonical key
 * (`<host>/<owner>/<name>`) is the best witness, then the link URL.
 */
function legacyPullRequestHost(
  project: OrchestrationProject | undefined,
  linked: ThreadLinkedPullRequest,
): string {
  const canonicalHost = project?.repositoryIdentity?.canonicalKey.split("/")[0];
  if (canonicalHost) return canonicalHost.toLowerCase();
  try {
    return new URL(linked.url).hostname.toLowerCase();
  } catch {
    return "unknown";
  }
}

function legacyLinkToPullRequests(
  thread: Pick<OrchestrationThread, "pullRequests">,
  project: OrchestrationProject | undefined,
  linked: ThreadLinkedPullRequest | null,
  linkedAt: string,
): ReadonlyArray<ThreadPullRequestLink> {
  // The legacy field held one user-chosen link, so null clears exactly the
  // manual ones and leaves created/agent/stack links alone.
  const withoutManual = thread.pullRequests.filter((entry) => entry.source !== "manual");
  if (linked === null) return withoutManual;
  return upsertPullRequestLink(withoutManual, {
    ...legacyThreadPullRequestKey(linked, legacyPullRequestHost(project, linked)),
    url: linked.url,
    source: "manual",
    linkedAt,
    snapshot: null,
    stack: null,
  });
}

function decodeForEvent<A>(
  schema: Schema.Decoder<A, never>,
  value: unknown,
  eventType: OrchestrationEvent["type"],
  field: string,
): Effect.Effect<A, OrchestrationProjectorDecodeError> {
  return Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(toProjectorDecodeError(`${eventType}:${field}`)),
  );
}

function retainThreadMessagesAfterRevert(
  messages: ReadonlyArray<OrchestrationMessage>,
  retainedTurnIds: ReadonlySet<string>,
  turnCount: number,
): ReadonlyArray<OrchestrationMessage> {
  const retainedMessageIds = new Set<string>();
  for (const message of messages) {
    if (message.role === "system" || isImportedAgentSessionMessageId(message.id)) {
      retainedMessageIds.add(message.id);
      continue;
    }
    if (message.turnId !== null && retainedTurnIds.has(message.turnId)) {
      retainedMessageIds.add(message.id);
    }
  }

  const retainedUserCount = messages.filter(
    (message) =>
      message.role === "user" &&
      !isImportedAgentSessionMessageId(message.id) &&
      retainedMessageIds.has(message.id),
  ).length;
  const missingUserCount = Math.max(0, turnCount - retainedUserCount);
  if (missingUserCount > 0) {
    const fallbackUserMessages = messages
      .filter(
        (message) =>
          message.role === "user" &&
          !retainedMessageIds.has(message.id) &&
          (message.turnId === null || retainedTurnIds.has(message.turnId)),
      )
      .toSorted(
        (left, right) =>
          compareDateTimeStrings(left.createdAt, right.createdAt) ||
          left.id.localeCompare(right.id),
      )
      .slice(0, missingUserCount);
    for (const message of fallbackUserMessages) {
      retainedMessageIds.add(message.id);
    }
  }

  const retainedAssistantCount = messages.filter(
    (message) =>
      message.role === "assistant" &&
      !isImportedAgentSessionMessageId(message.id) &&
      retainedMessageIds.has(message.id),
  ).length;
  const missingAssistantCount = Math.max(0, turnCount - retainedAssistantCount);
  if (missingAssistantCount > 0) {
    const fallbackAssistantMessages = messages
      .filter(
        (message) =>
          message.role === "assistant" &&
          !retainedMessageIds.has(message.id) &&
          (message.turnId === null || retainedTurnIds.has(message.turnId)),
      )
      .toSorted(
        (left, right) =>
          compareDateTimeStrings(left.createdAt, right.createdAt) ||
          left.id.localeCompare(right.id),
      )
      .slice(0, missingAssistantCount);
    for (const message of fallbackAssistantMessages) {
      retainedMessageIds.add(message.id);
    }
  }

  return messages.filter((message) => retainedMessageIds.has(message.id));
}

function retainThreadActivitiesAfterRevert(
  activities: ReadonlyArray<OrchestrationThread["activities"][number]>,
  retainedTurnIds: ReadonlySet<string>,
): ReadonlyArray<OrchestrationThread["activities"][number]> {
  return activities.filter(
    (activity) => activity.turnId === null || retainedTurnIds.has(activity.turnId),
  );
}

function retainThreadProposedPlansAfterRevert(
  proposedPlans: ReadonlyArray<OrchestrationThread["proposedPlans"][number]>,
  retainedTurnIds: ReadonlySet<string>,
): ReadonlyArray<OrchestrationThread["proposedPlans"][number]> {
  return proposedPlans.filter(
    (proposedPlan) => proposedPlan.turnId === null || retainedTurnIds.has(proposedPlan.turnId),
  );
}

function compareThreadActivities(
  left: OrchestrationThread["activities"][number],
  right: OrchestrationThread["activities"][number],
): number {
  if (left.sequence !== undefined && right.sequence !== undefined) {
    if (left.sequence !== right.sequence) {
      return left.sequence - right.sequence;
    }
  } else if (left.sequence !== undefined) {
    return 1;
  } else if (right.sequence !== undefined) {
    return -1;
  }

  return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
}

interface ReadModelLookup {
  readonly getProject: (projectId: ProjectId) => OrchestrationProject | undefined;
  readonly getThread: (threadId: ThreadId) => OrchestrationThread | undefined;
  readonly getTasks: () => OrchestrationReadModel["tasks"];
  readonly getTaskIntents: () => OrchestrationReadModel["taskIntents"];
}

interface ReadModelPatch {
  readonly snapshotSequence: number;
  readonly updatedAt: string;
  readonly project?: OrchestrationProject;
  readonly thread?: OrchestrationThread;
  readonly tasks?: OrchestrationReadModel["tasks"];
  readonly taskIntents?: OrchestrationReadModel["taskIntents"];
}

function reduceOrchestrationEvent(
  lookup: ReadModelLookup,
  event: OrchestrationEvent,
  mode: ProjectionMode,
): Effect.Effect<ReadModelPatch, OrchestrationProjectorDecodeError> {
  if (event.type === "thread.history-restored") {
    return reduceOrchestrationEvent(
      lookup,
      { ...event.payload.event, sequence: event.sequence },
      mode,
    );
  }

  const basePatch: ReadModelPatch = {
    snapshotSequence: event.sequence,
    updatedAt: event.occurredAt,
  };

  switch (event.type) {
    case "project.created":
      return decodeForEvent(ProjectCreatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const nextProject: OrchestrationProject = {
            id: payload.projectId,
            title: payload.title,
            workspaceRoot: payload.workspaceRoot,
            defaultModelSelection: payload.defaultModelSelection,
            defaultThreadEnvMode: null,
            autoPull: false,
            faviconPath: payload.faviconPath ?? null,
            mark: payload.mark ?? null,
            projectIcon: payload.projectIcon ?? null,
            orderKey: null,
            scripts: payload.scripts,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            deletedAt: null,
          };
          return {
            ...basePatch,
            project: nextProject,
          };
        }),
      );

    case "project.meta-updated":
      return decodeForEvent(ProjectMetaUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const project = lookup.getProject(payload.projectId);
          if (!project) {
            return basePatch;
          }
          return {
            ...basePatch,
            project: {
              ...project,
              ...(payload.title !== undefined ? { title: payload.title } : {}),
              ...(payload.workspaceRoot !== undefined
                ? { workspaceRoot: payload.workspaceRoot }
                : {}),
              ...(payload.defaultModelSelection !== undefined
                ? { defaultModelSelection: payload.defaultModelSelection }
                : {}),
              ...(payload.defaultThreadEnvMode !== undefined
                ? { defaultThreadEnvMode: payload.defaultThreadEnvMode }
                : {}),
              ...(payload.autoPull !== undefined ? { autoPull: payload.autoPull } : {}),
              ...(payload.faviconPath !== undefined ? { faviconPath: payload.faviconPath } : {}),
              ...(payload.mark !== undefined ? { mark: payload.mark } : {}),
              ...(payload.projectIcon !== undefined ? { projectIcon: payload.projectIcon } : {}),
              ...(payload.orderKey !== undefined ? { orderKey: payload.orderKey } : {}),
              ...(payload.scripts !== undefined ? { scripts: payload.scripts } : {}),
              ...(payload.assistant !== undefined ? { assistant: payload.assistant } : {}),
              updatedAt: payload.updatedAt,
            },
          };
        }),
      );

    case "project.deleted":
      return decodeForEvent(ProjectDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const project = lookup.getProject(payload.projectId);
          if (!project) {
            return basePatch;
          }
          return {
            ...basePatch,
            project: {
              ...project,
              deletedAt: payload.deletedAt,
              updatedAt: payload.deletedAt,
            },
          };
        }),
      );

    case "project.schedule-run-recorded":
      return decodeForEvent(
        ProjectScheduleRunRecordedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const project = lookup.getProject(payload.projectId);
          if (!project || project.assistant == null) {
            return basePatch;
          }
          // The Project's updatedAt stays, so a run never reorders the sidebar.
          return {
            ...basePatch,
            project: {
              ...project,
              assistant: {
                ...project.assistant,
                scheduleRuns: {
                  ...project.assistant.scheduleRuns,
                  [payload.scheduleId]: payload.run,
                },
              },
            },
          };
        }),
      );

    case "project.status-updated":
      return decodeForEvent(ProjectStatusUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const project = lookup.getProject(payload.projectId);
          if (!project || project.assistant == null) {
            return basePatch;
          }
          // The Project's updatedAt stays, so a status write never reorders the sidebar.
          return {
            ...basePatch,
            project: {
              ...project,
              assistant: withStatus(project.assistant, payload.statusId, payload.status, event),
            },
          };
        }),
      );

    case "task.updated":
      return decodeForEvent(TaskRecordUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...basePatch,
          tasks: withTask(lookup.getTasks(), payload.taskId, payload.task),
        })),
      );

    case "task.intent-updated":
      return decodeForEvent(TaskIntentUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const others = (lookup.getTaskIntents() ?? []).filter(
            (intent) => intent.horizon !== payload.horizon || intent.startsOn !== payload.startsOn,
          );
          return {
            ...basePatch,
            taskIntents: payload.intent === null ? others : [...others, payload.intent],
          };
        }),
      );

    case "thread.created":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadCreatedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread: OrchestrationThread = yield* decodeForEvent(
          OrchestrationThread,
          {
            id: payload.threadId,
            projectId: payload.projectId,
            title: payload.title,
            modelSelection: payload.modelSelection,
            runtimeMode: payload.runtimeMode,
            interactionMode: payload.interactionMode,
            branch: payload.branch,
            worktreePath: payload.worktreePath,
            pullRequests: [],
            branchPullRequest: null,
            latestTurn: null,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            unsettledAt: null,
            activeOrderKey: null,
            snoozedUntil: null,
            snoozedAt: null,
            deletedAt: null,
            messages: [],
            activities: [],
            checkpoints: [],
            session: null,
          },
          event.type,
          "thread",
        );
        return {
          ...basePatch,
          thread,
        };
      });

    case "thread.deleted":
      return decodeForEvent(ThreadDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          if (!thread) {
            return basePatch;
          }
          return {
            ...basePatch,
            thread: {
              ...thread,
              deletedAt: payload.deletedAt,
              updatedAt: payload.deletedAt,
              ...(mode === "command"
                ? {
                    messages: [],
                    activities: [],
                    checkpoints: [],
                    proposedPlans: [],
                  }
                : {}),
            },
          };
        }),
      );

    case "thread.archived":
      return decodeForEvent(ThreadArchivedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          if (!thread) {
            return basePatch;
          }
          return {
            ...basePatch,
            thread: {
              ...thread,
              archivedAt: payload.archivedAt,
              titleRegeneration: null,
              updatedAt: payload.updatedAt,
              ...(mode === "command"
                ? {
                    messages: [],
                    activities: [],
                    checkpoints: [],
                  }
                : {}),
            },
          };
        }),
      );

    case "thread.unarchived":
      return decodeForEvent(ThreadUnarchivedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          if (!thread) {
            return basePatch;
          }
          return {
            ...basePatch,
            thread: {
              ...thread,
              archivedAt: null,
              updatedAt: payload.updatedAt,
            },
          };
        }),
      );

    case "thread.settled":
      return decodeForEvent(ThreadSettledPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          if (!thread) {
            return basePatch;
          }
          return {
            ...basePatch,
            thread: {
              ...thread,
              settledOverride: "settled",
              settledAt: payload.settledAt,
              unsettledAt: null,
              activeOrderKey: null,
              updatedAt: payload.updatedAt,
            },
          };
        }),
      );

    case "thread.unsettled":
      return decodeForEvent(ThreadUnsettledPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const existing = lookup.getThread(payload.threadId);
          if (!existing) {
            return basePatch;
          }
          return {
            ...basePatch,
            thread: {
              ...existing,
              settledOverride: payload.reason === "user" ? "active" : null,
              settledAt: null,
              // Re-entry stamp for active-list ordering. A thread already
              // pinned active keeps its stamp: the activity reset that clears
              // the pin is not a re-entry and must not reorder the list.
              unsettledAt:
                existing.settledOverride === "active"
                  ? (existing.unsettledAt ?? null)
                  : payload.updatedAt,
              updatedAt: payload.updatedAt,
            },
          };
        }),
      );

    case "thread.snoozed":
      return decodeForEvent(ThreadSnoozedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          if (!thread) {
            return basePatch;
          }
          return {
            ...basePatch,
            thread: {
              ...thread,
              snoozedUntil: payload.snoozedUntil,
              snoozedAt: payload.snoozedAt,
              updatedAt: payload.updatedAt,
            },
          };
        }),
      );

    case "thread.unsnoozed":
      return decodeForEvent(ThreadUnsnoozedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          if (!thread) {
            return basePatch;
          }
          return {
            ...basePatch,
            thread: {
              ...thread,
              snoozedUntil: null,
              snoozedAt: null,
              updatedAt: payload.updatedAt,
            },
          };
        }),
      );

    case "thread.pinned":
      return decodeForEvent(ThreadPinnedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          if (!thread) {
            return basePatch;
          }
          return {
            ...basePatch,
            thread: {
              ...thread,
              pinnedAt: payload.pinnedAt,
              ...(payload.pinOrderKey !== undefined ? { pinOrderKey: payload.pinOrderKey } : {}),
              updatedAt: payload.updatedAt,
            },
          };
        }),
      );

    case "thread.unpinned":
      return decodeForEvent(ThreadUnpinnedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          if (!thread) {
            return basePatch;
          }
          return {
            ...basePatch,
            thread: {
              ...thread,
              pinnedAt: null,
              // Unpin clears the slot: re-pinning is "pin again", not "restore
              // an ancient position".
              pinOrderKey: null,
              updatedAt: payload.updatedAt,
            },
          };
        }),
      );

    case "thread.pin-reordered":
      return decodeForEvent(ThreadPinReorderedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          if (!thread) {
            return basePatch;
          }
          return {
            ...basePatch,
            thread: {
              ...thread,
              pinOrderKey: payload.orderKey,
              updatedAt: payload.updatedAt,
            },
          };
        }),
      );

    case "thread.meta-updated":
      return decodeForEvent(ThreadMetaUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          if (!thread) {
            return basePatch;
          }
          const project = lookup.getProject(thread.projectId);
          // Legacy single-link events replay into the link array so the
          // derived linkedPullRequest and pullRequests never disagree.
          const legacyLinkPatch =
            payload.linkedPullRequest !== undefined
              ? pullRequestsPatch(
                  thread,
                  legacyLinkToPullRequests(
                    thread,
                    project,
                    payload.linkedPullRequest,
                    payload.updatedAt,
                  ),
                  project,
                )
              : {};
          return {
            ...basePatch,
            thread: {
              ...thread,
              ...(payload.quietThread ? { quietThread: payload.quietThread } : {}),
              ...(payload.title !== undefined ? { title: payload.title } : {}),
              ...(payload.titleState !== undefined ? { titleState: payload.titleState } : {}),
              ...(payload.titleRegeneration !== undefined
                ? { titleRegeneration: payload.titleRegeneration }
                : {}),
              ...(payload.modelSelection !== undefined
                ? { modelSelection: payload.modelSelection }
                : {}),
              ...(payload.branch !== undefined ? { branch: payload.branch } : {}),
              ...(payload.worktreePath !== undefined ? { worktreePath: payload.worktreePath } : {}),
              ...(payload.activeOrderKey !== undefined
                ? { activeOrderKey: payload.activeOrderKey }
                : {}),
              ...(payload.branchPullRequest !== undefined
                ? { branchPullRequest: payload.branchPullRequest }
                : {}),
              ...legacyLinkPatch,
              updatedAt: payload.updatedAt,
            },
          };
        }),
      );

    case "thread.pull-request-linked":
      return decodeForEvent(
        ThreadPullRequestLinkedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          if (!thread) {
            return basePatch;
          }
          return {
            ...basePatch,
            thread: {
              ...thread,
              ...pullRequestsPatch(
                thread,
                upsertPullRequestLink(thread.pullRequests, payload.link),
                lookup.getProject(thread.projectId),
              ),
              updatedAt: payload.updatedAt,
            },
          };
        }),
      );

    case "thread.pull-request-unlinked":
      return decodeForEvent(
        ThreadPullRequestUnlinkedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          if (!thread) {
            return basePatch;
          }
          return {
            ...basePatch,
            thread: {
              ...thread,
              ...pullRequestsPatch(
                thread,
                removePullRequestLink(thread.pullRequests, payload),
                lookup.getProject(thread.projectId),
              ),
              updatedAt: payload.updatedAt,
            },
          };
        }),
      );

    case "thread.pull-request-synced":
      return decodeForEvent(
        ThreadPullRequestSyncedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          // A sync for a link the user removed in the meantime is stale; drop it.
          if (
            !thread ||
            !thread.pullRequests.some((link) => threadPullRequestKeysEqual(link, payload))
          ) {
            return basePatch;
          }
          const pullRequests = thread.pullRequests.map((link) =>
            threadPullRequestKeysEqual(link, payload)
              ? { ...link, snapshot: payload.snapshot, stack: payload.stack }
              : link,
          );
          return {
            ...basePatch,
            thread: {
              ...thread,
              ...pullRequestsPatch(thread, pullRequests, lookup.getProject(thread.projectId)),
              updatedAt: payload.updatedAt,
            },
          };
        }),
      );

    case "thread.runtime-mode-set":
      return decodeForEvent(ThreadRuntimeModeSetPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          if (!thread) {
            return basePatch;
          }
          return {
            ...basePatch,
            thread: {
              ...thread,
              runtimeMode: payload.runtimeMode,
              updatedAt: payload.updatedAt,
            },
          };
        }),
      );

    case "thread.interaction-mode-set":
      return decodeForEvent(
        ThreadInteractionModeSetPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          if (!thread) {
            return basePatch;
          }
          return {
            ...basePatch,
            thread: {
              ...thread,
              interactionMode: payload.interactionMode,
              updatedAt: payload.updatedAt,
            },
          };
        }),
      );

    case "thread.message-sent":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          MessageSentPayloadSchema,
          event.payload,
          event.type,
          "payload",
        );
        const thread = lookup.getThread(payload.threadId);
        if (!thread) {
          return basePatch;
        }

        if (mode === "command") {
          const nextMessages = projectCommandThreadMessage(thread, event, payload);
          if (nextMessages === thread.messages && thread.updatedAt === event.occurredAt) {
            return basePatch;
          }
          return {
            ...basePatch,
            thread: {
              ...thread,
              messages: nextMessages,
              updatedAt: event.occurredAt,
            },
          };
        }

        const message: OrchestrationMessage = yield* decodeForEvent(
          OrchestrationMessage,
          {
            id: payload.messageId,
            role: payload.role,
            text: payload.text,
            ...(payload.attachments !== undefined ? { attachments: payload.attachments } : {}),
            ...(payload.context !== undefined ? { context: payload.context } : {}),
            ...(payload.source !== undefined ? { source: payload.source } : {}),
            turnId: payload.turnId,
            streaming: payload.streaming,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
          },
          event.type,
          "message",
        );

        const existingMessage = thread.messages.find((entry) => entry.id === message.id);
        const messages = existingMessage
          ? thread.messages.map((entry) =>
              entry.id === message.id
                ? {
                    ...entry,
                    text: message.streaming
                      ? `${entry.text}${message.text}`
                      : message.text.length > 0
                        ? message.text
                        : entry.text,
                    streaming: message.streaming,
                    updatedAt: message.updatedAt,
                    turnId: message.turnId,
                    ...(message.attachments !== undefined
                      ? { attachments: message.attachments }
                      : {}),
                    ...(message.context !== undefined ? { context: message.context } : {}),
                    ...(message.source !== undefined ? { source: message.source } : {}),
                  }
                : entry,
            )
          : [...thread.messages, message];
        const cappedMessages = messages.slice(-MAX_THREAD_MESSAGES);

        return {
          ...basePatch,
          thread: {
            ...thread,
            messages: cappedMessages,
            updatedAt: event.occurredAt,
          },
        };
      });

    case "thread.session-set":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadSessionSetPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = lookup.getThread(payload.threadId);
        if (!thread) {
          return basePatch;
        }

        const session: OrchestrationSession = yield* decodeForEvent(
          OrchestrationSession,
          payload.session,
          event.type,
          "session",
        );

        // Leaving the "running" session status is the turn-end signal: settle
        // a still-running latest turn so its duration reflects the whole turn.
        const settledTurnState = settledTurnStateForSessionStatus(session.status);
        return {
          ...basePatch,
          thread: {
            ...thread,
            session,
            latestTurn:
              session.status === "running" && session.activeTurnId !== null
                ? {
                    turnId: session.activeTurnId,
                    state: "running",
                    requestedAt:
                      thread.latestTurn?.turnId === session.activeTurnId
                        ? thread.latestTurn.requestedAt
                        : session.updatedAt,
                    startedAt:
                      thread.latestTurn?.turnId === session.activeTurnId
                        ? (thread.latestTurn.startedAt ?? session.updatedAt)
                        : session.updatedAt,
                    completedAt: null,
                    assistantMessageId:
                      thread.latestTurn?.turnId === session.activeTurnId
                        ? thread.latestTurn.assistantMessageId
                        : null,
                  }
                : thread.latestTurn !== null &&
                    thread.latestTurn.state === "running" &&
                    settledTurnState !== null
                  ? {
                      ...thread.latestTurn,
                      state: settledTurnState,
                      // A running turn's completedAt can only hold a mid-turn
                      // placeholder checkpoint timestamp — the session leaving
                      // "running" is the authoritative turn end.
                      completedAt: session.updatedAt,
                    }
                  : thread.latestTurn,
            updatedAt: event.occurredAt,
          },
        };
      });

    case "thread.proposed-plan-upserted":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadProposedPlanUpsertedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = lookup.getThread(payload.threadId);
        if (!thread) {
          return basePatch;
        }

        const nextPlan: OrchestrationProposedPlan =
          mode === "command"
            ? {
                ...payload.proposedPlan,
                planMarkdown: "",
              }
            : payload.proposedPlan;
        const cap =
          mode === "command" ? MAX_COMMAND_THREAD_PROPOSED_PLANS : MAX_THREAD_PROPOSED_PLANS;
        const proposedPlans = [
          ...thread.proposedPlans.filter((entry) => entry.id !== nextPlan.id),
          nextPlan,
        ]
          .toSorted(
            (left, right) =>
              left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
          )
          .slice(-cap);

        return {
          ...basePatch,
          thread: {
            ...thread,
            proposedPlans,
            updatedAt: event.occurredAt,
          },
        };
      });

    case "thread.turn-diff-completed":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadTurnDiffCompletedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = lookup.getThread(payload.threadId);
        if (!thread) {
          return basePatch;
        }

        const checkpoint = yield* decodeForEvent(
          OrchestrationCheckpointSummary,
          {
            turnId: payload.turnId,
            checkpointTurnCount: payload.checkpointTurnCount,
            checkpointRef: payload.checkpointRef,
            status: payload.status,
            files: payload.files,
            assistantMessageId: payload.assistantMessageId,
            completedAt: payload.completedAt,
          },
          event.type,
          "checkpoint",
        );

        // Do not let a placeholder (status "missing") overwrite a checkpoint
        // that has already been captured with a real git ref (status "ready").
        // ProviderRuntimeIngestion may fire multiple turn.diff.updated events
        // per turn; without this guard later placeholders would clobber the
        // real capture dispatched by CheckpointReactor.
        const existing = thread.checkpoints.find((entry) => entry.turnId === checkpoint.turnId);
        if (existing && existing.status !== "missing" && checkpoint.status === "missing") {
          return basePatch;
        }

        const storedCheckpoint =
          mode === "command"
            ? {
                ...checkpoint,
                files: [],
              }
            : checkpoint;
        const cap = mode === "command" ? MAX_COMMAND_THREAD_CHECKPOINTS : MAX_THREAD_CHECKPOINTS;
        const checkpoints = [
          ...thread.checkpoints.filter((entry) => entry.turnId !== storedCheckpoint.turnId),
          storedCheckpoint,
        ]
          .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount)
          .slice(-cap);

        // Mid-turn diff updates produce placeholder checkpoints; record the
        // checkpoint, but don't settle a turn its session is still running.
        const turnStillRunning =
          thread.session?.status === "running" && thread.session.activeTurnId === payload.turnId;

        return {
          ...basePatch,
          thread: {
            ...thread,
            checkpoints,
            latestTurn: turnStillRunning
              ? thread.latestTurn
              : {
                  turnId: payload.turnId,
                  state:
                    thread.latestTurn?.turnId === payload.turnId &&
                    thread.latestTurn.state === "interrupted"
                      ? "interrupted"
                      : checkpointStatusToLatestTurnState(payload.status),
                  requestedAt:
                    thread.latestTurn?.turnId === payload.turnId
                      ? thread.latestTurn.requestedAt
                      : payload.completedAt,
                  startedAt:
                    thread.latestTurn?.turnId === payload.turnId
                      ? (thread.latestTurn.startedAt ?? payload.completedAt)
                      : payload.completedAt,
                  completedAt: payload.completedAt,
                  assistantMessageId: payload.assistantMessageId,
                },
            updatedAt: event.occurredAt,
          },
        };
      });

    case "thread.reverted":
      return decodeForEvent(ThreadRevertedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          if (!thread) {
            return basePatch;
          }

          const checkpointCap =
            mode === "command" ? MAX_COMMAND_THREAD_CHECKPOINTS : MAX_THREAD_CHECKPOINTS;
          const planCap =
            mode === "command" ? MAX_COMMAND_THREAD_PROPOSED_PLANS : MAX_THREAD_PROPOSED_PLANS;
          const checkpoints = thread.checkpoints
            .filter((entry) => entry.checkpointTurnCount <= payload.turnCount)
            .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount)
            .slice(-checkpointCap);
          const retainedTurnIds = new Set(checkpoints.map((checkpoint) => checkpoint.turnId));
          const revertedMessages = retainThreadMessagesAfterRevert(
            thread.messages,
            retainedTurnIds,
            payload.turnCount,
          );
          const messages =
            mode === "command"
              ? retainCommandThreadMessages(revertedMessages)
              : revertedMessages.slice(-MAX_THREAD_MESSAGES);
          const proposedPlans = retainThreadProposedPlansAfterRevert(
            thread.proposedPlans,
            retainedTurnIds,
          ).slice(-planCap);
          const activities = retainThreadActivitiesAfterRevert(thread.activities, retainedTurnIds);

          const latestCheckpoint = checkpoints.at(-1) ?? null;
          const latestTurn =
            latestCheckpoint === null
              ? null
              : {
                  turnId: latestCheckpoint.turnId,
                  state: checkpointStatusToLatestTurnState(latestCheckpoint.status),
                  requestedAt: latestCheckpoint.completedAt,
                  startedAt: latestCheckpoint.completedAt,
                  completedAt: latestCheckpoint.completedAt,
                  assistantMessageId: latestCheckpoint.assistantMessageId,
                };

          return {
            ...basePatch,
            thread: {
              ...thread,
              checkpoints,
              messages,
              proposedPlans,
              activities,
              latestTurn,
              updatedAt: event.occurredAt,
            },
          };
        }),
      );

    case "thread.activity-appended":
      return decodeForEvent(
        ThreadActivityAppendedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = lookup.getThread(payload.threadId);
          if (!thread) {
            return basePatch;
          }

          if (mode === "command") {
            const activities = projectCommandThreadActivity(thread, payload.activity);
            if (activities === thread.activities && thread.updatedAt === event.occurredAt) {
              return basePatch;
            }
            return {
              ...basePatch,
              thread: {
                ...thread,
                activities,
                updatedAt: event.occurredAt,
              },
            };
          }

          const activities = retainThreadActivities(
            [
              ...thread.activities.filter((entry) => entry.id !== payload.activity.id),
              payload.activity,
            ].toSorted(compareThreadActivities),
          );

          return {
            ...basePatch,
            thread: {
              ...thread,
              activities,
              updatedAt: event.occurredAt,
            },
          };
        }),
      );

    default:
      return Effect.succeed(basePatch);
  }
}

function applyPatchImmutably(
  model: OrchestrationReadModel,
  patch: ReadModelPatch,
): OrchestrationReadModel {
  let projects = model.projects;
  if (patch.project !== undefined) {
    const nextProject = patch.project;
    const existingIndex = model.projects.findIndex((entry) => entry.id === nextProject.id);
    projects =
      existingIndex === -1
        ? [...model.projects, nextProject]
        : model.projects.map((entry, index) => (index === existingIndex ? nextProject : entry));
  }

  let threads = model.threads;
  if (patch.thread !== undefined) {
    const nextThread = patch.thread;
    const existingIndex = model.threads.findIndex((entry) => entry.id === nextThread.id);
    threads =
      existingIndex === -1
        ? [...model.threads, nextThread]
        : model.threads.map((entry, index) => (index === existingIndex ? nextThread : entry));
  }

  return {
    ...model,
    snapshotSequence: patch.snapshotSequence,
    updatedAt: patch.updatedAt,
    projects,
    threads,
    ...(patch.tasks !== undefined ? { tasks: patch.tasks } : {}),
    ...(patch.taskIntents !== undefined ? { taskIntents: patch.taskIntents } : {}),
  };
}

function createImmutableLookup(model: OrchestrationReadModel): ReadModelLookup {
  return {
    getProject: (projectId) => model.projects.find((entry) => entry.id === projectId),
    getThread: (threadId) => model.threads.find((entry) => entry.id === threadId),
    getTasks: () => model.tasks,
    getTaskIntents: () => model.taskIntents,
  };
}

export function createEmptyReadModel(nowIso: string): OrchestrationReadModel {
  return {
    snapshotSequence: 0,
    projects: [],
    threads: [],
    updatedAt: nowIso,
  };
}

export function projectEvent(
  model: OrchestrationReadModel,
  event: OrchestrationEvent,
): Effect.Effect<OrchestrationReadModel, OrchestrationProjectorDecodeError> {
  return reduceOrchestrationEvent(createImmutableLookup(model), event, "full").pipe(
    Effect.map((patch) => applyPatchImmutably(model, patch)),
  );
}

/**
 * Pure lean projector for the command decision read model. Retains only the
 * bounded metadata needed by `decideOrchestrationCommand` and clears heavy
 * transient arrays on archive/delete.
 */
export function projectCommandReadModelEvent(
  model: OrchestrationReadModel,
  event: OrchestrationEvent,
): Effect.Effect<OrchestrationReadModel, OrchestrationProjectorDecodeError> {
  return reduceOrchestrationEvent(createImmutableLookup(model), event, "command").pipe(
    Effect.map((patch) => applyPatchImmutably(model, patch)),
  );
}

export interface CommandReadModelStage {
  snapshotSequence: number;
  updatedAt: string;
  readonly projects: Map<ProjectId, OrchestrationProject>;
  readonly threads: Map<ThreadId, OrchestrationThread>;
  tasks?: OrchestrationReadModel["tasks"];
  taskIntents?: OrchestrationReadModel["taskIntents"];
  readonly lookup: ReadModelLookup;
}

export interface CommandReadModelStore {
  readonly getReadModel: () => OrchestrationReadModel;
  readonly getProject: (projectId: string) => OrchestrationProject | undefined;
  readonly getThread: (threadId: string) => OrchestrationThread | undefined;
  readonly setProject: (project: OrchestrationProject) => void;
  readonly reset: (next: OrchestrationReadModel) => void;
  readonly beginStage: () => CommandReadModelStage;
  readonly stageEvent: (
    stage: CommandReadModelStage,
    event: OrchestrationEvent,
  ) => Effect.Effect<void, OrchestrationProjectorDecodeError>;
  readonly commitStage: (stage: CommandReadModelStage) => void;
}

/**
 * Indexed, staged command read model store for `OrchestrationEngine`.
 *
 * Events inside a write transaction are projected onto a lightweight per-command
 * stage map without mutating the committed read model; on commit, only the
 * touched thread/project slots are replaced in O(1) via Map-indexed backing
 * arrays so per-event projection never clones the full threads/projects arrays.
 */
export function createCommandReadModelStore(
  initial: OrchestrationReadModel,
): CommandReadModelStore {
  let projects: OrchestrationProject[] = [];
  let threads: OrchestrationThread[] = [];
  const projectIndexById = new Map<string, number>();
  const threadIndexById = new Map<string, number>();
  let readModel: OrchestrationReadModel = initial;

  const rebuild = (next: OrchestrationReadModel) => {
    projects = next.projects.slice();
    threads = next.threads.slice();
    projectIndexById.clear();
    for (let index = 0; index < projects.length; index += 1) {
      projectIndexById.set(projects[index]!.id, index);
    }
    threadIndexById.clear();
    for (let index = 0; index < threads.length; index += 1) {
      threadIndexById.set(threads[index]!.id, index);
    }
    readModel = {
      snapshotSequence: next.snapshotSequence,
      projects,
      threads,
      updatedAt: next.updatedAt,
      ...(next.tasks !== undefined ? { tasks: next.tasks } : {}),
      ...(next.taskIntents !== undefined ? { taskIntents: next.taskIntents } : {}),
    };
  };

  rebuild(initial);

  const getProject = (projectId: string): OrchestrationProject | undefined => {
    const index = projectIndexById.get(projectId);
    return index === undefined ? undefined : projects[index];
  };

  const getThread = (threadId: string): OrchestrationThread | undefined => {
    const index = threadIndexById.get(threadId);
    return index === undefined ? undefined : threads[index];
  };

  const upsertProject = (project: OrchestrationProject) => {
    const index = projectIndexById.get(project.id);
    if (index === undefined) {
      projectIndexById.set(project.id, projects.length);
      projects.push(project);
    } else {
      projects[index] = project;
    }
  };

  const upsertThread = (thread: OrchestrationThread) => {
    const index = threadIndexById.get(thread.id);
    if (index === undefined) {
      threadIndexById.set(thread.id, threads.length);
      threads.push(thread);
    } else {
      threads[index] = thread;
    }
  };

  const beginStage = (): CommandReadModelStage => {
    const stagedProjects = new Map<ProjectId, OrchestrationProject>();
    const stagedThreads = new Map<ThreadId, OrchestrationThread>();
    const stage: CommandReadModelStage = {
      snapshotSequence: readModel.snapshotSequence,
      updatedAt: readModel.updatedAt,
      projects: stagedProjects,
      threads: stagedThreads,
      lookup: {
        getProject: (projectId) => stagedProjects.get(projectId) ?? getProject(projectId),
        getThread: (threadId) => stagedThreads.get(threadId) ?? getThread(threadId),
        getTasks: () => (stage.tasks !== undefined ? stage.tasks : readModel.tasks),
        getTaskIntents: () =>
          stage.taskIntents !== undefined ? stage.taskIntents : readModel.taskIntents,
      },
    };
    return stage;
  };

  const stageEvent: CommandReadModelStore["stageEvent"] = (stage, event) =>
    reduceOrchestrationEvent(stage.lookup, event, "command").pipe(
      Effect.map((patch) => {
        stage.snapshotSequence = patch.snapshotSequence;
        stage.updatedAt = patch.updatedAt;
        if (patch.project !== undefined) {
          stage.projects.set(patch.project.id, patch.project);
        }
        if (patch.thread !== undefined) {
          stage.threads.set(patch.thread.id, patch.thread);
        }
        if (patch.tasks !== undefined) {
          stage.tasks = patch.tasks;
        }
        if (patch.taskIntents !== undefined) {
          stage.taskIntents = patch.taskIntents;
        }
      }),
    );

  const commitStage = (stage: CommandReadModelStage) => {
    for (const project of stage.projects.values()) {
      upsertProject(project);
    }
    for (const thread of stage.threads.values()) {
      upsertThread(thread);
    }
    const nextTasks = stage.tasks !== undefined ? stage.tasks : readModel.tasks;
    const nextTaskIntents =
      stage.taskIntents !== undefined ? stage.taskIntents : readModel.taskIntents;
    readModel = {
      snapshotSequence: stage.snapshotSequence,
      projects,
      threads,
      updatedAt: stage.updatedAt,
      ...(nextTasks !== undefined ? { tasks: nextTasks } : {}),
      ...(nextTaskIntents !== undefined ? { taskIntents: nextTaskIntents } : {}),
    };
  };

  return {
    getReadModel: () => readModel,
    getProject,
    getThread,
    setProject: (project) => {
      upsertProject(project);
    },
    reset: rebuild,
    beginStage,
    stageEvent,
    commitStage,
  };
}
