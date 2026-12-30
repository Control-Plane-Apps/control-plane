import { expandedPayloadBytes, hasQuietState } from "../../quietThreads/codec.ts";
import { boardHandoffs, handoffStatus, currentHandoffs, type Handoff } from "../handoffRecovery.ts";
import { readEach } from "../assignmentReceipts.ts";
import { readQuietPage } from "../../quietThreads/store.ts";
import { ServerConfig } from "../../config.ts";
import { QuietThreadState } from "@cp/contracts";
import { makeStatusOwnershipWithOptions, type StatusRecord } from "../statusOwnership.ts";
import { projectRemoteAgent, withStatusPlacements } from "../../agentMachines/statusPlacements.ts";
import {
  AgentSessionImportSource,
  ApprovalRequestId,
  ChatAttachment,
  OrchestrationMessageSource,
  OrchestrationMessageContext,
  CheckpointRef,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  OrchestrationCheckpointFile,
  OrchestrationProposedPlanId,
  OrchestrationReadModel,
  OrchestrationThreadSearchSource,
  OrchestrationShellSnapshot,
  OrchestrationThread,
  OrchestrationThreadDetailSnapshot,
  OrchestrationThreadDetailPage,
  ProjectAssistant,
  ProjectScript,
  ProjectIconOverride,
  TurnId,
  type OrchestrationCheckpointSummary,
  type OrchestrationLatestTurn,
  type OrchestrationMessage,
  type OrchestrationProjectShell,
  type OrchestrationProposedPlan,
  type OrchestrationProject,
  type OrchestrationSession,
  OrchestrationThreadActivity,
  type OrchestrationThreadShell,
  ModelSelection,
  ProjectId,
  ThreadLinkedPullRequest,
  ThreadTitleState,
  ThreadId,
  ThreadPullRequestSnapshot,
  ThreadPullRequestStack,
  type ThreadPullRequestLink,
  withoutSchedulePrompts,
} from "@cp/contracts";
import { noticeExcerpt } from "@cp/shared/noticeExcerpt";
import { legacyLinkedPullRequestOf } from "@cp/shared/threadPullRequests";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";
import type { Fragment } from "effect/unstable/sql/Statement";

import {
  isPersistenceError,
  toPersistenceDecodeError,
  toPersistenceSqlError,
  type ProjectionRepositoryError,
} from "../../persistence/Errors.ts";
import { ProjectionCheckpoint } from "../../persistence/Services/ProjectionCheckpoints.ts";
import { ThreadBackgroundLivenessService } from "../ThreadBackgroundLiveness.ts";
import { ThreadPlanProgressService } from "../ThreadPlanProgress.ts";
import { ProjectionProject } from "../../persistence/Services/ProjectionProjects.ts";
import { ProjectionState } from "../../persistence/Services/ProjectionState.ts";
import { ProjectionThreadActivity } from "../../persistence/Services/ProjectionThreadActivities.ts";
import { ProjectionThreadMessage } from "../../persistence/Services/ProjectionThreadMessages.ts";
import { ProjectionThreadProposedPlan } from "../../persistence/Services/ProjectionThreadProposedPlans.ts";
import { ProjectionThreadPullRequest } from "../../persistence/ProjectionThreadPullRequests.ts";
import { ProjectionThreadSession } from "../../persistence/Services/ProjectionThreadSessions.ts";
import { ProjectionThread } from "../../persistence/Services/ProjectionThreads.ts";
import {
  decodeThreadDetailPageCursor,
  encodeThreadDetailPageCursor,
} from "../threadDetailCursor.ts";
import { makeRequestEdits } from "../../persistence/Layers/ProjectionTurns.ts";
import {
  hasCheckpointedEdit,
  markActivitiesProjected,
  projectActivityPayload,
} from "../ActivityPayloadProjection.ts";
import {
  searchedText,
  shownMessages,
  shownQuestion,
  shownReply,
  withoutMarkLines,
} from "../answerMarks.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "./ProjectionPipeline.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionEventReplayStats,
  type ProjectionFullThreadDiffContext,
  type ProjectionSnapshotCounts,
  type ProjectionThreadCheckpointContext,
  type HandoffReadScope,
  type ProjectionThreadDetailQuery,
  type ProjectionSnapshotQueryShape,
} from "../Services/ProjectionSnapshotQuery.ts";
import { sessionStopReason } from "../sessionStop.ts";
import { listTaskIntents, listTasks } from "../../persistence/ProjectionTasks.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const decodeReadModel = Schema.decodeUnknownEffect(OrchestrationReadModel);
const decodeShellSnapshot = Schema.decodeUnknownEffect(OrchestrationShellSnapshot);
const decodeThread = Schema.decodeUnknownEffect(OrchestrationThread);
const decodeImportedTranscriptsPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      importedTranscripts: Schema.Array(Schema.Unknown),
    }),
  ),
);
const decodeAgentSessionImportSource = Schema.decodeUnknownOption(AgentSessionImportSource);
// Keep detail reads consistent with the in-memory projector's retained
// activity window. Applying the limit in SQL avoids decoding an unbounded
// payload_json set before the projector can enforce that invariant.
const THREAD_DETAIL_ACTIVITY_LIMIT = 500;
// Threads whose handoff markers stay in memory; each entry is a few small rows.
const HANDOFF_MARKER_CACHE_THREADS = 2000;
// Snapshot payloads are decoded and projected in bounded batches well below
// SQLite's parameter limit while minimizing sequential IN(...) round-trips.
const THREAD_DETAIL_ACTIVITY_PAYLOAD_BATCH_SIZE = 250;
// SQLite trim defaults to spaces. Match the whitespace removed by String.trim.
const MESSAGE_TRIM_WHITESPACE =
  "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
const ProjectionProjectDbRowSchema = ProjectionProject.mapFields(
  Struct.assign({
    defaultModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
    autoPull: Schema.Number,
    projectIcon: Schema.NullOr(Schema.fromJsonString(ProjectIconOverride)),
    assistant: Schema.NullOr(Schema.fromJsonString(ProjectAssistant)),
    scripts: Schema.fromJsonString(Schema.Array(ProjectScript)),
  }),
);
const ProjectionProjectRepositoryDbRowSchema = ProjectionProject.mapFields(
  Struct.pick(["projectId", "title", "workspaceRoot", "deletedAt"]),
);
const ProjectionThreadMessageDbRowSchema = ProjectionThreadMessage.mapFields(
  Struct.assign({
    isStreaming: Schema.Number,
    attachments: Schema.NullOr(Schema.fromJsonString(Schema.Array(ChatAttachment))),
    context: Schema.NullOr(Schema.fromJsonString(OrchestrationMessageContext)),
    source: Schema.NullOr(Schema.fromJsonString(OrchestrationMessageSource)),
  }),
);
const ProjectionTurnStartMessageDbRowSchema = ProjectionThreadMessageDbRowSchema.mapFields(
  Struct.assign({
    hasOtherUserMessages: Schema.Number,
    handoffTranscript: Schema.NullOr(Schema.String),
  }),
);
const ProjectionThreadProposedPlanDbRowSchema = ProjectionThreadProposedPlan;
const ProjectionCommandThreadProposedPlanDbRowSchema = Schema.Struct({
  planId: ProjectionThreadProposedPlan.fields.planId,
  threadId: ProjectionThreadProposedPlan.fields.threadId,
  turnId: ProjectionThreadProposedPlan.fields.turnId,
  implementedAt: ProjectionThreadProposedPlan.fields.implementedAt,
  implementationThreadId: ProjectionThreadProposedPlan.fields.implementationThreadId,
  createdAt: ProjectionThreadProposedPlan.fields.createdAt,
  updatedAt: ProjectionThreadProposedPlan.fields.updatedAt,
});
const ProjectionThreadPullRequestDbRowSchema = ProjectionThreadPullRequest.mapFields(
  Struct.assign({
    snapshot: Schema.NullOr(Schema.fromJsonString(ThreadPullRequestSnapshot)),
    stack: Schema.NullOr(Schema.fromJsonString(ThreadPullRequestStack)),
  }),
);
const ProjectionThreadDbRowSchema = ProjectionThread.mapFields(
  Struct.assign({
    quietThread: Schema.optional(Schema.NullOr(Schema.fromJsonString(QuietThreadState))),
    modelSelection: Schema.fromJsonString(ModelSelection),
    titleState: Schema.NullOr(Schema.fromJsonString(ThreadTitleState)),
    linkedPullRequest: Schema.NullOr(Schema.fromJsonString(ThreadLinkedPullRequest)),
    branchPullRequest: Schema.NullOr(Schema.fromJsonString(ThreadLinkedPullRequest)),
  }),
);
const ProjectionThreadActivityDbRowSchema = ProjectionThreadActivity.mapFields(
  Struct.assign({
    payload: Schema.fromJsonString(Schema.Unknown),
    sequence: Schema.NullOr(NonNegativeInt),
  }),
);
const ProjectionThreadActivityIdRowSchema = Schema.Struct({
  activityId: ProjectionThreadActivity.fields.activityId,
});
const ProjectionThreadSessionDbRowSchema = ProjectionThreadSession;
const ProjectionThreadRuntimeContextDbRowSchema = Schema.Struct({
  titleState: Schema.NullOr(Schema.fromJsonString(ThreadTitleState)),
  id: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  session: Schema.NullOr(ProjectionThreadSessionDbRowSchema),
});
const ProjectionCheckpointDbRowSchema = ProjectionCheckpoint.mapFields(
  Struct.assign({
    files: Schema.fromJsonString(Schema.Array(OrchestrationCheckpointFile)),
  }),
);
const ProjectionLatestTurnDbRowSchema = Schema.Struct({
  threadId: ProjectionThread.fields.threadId,
  turnId: TurnId,
  state: Schema.String,
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  assistantMessageId: Schema.NullOr(MessageId),
  sourceProposedPlanThreadId: Schema.NullOr(ThreadId),
  sourceProposedPlanId: Schema.NullOr(OrchestrationProposedPlanId),
  quiet: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  replyTo: Schema.NullOr(ThreadId),
});
// SQLite counts Unicode code points for substr. Fetch one extra to detect clipping.
const NOTICE_SOURCE_LIMIT = 8192;
const ShellLatestTurnRow = ProjectionLatestTurnDbRowSchema.mapFields(
  Struct.assign({ noticeSource: Schema.NullOr(Schema.String) }),
);

const ProjectionStateDbRowSchema = ProjectionState;
const ProjectionCountsRowSchema = Schema.Struct({
  projectCount: Schema.Number,
  threadCount: Schema.Number,
});
const EventReplayStatsInput = Schema.Struct({
  fromSequenceExclusive: NonNegativeInt,
  toSequenceInclusive: NonNegativeInt,
});
const EventReplayStatsRowSchema = Schema.Struct({
  eventCount: Schema.Number,
  payloadBytes: Schema.Number,
});
const ActiveThreadRowsRequest = Schema.Struct({
  unsettledOnly: Schema.Boolean,
  projectId: Schema.optional(ProjectId),
  threadIds: Schema.optional(Schema.Array(ThreadId)),
  withoutSettled: Schema.optional(Schema.Boolean),
});
const ProjectionThreadSearchRequest = Schema.Struct({
  pattern: Schema.String,
  limit: Schema.Int,
});
const ProjectionThreadSearchRow = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  source: OrchestrationThreadSearchSource,
  matchText: Schema.String,
  messageId: Schema.String,
  messageCreatedAt: Schema.NullOr(IsoDateTime),
});
const WorkspaceRootLookupInput = Schema.Struct({
  workspaceRoot: Schema.String,
});
const ProjectIdLookupInput = Schema.Struct({
  projectId: ProjectId,
});
const ProjectionImportedAgentSessionSourcesRowSchema = Schema.Struct({
  threadId: ThreadId,
  runtimePayload: Schema.Unknown,
});
const ThreadIdLookupInput = Schema.Struct({
  threadId: ThreadId,
});
const TurnStartMessageLookupInput = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
});
const ThreadActivityKindsLookupInput = Schema.Struct({
  threadId: ThreadId,
  activityKinds: Schema.Array(Schema.String),
});
const ThreadActivityIdsLookupInput = Schema.Struct({
  activityIds: Schema.Array(ProjectionThreadActivity.fields.activityId),
});
// Windowed reads order turns by the stable keyset (anchor, turn key), where
// anchor is requested_at and turn key is
// COALESCE(turn_id, ''). Both are event-derived, so cursors survive the
// revert projector's row-id rewrite and full projection rebuilds.
const ThreadTurnWindowLookupInput = Schema.Struct({
  threadId: ThreadId,
  // Exclusive keyset upper bound. Sentinels "~"/"" mean unbounded ("~" sorts
  // after every ISO timestamp).
  beforeAnchorAt: Schema.String,
  beforeTurnKey: Schema.String,
  userTurnLimit: Schema.Number,
  maxRawTurns: Schema.Number,
});
const ProjectionTurnWindowRowSchema = Schema.Struct({
  // The turn's timeline anchor, used to bound rows that have no turn linkage
  // (user messages and turnless activities) to the same page window.
  anchorAt: Schema.String,
  turnKey: Schema.String,
  requestId: Schema.NullOr(MessageId),
  state: Schema.Literals(["pending", "running", "completed", "interrupted", "error"]),
});
const ThreadTurnRangeLookupInput = Schema.Struct({
  threadId: ThreadId,
  // Turn-linked rows are bounded by the keyset range [min, before) over
  // (anchor, turn key); turnless rows by the matching [minAnchorAt,
  // beforeAnchorAt) time range. Unbounded ends use sentinels: "" for the
  // lower bound, "~" (sorts after ISO dates) for the upper bound.
  minAnchorAt: Schema.String,
  minTurnKey: Schema.String,
  beforeAnchorAt: Schema.String,
  beforeTurnKey: Schema.String,
});
const ProjectionProjectLookupRowSchema = ProjectionProjectDbRowSchema;
const ProjectionThreadIdLookupRowSchema = Schema.Struct({
  threadId: ThreadId,
});
const ProjectionThreadCheckpointContextThreadRowSchema = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  workspaceRoot: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
});
const FullThreadDiffContextLookupInput = Schema.Struct({
  threadId: ThreadId,
  checkpointTurnCount: NonNegativeInt,
});
const ProjectionFullThreadDiffContextRowSchema = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  workspaceRoot: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  latestCheckpointTurnCount: Schema.NullOr(NonNegativeInt),
  toCheckpointRef: Schema.NullOr(CheckpointRef),
});

const REQUIRED_SNAPSHOT_PROJECTORS = [
  ORCHESTRATION_PROJECTOR_NAMES.projects,
  ORCHESTRATION_PROJECTOR_NAMES.threads,
  ORCHESTRATION_PROJECTOR_NAMES.threadMessages,
  ORCHESTRATION_PROJECTOR_NAMES.threadProposedPlans,
  ORCHESTRATION_PROJECTOR_NAMES.threadActivities,
  ORCHESTRATION_PROJECTOR_NAMES.threadSessions,
  ORCHESTRATION_PROJECTOR_NAMES.checkpoints,
  ORCHESTRATION_PROJECTOR_NAMES.tasks,
] as const;

function maxIso(left: string | null, right: string): string {
  if (left === null) {
    return right;
  }
  return left > right ? left : right;
}

function escapeLikePattern(value: string): string {
  return value.replaceAll("!", "!!").replaceAll("%", "!%").replaceAll("_", "!_");
}

function foldAsciiCase(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase());
}

function buildSearchSnippet(text: string, query: string): string {
  const normalizedText = text.replace(/\s+/g, " ").trim();
  if (normalizedText.length <= 240) {
    return normalizedText;
  }

  const normalizedQuery = foldAsciiCase(query.replace(/\s+/g, " ").trim());
  const matchIndex = foldAsciiCase(normalizedText).indexOf(normalizedQuery);
  const bodyLength = 236;
  const idealStart = Math.max(0, matchIndex - 72);
  const start = Math.min(idealStart, normalizedText.length - bodyLength);
  const end = Math.min(normalizedText.length, start + bodyLength);
  return `${start > 0 ? "…" : ""}${normalizedText.slice(start, end)}${
    end < normalizedText.length ? "…" : ""
  }`;
}

function computeSnapshotSequence(
  stateRows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionStateDbRowSchema>>,
): number {
  if (stateRows.length === 0) {
    return 0;
  }
  const sequenceByProjector = new Map(
    stateRows.map((row) => [row.projector, row.lastAppliedSequence] as const),
  );

  let minSequence = Number.POSITIVE_INFINITY;
  for (const projector of REQUIRED_SNAPSHOT_PROJECTORS) {
    const sequence = sequenceByProjector.get(projector);
    if (sequence === undefined) {
      return 0;
    }
    if (sequence < minSequence) {
      minSequence = sequence;
    }
  }

  return Number.isFinite(minSequence) ? minSequence : 0;
}

function mapLatestTurn(
  row: Schema.Schema.Type<typeof ProjectionLatestTurnDbRowSchema>,
): OrchestrationLatestTurn {
  return {
    turnId: row.turnId,
    state:
      row.state === "error"
        ? "error"
        : row.state === "interrupted"
          ? "interrupted"
          : row.state === "completed"
            ? "completed"
            : "running",
    requestedAt: row.requestedAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    assistantMessageId: row.assistantMessageId,
    ...(row.sourceProposedPlanThreadId !== null && row.sourceProposedPlanId !== null
      ? {
          sourceProposedPlan: {
            threadId: row.sourceProposedPlanThreadId,
            planId: row.sourceProposedPlanId,
          },
        }
      : {}),
    ...(row.quiet == null ? {} : { quiet: row.quiet === 1 }),
    ...(row.replyTo ? { replyTo: row.replyTo } : {}),
  };
}

function mapTitleRegeneration(row: Schema.Schema.Type<typeof ProjectionThreadDbRowSchema>) {
  return row.titleRegenerationRequestId != null && row.titleRegenerationStartedAt != null
    ? {
        requestId: row.titleRegenerationRequestId,
        startedAt: row.titleRegenerationStartedAt,
      }
    : null;
}

function mapSessionRow(
  row: Schema.Schema.Type<typeof ProjectionThreadSessionDbRowSchema>,
): OrchestrationSession {
  return {
    threadId: row.threadId,
    status: row.status,
    providerName: row.providerName,
    ...(row.providerInstanceId !== null ? { providerInstanceId: row.providerInstanceId } : {}),
    runtimeMode: row.runtimeMode,
    activeTurnId: row.activeTurnId,
    lastError: row.lastError,
    updatedAt: row.updatedAt,
  };
}

function mapProjectShellRow(
  row: Schema.Schema.Type<typeof ProjectionProjectDbRowSchema>,
  repositoryIdentity: OrchestrationProject["repositoryIdentity"],
  {
    placements,
    handoffs,
  }: {
    placements: ReadonlyMap<string, readonly StatusRecord[]>;
    handoffs: ReadonlyMap<string, readonly Handoff[]>;
  },
): OrchestrationProjectShell {
  const statusAgents = placements
    .get(row.projectId)
    ?.filter((record) => record.statusOwnerId)
    .map(projectRemoteAgent);
  const remoteAgents = row.assistant
    ? placements.get(row.projectId)?.map(projectRemoteAgent)
    : undefined;
  return {
    id: row.projectId,
    title: row.title,
    workspaceRoot: row.workspaceRoot,
    repositoryIdentity,
    defaultModelSelection: row.defaultModelSelection,
    defaultThreadEnvMode: row.defaultThreadEnvMode,
    autoPull: row.autoPull === 1,
    faviconPath: row.faviconPath ?? null,
    projectIcon: row.projectIcon ?? null,
    mark: row.mark ?? null,
    orderKey: row.orderKey ?? null,
    // Omitted for workspaces so they stay off the wire. Schedule prompts
    // never ride the shell; `schedules.status` returns them.
    ...(row.assistant
      ? {
          ...(remoteAgents?.length ? { remoteAgents } : {}),
          assistant: {
            ...withoutSchedulePrompts(row.assistant),
            ...(row.assistant.statuses
              ? {
                  statuses: row.assistant.statuses.map((status) => {
                    // Keep authored detail and omit absent keys from the MCP response.
                    const { detail: _handoffDetail, ...projected } = handoffStatus(
                      status,
                      handoffs.get(row.projectId) ?? [],
                    );
                    return withStatusPlacements(
                      status.detail ? { ...projected, detail: status.detail } : projected,
                      statusAgents ?? [],
                    );
                  }),
                }
              : {}),
          },
        }
      : {}),
    scripts: row.scripts,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapProposedPlanRow(
  row: Schema.Schema.Type<typeof ProjectionThreadProposedPlanDbRowSchema>,
): OrchestrationProposedPlan {
  return {
    id: row.planId,
    turnId: row.turnId,
    planMarkdown: row.planMarkdown,
    implementedAt: row.implementedAt,
    implementationThreadId: row.implementationThreadId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapCommandProposedPlanRow(
  row: Schema.Schema.Type<typeof ProjectionCommandThreadProposedPlanDbRowSchema>,
): OrchestrationProposedPlan {
  return {
    id: row.planId,
    turnId: row.turnId,
    planMarkdown: "",
    implementedAt: row.implementedAt,
    implementationThreadId: row.implementationThreadId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapPullRequestRow(
  row: Schema.Schema.Type<typeof ProjectionThreadPullRequestDbRowSchema>,
): ThreadPullRequestLink {
  return {
    host: row.host,
    repository: row.repository,
    number: row.number,
    url: row.url,
    source: row.source,
    linkedAt: row.linkedAt,
    snapshot: row.snapshot,
    stack: row.stack,
  };
}

function groupPullRequestRowsByThread(
  rows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionThreadPullRequestDbRowSchema>>,
): Map<string, Array<ThreadPullRequestLink>> {
  const byThread = new Map<string, Array<ThreadPullRequestLink>>();
  for (const row of rows) {
    const links = byThread.get(row.threadId) ?? [];
    links.push(mapPullRequestRow(row));
    byThread.set(row.threadId, links);
  }
  return byThread;
}

/**
 * The link array plus the legacy single-link field derived from it, so clients
 * from before `pullRequests` keep seeing the thread's current pull request.
 */
function mapThreadPullRequests(
  pullRequests: ReadonlyArray<ThreadPullRequestLink>,
  projectId: ProjectId,
  identity?: OrchestrationProject["repositoryIdentity"],
): Pick<OrchestrationThread, "pullRequests" | "linkedPullRequest"> {
  const linkedPullRequest = legacyLinkedPullRequestOf(pullRequests, projectId, identity);
  return {
    pullRequests,
    ...(linkedPullRequest === null ? {} : { linkedPullRequest }),
  };
}

function mapThreadActivityRow(
  row: Schema.Schema.Type<typeof ProjectionThreadActivityDbRowSchema>,
): OrchestrationThreadActivity {
  return {
    id: row.activityId,
    tone: row.tone,
    kind: row.kind,
    summary: row.summary,
    payload: row.payload,
    turnId: row.turnId,
    createdAt: row.createdAt,
    ...(row.sequence !== null ? { sequence: row.sequence } : {}),
  };
}

function toPersistenceSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): ProjectionRepositoryError =>
    Schema.isSchemaError(cause)
      ? toPersistenceDecodeError(decodeOperation)(cause)
      : toPersistenceSqlError(sqlOperation)(cause);
}

/**
 * Which of `turnIds` an agent's quiet message started, and whether the user steered them.
 * CROSS JOIN fixes the order: the page first, then one exact lookup per turn and message.
 * With plain joins SQLite pairs every user message in the thread with every turn, which
 * blocked the server for seconds on long coordinator threads.
 */
export const quietTurnRows = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  turnIds: ReadonlyArray<string>,
) => sql<{ turnId: string; direct: number }>`
  SELECT t.turn_id AS turnId, t.turn_id IN (
    SELECT steer.turn_id FROM projection_thread_activities steer
    WHERE steer.thread_id=${threadId} AND steer.turn_id IS NOT NULL
      AND steer.kind='provider.user-steer.accepted'
  ) AS direct FROM json_each(${encodeJson(turnIds)}) page
  CROSS JOIN projection_turns t ON t.thread_id=${threadId} AND t.turn_id=page.value
  CROSS JOIN projection_thread_messages m ON m.thread_id=t.thread_id AND m.message_id=t.pending_message_id
  WHERE m.role='user' AND json_extract(m.source_json,'$.kind')='agent'
    AND json_extract(m.source_json,'$.quietOrigin')=1
    AND json_extract(m.source_json,'$.scheduleId') IS NULL
`;

const makeProjectionSnapshotQuery = Effect.gen(function* () {
  const dbPath = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig))?.dbPath;
  // Read-path status snapshots cache peer identity + manager proof with short
  // TTLs and a tight synchronous cap so slow/offline peers cannot stall shell
  // snapshots. Write paths (`OrchestrationEngine`) still use fresh uncached checks.
  const placements = yield* makeStatusOwnershipWithOptions({
    positiveCacheTtl: Duration.seconds(30),
    negativeCacheTtl: Duration.seconds(10),
    syncTimeout: Duration.millis(250),
  });
  const sql = yield* SqlClient.SqlClient;
  const placementsFor = (
    rows: readonly Schema.Schema.Type<typeof ProjectionProjectDbRowSchema>[],
  ) =>
    Effect.gen(function* () {
      const records = rows.some((row) => row.assistant)
        ? yield* placements(rows).pipe(Effect.orElseSucceed(() => [] as StatusRecord[]))
        : [];
      const boards = rows.flatMap((row) => {
        const needs = boardHandoffs(row.assistant?.statuses ?? []);
        return needs ? [{ projectId: row.projectId, needs }] : [];
      });
      const phases = boards.length
        ? (yield* readEach(sql, boards, (board) =>
            currentHandoffs(sql, records, board.projectId, board.needs).pipe(
              Effect.orElseSucceed(() => [] as Handoff[]),
            ),
          )).flat()
        : [];
      return {
        placements: Map.groupBy(records, (record) => record.homeProjectId),
        handoffs: Map.groupBy(phases, (row) => row.project),
      };
    });
  const threadBackgroundLiveness = yield* ThreadBackgroundLivenessService;
  const threadPlanProgress = yield* ThreadPlanProgressService;
  const requestEdits = makeRequestEdits(sql);
  const repositoryIdentityResolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const formattedNotices = new Map<ThreadId, { source: string; text: string }>();
  function shellNotice(
    turn: typeof ShellLatestTurnRow.Type | undefined,
    thread: typeof ProjectionThreadDbRowSchema.Type,
  ): Pick<OrchestrationThreadShell, "noticePreview"> {
    if (!turn?.noticeSource || turn.turnId !== thread.latestTurnId) return {};
    const source = turn.noticeSource;
    const cached = formattedNotices.get(thread.threadId);
    let text: string;
    if (cached?.source === source) {
      text = cached.text;
    } else {
      const clipped =
        source.length > NOTICE_SOURCE_LIMIT &&
        (!/[\uD800-\uDBFF]/.test(source) || Array.from(source).length > NOTICE_SOURCE_LIMIT);
      text = noticeExcerpt(withoutMarkLines(source, clipped), clipped);
      // Validate the raw prefix even for the same turn/message ID: a projection
      // may replace the text of a request or a finalized reply.
      if (!cached && formattedNotices.size >= 128)
        formattedNotices.delete(formattedNotices.keys().next().value!);
      formattedNotices.set(thread.threadId, { source, text });
    }
    if (!text) return {};
    const kind =
      thread.pendingApprovalCount > 0
        ? "approval"
        : thread.pendingUserInputCount > 0
          ? "input"
          : "completion";
    return { noticePreview: { turnId: turn.turnId, kind, text } };
  }

  const repositoryIdentityResolutionConcurrency = 4;
  const resolveRepositoryIdentitiesForProjects = Effect.fn(
    "ProjectionSnapshotQuery.resolveRepositoryIdentitiesForProjects",
  )(function* (
    projectRows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionProjectRepositoryDbRowSchema>>,
    options?: {
      readonly includeDeleted?: boolean;
    },
  ) {
    const filteredProjectRows =
      options?.includeDeleted === true
        ? projectRows
        : projectRows.filter((row) => row.deletedAt === null);
    const uniqueWorkspaceRoots = [...new Set(filteredProjectRows.map((row) => row.workspaceRoot))];
    const repositoryIdentityByWorkspaceRoot = new Map(
      yield* Effect.forEach(
        uniqueWorkspaceRoots,
        (workspaceRoot) =>
          repositoryIdentityResolver
            .resolve(workspaceRoot)
            .pipe(Effect.map((identity) => [workspaceRoot, identity] as const)),
        { concurrency: repositoryIdentityResolutionConcurrency },
      ),
    );

    return new Map(
      filteredProjectRows.map((row) => [
        row.projectId,
        repositoryIdentityByWorkspaceRoot.get(row.workspaceRoot) ?? null,
      ]),
    );
  });

  const listProjectRows = SqlSchema.findAll({
    Request: Schema.UndefinedOr(
      Schema.Struct({
        activeOnly: Schema.Boolean,
        projectIds: Schema.optional(Schema.Array(ProjectId)),
      }),
    ),
    Result: ProjectionProjectDbRowSchema,
    execute: (filter) =>
      sql`
        SELECT
          project_id AS "projectId",
          title,
          workspace_root AS "workspaceRoot",
          default_model_selection_json AS "defaultModelSelection",
          default_thread_env_mode AS "defaultThreadEnvMode",
          auto_pull AS "autoPull",
          favicon_path AS "faviconPath",
          project_icon_json AS "projectIcon",
          project_mark AS mark,
          order_key AS "orderKey",
          assistant_json AS "assistant",
          scripts_json AS "scripts",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        WHERE ${filter?.activeOnly === true ? sql`deleted_at IS NULL` : sql`1 = 1`}
          AND ${filter?.projectIds === undefined ? sql`1 = 1` : sql.in("project_id", filter.projectIds)}
        ORDER BY created_at ASC, project_id ASC
      `,
  });

  const listActiveProjectRepositoryRows = SqlSchema.findAll({
    Request: Schema.Struct({ projectIds: Schema.optional(Schema.Array(ProjectId)) }),
    Result: ProjectionProjectRepositoryDbRowSchema,
    execute: ({ projectIds }) =>
      sql`
        SELECT
          project_id AS "projectId",
          title,
          workspace_root AS "workspaceRoot",
          deleted_at AS "deletedAt"
        FROM projection_projects
        WHERE deleted_at IS NULL
          AND ${projectIds === undefined ? sql`1 = 1` : sql.in("project_id", projectIds)}
        ORDER BY created_at ASC, project_id ASC
      `,
  });

  const listThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          title_state_json AS "titleState",
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          linked_pull_request_json AS "linkedPullRequest",
          branch_pull_request_json AS "branchPullRequest",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          quiet_thread_json AS "quietThread",
          settled_override AS "settledOverride",
          settled_at AS "settledAt",
          unsettled_at AS "unsettledAt",
          snoozed_until AS "snoozedUntil",
          snoozed_at AS "snoozedAt",
          pinned_at AS "pinnedAt",
          created_by_thread_id AS "createdByThreadId",
          pin_order_key AS "pinOrderKey",
          active_order_key AS "activeOrderKey",
          title_regeneration_request_id AS "titleRegenerationRequestId",
          title_regeneration_started_at AS "titleRegenerationStartedAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          deleted_at AS "deletedAt"
        FROM projection_threads
        ORDER BY created_at ASC, thread_id ASC
      `,
  });

  // Background sweeps skip settled threads, the same check PR discovery makes.
  const unsettledThreadsFilter = (unsettledOnly: boolean) =>
    unsettledOnly
      ? sql`AND threads.settled_at IS NULL AND threads.settled_override IS NOT 'settled'`
      : sql``;

  const activeThreadRowsFilter = ({
    unsettledOnly,
    projectId,
    threadIds,
    withoutSettled,
  }: typeof ActiveThreadRowsRequest.Encoded) =>
    sql`${unsettledThreadsFilter(unsettledOnly)}
      ${projectId === undefined ? sql`` : sql`AND threads.project_id = ${projectId}`}
      ${threadIds === undefined ? sql`` : sql`AND threads.thread_id IN ${sql.in(threadIds)}`}
      ${withoutSettled ? sql`AND threads.settled_at IS NULL` : sql``}`;

  const listDeletedWorktreeRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({
      id: ThreadId,
      projectId: ProjectId,
      branch: Schema.String,
      worktreePath: Schema.String,
      workspaceRoot: Schema.String,
      deletedAt: IsoDateTime,
    }),
    execute: () => sql`
      SELECT t.thread_id AS "id", t.project_id AS "projectId", t.branch,
        t.worktree_path AS "worktreePath", p.workspace_root AS "workspaceRoot",
        t.deleted_at AS "deletedAt"
      FROM projection_threads t
      JOIN projection_projects p ON p.project_id = t.project_id
      WHERE t.deleted_at IS NOT NULL AND t.worktree_path IS NOT NULL AND t.branch IS NOT NULL
      ORDER BY t.deleted_at DESC, t.thread_id ASC
    `,
  });
  const getDeletedWorktreeThreads: ProjectionSnapshotQueryShape["getDeletedWorktreeThreads"] = () =>
    listDeletedWorktreeRows(undefined).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getDeletedWorktreeThreads:query",
          "ProjectionSnapshotQuery.getDeletedWorktreeThreads:decodeRows",
        ),
      ),
    );

  const listArchivedThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          title_state_json AS "titleState",
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          linked_pull_request_json AS "linkedPullRequest",
          branch_pull_request_json AS "branchPullRequest",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          quiet_thread_json AS "quietThread",
          settled_override AS "settledOverride",
          settled_at AS "settledAt",
          unsettled_at AS "unsettledAt",
          snoozed_until AS "snoozedUntil",
          snoozed_at AS "snoozedAt",
          pinned_at AS "pinnedAt",
          created_by_thread_id AS "createdByThreadId",
          pin_order_key AS "pinOrderKey",
          active_order_key AS "activeOrderKey",
          title_regeneration_request_id AS "titleRegenerationRequestId",
          title_regeneration_started_at AS "titleRegenerationStartedAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NOT NULL
        ORDER BY project_id ASC, archived_at DESC, thread_id DESC
      `,
  });

  const listThreadMessageRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: () =>
      sql`
        SELECT
          message_id AS "messageId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          attachments_json AS "attachments",
          context_json AS "context",
          source_json AS "source",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_messages
        ORDER BY thread_id ASC, created_at ASC, message_id ASC
      `,
  });

  const listThreadProposedPlanRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: () =>
      sql`
        SELECT
          plan_id AS "planId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          plan_markdown AS "planMarkdown",
          implemented_at AS "implementedAt",
          implementation_thread_id AS "implementationThreadId",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_proposed_plans
        ORDER BY thread_id ASC, created_at ASC, plan_id ASC
      `,
  });

  const listCommandThreadProposedPlanRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionCommandThreadProposedPlanDbRowSchema,
    execute: () =>
      sql`
        SELECT
          plans.plan_id AS "planId",
          plans.thread_id AS "threadId",
          plans.turn_id AS "turnId",
          plans.implemented_at AS "implementedAt",
          plans.implementation_thread_id AS "implementationThreadId",
          plans.created_at AS "createdAt",
          plans.updated_at AS "updatedAt"
        FROM projection_thread_proposed_plans AS plans
        INNER JOIN projection_threads AS threads
          ON threads.thread_id = plans.thread_id
        WHERE threads.deleted_at IS NULL
        ORDER BY plans.thread_id ASC, plans.created_at ASC, plans.plan_id ASC
      `,
  });

  const listThreadPullRequestRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadPullRequestDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          host,
          repository,
          number,
          url,
          source,
          linked_at AS "linkedAt",
          snapshot_json AS "snapshot",
          stack_json AS "stack"
        FROM projection_thread_pull_requests
        ORDER BY thread_id ASC, linked_at ASC, number ASC
      `,
  });

  const listActiveThreadPullRequestRows = SqlSchema.findAll({
    Request: ActiveThreadRowsRequest,
    Result: ProjectionThreadPullRequestDbRowSchema,
    execute: (request) =>
      sql`
        SELECT
          links.thread_id AS "threadId",
          links.host,
          links.repository,
          links.number,
          links.url,
          links.source,
          links.linked_at AS "linkedAt",
          links.snapshot_json AS "snapshot",
          links.stack_json AS "stack"
        FROM projection_thread_pull_requests links
        INNER JOIN projection_threads threads
          ON threads.thread_id = links.thread_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
          ${activeThreadRowsFilter(request)}
        ORDER BY links.thread_id ASC, links.linked_at ASC, links.number ASC
      `,
  });

  const listArchivedThreadPullRequestRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadPullRequestDbRowSchema,
    execute: () =>
      sql`
        SELECT
          links.thread_id AS "threadId",
          links.host,
          links.repository,
          links.number,
          links.url,
          links.source,
          links.linked_at AS "linkedAt",
          links.snapshot_json AS "snapshot",
          links.stack_json AS "stack"
        FROM projection_thread_pull_requests links
        INNER JOIN projection_threads threads
          ON threads.thread_id = links.thread_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NOT NULL
        ORDER BY links.thread_id ASC, links.linked_at ASC, links.number ASC
      `,
  });

  const listThreadActivityRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: () =>
      sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        ORDER BY
          thread_id ASC,
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `,
  });

  const listThreadSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          status,
          provider_name AS "providerName",
          provider_instance_id AS "providerInstanceId",
          provider_session_id AS "providerSessionId",
          provider_thread_id AS "providerThreadId",
          runtime_mode AS "runtimeMode",
          active_turn_id AS "activeTurnId",
          last_error AS "lastError",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        ORDER BY thread_id ASC
      `,
  });

  const listArchivedThreadSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: () =>
      sql`
        SELECT
          sessions.thread_id AS "threadId",
          sessions.status,
          sessions.provider_name AS "providerName",
          sessions.provider_instance_id AS "providerInstanceId",
          sessions.provider_session_id AS "providerSessionId",
          sessions.provider_thread_id AS "providerThreadId",
          sessions.runtime_mode AS "runtimeMode",
          sessions.active_turn_id AS "activeTurnId",
          sessions.last_error AS "lastError",
          sessions.updated_at AS "updatedAt"
        FROM projection_thread_sessions sessions
        INNER JOIN projection_threads threads
          ON threads.thread_id = sessions.thread_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NOT NULL
        ORDER BY sessions.thread_id ASC
      `,
  });

  const listCheckpointRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionCheckpointDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_status AS "status",
          checkpoint_files_json AS "files",
          assistant_message_id AS "assistantMessageId",
          completed_at AS "completedAt"
        FROM projection_turns
        WHERE checkpoint_turn_count IS NOT NULL
        ORDER BY thread_id ASC, checkpoint_turn_count ASC
      `,
  });

  const listLatestTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: () =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId",
          json_extract(pm.source_json, '$.replyTo') AS "replyTo"
        FROM projection_threads threads
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        LEFT JOIN projection_thread_messages pm ON pm.message_id = turns.pending_message_id
        WHERE threads.latest_turn_id IS NOT NULL
        ORDER BY turns.thread_id ASC
      `,
  });

  // SQLite evaluates only the selected CASE arm. Ordinary threads and turns without a notice
  // do not read assistant messages or request payloads. Both shell paths use this
  // expression in their existing latest-turn query.
  const staleInputFailure = (payload: Fragment) => sql`(
    lower(json_extract(${payload}, '$.detail')) LIKE '%stale pending user-input request%' OR
    lower(json_extract(${payload}, '$.detail')) LIKE '%unknown pending user-input request%' OR
    lower(json_extract(${payload}, '$.detail')) LIKE '%unknown pending user input request%' OR
    lower(json_extract(${payload}, '$.detail')) LIKE '%unknown pending codex user input request%'
  )`;
  // NULL for ordinary turns, false for an automated request steered by a user.
  // A hidden progress check counts as routine too: no unread, no completion notice.
  const agentTurn = sql`CASE WHEN coordinator.project_id IS NOT NULL AND EXISTS (SELECT 1 FROM projection_thread_messages request
        WHERE request.thread_id = turns.thread_id AND request.message_id = turns.pending_message_id
          AND request.role = 'user' AND json_extract(request.source_json, '$.kind') = 'agent'
          AND (json_extract(request.source_json, '$.quietOrigin')=1
            OR json_extract(request.source_json, '$.hidden')=1)
          AND json_extract(request.source_json, '$.scheduleId') IS NULL)
      THEN NOT EXISTS (SELECT 1 FROM projection_thread_activities steer
        WHERE steer.thread_id=turns.thread_id AND steer.turn_id=turns.turn_id
          AND steer.kind='provider.user-steer.accepted') END`;
  const noticeSourceColumn = () => sql`CASE
      WHEN coordinator.project_id IS NULL THEN NULL
      WHEN threads.pending_approval_count > 0 THEN (
        SELECT CASE WHEN json_type(a.payload_json, '$.detail') = 'text'
          THEN substr(json_extract(a.payload_json, '$.detail'), 1, ${NOTICE_SOURCE_LIMIT + 1}) END
        FROM projection_thread_activities a
        JOIN projection_pending_approvals p ON p.request_id = json_extract(a.payload_json, '$.requestId')
          AND p.thread_id = a.thread_id AND p.turn_id = a.turn_id AND p.status = 'pending'
        WHERE a.thread_id = threads.thread_id AND a.turn_id = turns.turn_id AND a.kind = 'approval.requested'
        ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1
      )
      WHEN threads.pending_user_input_count > 0 THEN (
        SELECT (
          SELECT substr(json_extract(q.value, '$.question'), 1, ${NOTICE_SOURCE_LIMIT + 1})
          FROM json_each(a.payload_json, '$.questions') q
          WHERE json_type(a.payload_json, '$.questions') = 'array' AND q.type = 'object'
            AND json_type(q.value, '$.question') = 'text' AND trim(json_extract(q.value, '$.question')) != ''
          ORDER BY q.key LIMIT 1
        )
        FROM projection_thread_activities a INDEXED BY idx_projection_thread_activities_thread_created
        WHERE a.thread_id = threads.thread_id AND a.turn_id = turns.turn_id AND a.kind = 'user-input.requested'
          AND json_extract(a.payload_json, '$.requestId') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM projection_thread_activities later INDEXED BY idx_projection_thread_activities_thread_created
            WHERE later.thread_id = a.thread_id AND later.created_at >= a.created_at
              AND (later.created_at, later.activity_id) > (a.created_at, a.activity_id)
              AND json_extract(later.payload_json, '$.requestId') = json_extract(a.payload_json, '$.requestId')
              AND (later.kind = 'user-input.resolved' OR (later.kind = 'provider.user-input.respond.failed'
                AND ${staleInputFailure(sql`later.payload_json`)}))
          )
        ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1
      )
      WHEN turns.state = 'completed' AND NOT coalesce(${agentTurn},0) THEN (
        SELECT substr(m.text, 1, ${NOTICE_SOURCE_LIMIT + 1}) FROM projection_thread_messages m
        WHERE m.message_id = turns.assistant_message_id AND m.thread_id = turns.thread_id
          AND m.turn_id = turns.turn_id AND m.role = 'assistant' AND m.is_streaming = 0
      )
    END`;

  const listArchivedLatestTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: () =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId",
          json_extract(pm.source_json, '$.replyTo') AS "replyTo"
        FROM projection_threads threads
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        LEFT JOIN projection_thread_messages pm ON pm.message_id = turns.pending_message_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NOT NULL
          AND threads.latest_turn_id IS NOT NULL
        ORDER BY turns.thread_id ASC
      `,
  });

  const listProjectionStateRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionStateDbRowSchema,
    execute: () =>
      sql`
        SELECT
          projector,
          last_applied_sequence AS "lastAppliedSequence",
          updated_at AS "updatedAt"
        FROM projection_state
      `,
  });

  const readProjectionCounts = SqlSchema.findOne({
    Request: Schema.Void,
    Result: ProjectionCountsRowSchema,
    execute: () =>
      sql`
        SELECT
          (SELECT COUNT(*) FROM projection_projects) AS "projectCount",
          (SELECT COUNT(*) FROM projection_threads) AS "threadCount"
      `,
  });

  const readEventReplayStats = SqlSchema.findOne({
    Request: EventReplayStatsInput,
    Result: EventReplayStatsRowSchema,
    execute: ({ fromSequenceExclusive, toSequenceInclusive }) =>
      sql`
        SELECT
          COUNT(*) AS "eventCount",
          COALESCE(SUM(${sql.literal(expandedPayloadBytes)}), 0) AS "payloadBytes"
        FROM orchestration_events
        WHERE sequence > ${fromSequenceExclusive}
          AND sequence <= ${toSequenceInclusive}
      `,
  });

  const searchActiveThreadRows = SqlSchema.findAll({
    Request: ProjectionThreadSearchRequest,
    Result: ProjectionThreadSearchRow,
    execute: ({ pattern, limit }) =>
      sql`
        WITH ranked AS (
          SELECT
            threads.thread_id AS thread_id,
            threads.project_id AS project_id,
            CASE messages.role
              WHEN 'user' THEN 'user'
              ELSE 'assistant'
            END AS source,
            messages.text AS match_text,
            messages.message_id AS message_id,
            messages.created_at AS message_created_at,
            CASE messages.role
              WHEN 'user' THEN 0
              ELSE 1
            END AS match_rank,
            threads.updated_at AS thread_updated_at,
            ROW_NUMBER() OVER (
              PARTITION BY threads.thread_id
              ORDER BY
                CASE messages.role
                  WHEN 'user' THEN 0
                  ELSE 1
                END ASC,
                messages.created_at DESC,
                messages.message_id ASC
            ) AS thread_match_rank
          FROM projection_thread_messages AS messages
          INNER JOIN projection_threads AS threads
            ON threads.thread_id = messages.thread_id
          INNER JOIN projection_projects AS projects
            ON projects.project_id = threads.project_id
          WHERE threads.deleted_at IS NULL
            AND threads.archived_at IS NULL
            AND projects.deleted_at IS NULL
            AND messages.is_streaming = 0
            -- Only these two roles are searchable, and the CASE above depends
            -- on it: reasoning is deliberately excluded so a thinking trace
            -- cannot surface in the command palette, and widening this filter
            -- would label it 'assistant' rather than adding a source.
            AND (
              messages.role = 'user'
              OR (
                messages.role = 'assistant'
                AND messages.message_id IN (
                  SELECT turns.assistant_message_id
                  FROM projection_turns AS turns
                  WHERE turns.assistant_message_id IS NOT NULL
                )
              )
            )
            AND messages.text LIKE ${pattern} ESCAPE '!'
            -- Before ranking, so a match only in hidden text takes no other match's place.
            AND ${searchedText(sql)} LIKE ${pattern} ESCAPE '!'
        )
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          source,
          match_text AS "matchText",
          message_id AS "messageId",
          message_created_at AS "messageCreatedAt"
        FROM ranked
        WHERE thread_match_rank = 1
        ORDER BY
          match_rank ASC,
          thread_updated_at DESC,
          thread_id ASC
        LIMIT ${limit}
      `,
  });

  const getActiveProjectRowByWorkspaceRoot = SqlSchema.findOneOption({
    Request: WorkspaceRootLookupInput,
    Result: ProjectionProjectLookupRowSchema,
    execute: ({ workspaceRoot }) =>
      sql`
        SELECT
          project_id AS "projectId",
          title,
          workspace_root AS "workspaceRoot",
          default_model_selection_json AS "defaultModelSelection",
          default_thread_env_mode AS "defaultThreadEnvMode",
          auto_pull AS "autoPull",
          favicon_path AS "faviconPath",
          project_icon_json AS "projectIcon",
          project_mark AS mark,
          order_key AS "orderKey",
          assistant_json AS "assistant",
          scripts_json AS "scripts",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        WHERE workspace_root = ${workspaceRoot}
          AND deleted_at IS NULL
        ORDER BY created_at ASC, project_id ASC
        LIMIT 1
      `,
  });

  const getActiveProjectRowById = SqlSchema.findOneOption({
    Request: ProjectIdLookupInput,
    Result: ProjectionProjectLookupRowSchema,
    execute: ({ projectId }) =>
      sql`
        SELECT
          project_id AS "projectId",
          title,
          workspace_root AS "workspaceRoot",
          default_model_selection_json AS "defaultModelSelection",
          default_thread_env_mode AS "defaultThreadEnvMode",
          auto_pull AS "autoPull",
          favicon_path AS "faviconPath",
          project_icon_json AS "projectIcon",
          project_mark AS mark,
          order_key AS "orderKey",
          assistant_json AS "assistant",
          scripts_json AS "scripts",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        WHERE project_id = ${projectId}
          AND deleted_at IS NULL
        LIMIT 1
      `,
  });

  const getFirstActiveThreadIdByProject = SqlSchema.findOneOption({
    Request: ProjectIdLookupInput,
    Result: ProjectionThreadIdLookupRowSchema,
    execute: ({ projectId }) =>
      sql`
        SELECT
          thread_id AS "threadId"
        FROM projection_threads
        WHERE project_id = ${projectId}
          AND deleted_at IS NULL
          AND archived_at IS NULL
        ORDER BY created_at ASC, thread_id ASC
        LIMIT 1
      `,
  });

  const listImportedAgentSessionSourceRows = SqlSchema.findAll({
    Request: ProjectIdLookupInput,
    Result: ProjectionImportedAgentSessionSourcesRowSchema,
    execute: ({ projectId }) =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          runtime.runtime_payload_json AS "runtimePayload"
        FROM projection_threads AS threads
        INNER JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        INNER JOIN provider_session_runtime AS runtime
          ON runtime.thread_id = threads.thread_id
        WHERE threads.project_id = ${projectId}
          AND threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
          AND projects.deleted_at IS NULL
          AND EXISTS (
            SELECT 1
            FROM projection_thread_messages AS messages
            WHERE messages.thread_id = threads.thread_id
              AND messages.message_id GLOB 'import:*'
          )
        ORDER BY threads.thread_id ASC
      `,
  });

  const getThreadCheckpointContextThreadRow = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadCheckpointContextThreadRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          projects.workspace_root AS "workspaceRoot",
          threads.worktree_path AS "worktreePath"
        FROM projection_threads AS threads
        INNER JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
        LIMIT 1
      `,
  });

  const activeThreadLookup = Schema.Struct({
    ...ThreadIdLookupInput.fields,
    includeArchived: Schema.optional(Schema.Boolean),
    handoff: Schema.optional(Schema.Struct({ projectId: ProjectId, waitId: Schema.String })),
  });
  const threadColumns = sql`
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          threads.title,
          threads.title_state_json AS "titleState",
          threads.model_selection_json AS "modelSelection",
          threads.runtime_mode AS "runtimeMode",
          threads.interaction_mode AS "interactionMode",
          threads.branch,
          threads.worktree_path AS "worktreePath",
          threads.linked_pull_request_json AS "linkedPullRequest",
          threads.branch_pull_request_json AS "branchPullRequest",
          threads.latest_turn_id AS "latestTurnId",
          threads.created_at AS "createdAt",
          threads.updated_at AS "updatedAt",
          threads.archived_at AS "archivedAt",
          threads.quiet_thread_json AS "quietThread",
          threads.settled_override AS "settledOverride",
          threads.settled_at AS "settledAt",
          threads.unsettled_at AS "unsettledAt",
          threads.snoozed_until AS "snoozedUntil",
          threads.snoozed_at AS "snoozedAt",
          threads.pinned_at AS "pinnedAt",
          threads.created_by_thread_id AS "createdByThreadId",
          threads.pin_order_key AS "pinOrderKey",
          threads.active_order_key AS "activeOrderKey",
          threads.title_regeneration_request_id AS "titleRegenerationRequestId",
          threads.title_regeneration_started_at AS "titleRegenerationStartedAt",
          threads.latest_user_message_at AS "latestUserMessageAt",
          threads.pending_approval_count AS "pendingApprovalCount",
          threads.pending_user_input_count AS "pendingUserInputCount",
          threads.has_actionable_proposed_plan AS "hasActionableProposedPlan",
          threads.deleted_at AS "deletedAt"`;
  const activeThreadFilter = ({
    threadId,
    handoff,
    includeArchived,
  }: typeof activeThreadLookup.Encoded) =>
    sql`threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
          AND ${
            handoff
              ? sql`threads.project_id = ${handoff.projectId} AND (threads.archived_at IS NULL OR EXISTS (
            SELECT 1 FROM projection_thread_activities AS fences WHERE fences.thread_id = ${threadId}
            AND ((fences.kind = 'agent.handoff.fenced' AND fences.activity_id = ${"cp-handoff-fence:" + handoff.waitId})
              OR (fences.kind = 'agent.handoff.held' AND fences.activity_id = ${"cp-handoff-hold:" + handoff.waitId}))
            AND NOT EXISTS (SELECT 1 FROM projection_thread_activities AS released WHERE released.thread_id = fences.thread_id
              AND released.kind = 'agent.handoff.released' AND released.activity_id = ${"cp-handoff-release:" + handoff.waitId})
          ))`
              : includeArchived
                ? sql`1=1`
                : sql`threads.archived_at IS NULL`
          }`;
  const getActiveThreadRowById = SqlSchema.findOneOption({
    Request: activeThreadLookup,
    Result: ProjectionThreadDbRowSchema,
    execute: (request) => sql`SELECT ${threadColumns} FROM projection_threads threads
      WHERE ${activeThreadFilter(request)} LIMIT 1`,
  });

  // Read the flags, turn and request atomically in one statement. A thread with
  // no PR links needs no follow-up read, the common path for shell upserts.
  const ShellCoreRow = Schema.Struct({
    thread: ProjectionThreadDbRowSchema,
    turn: Schema.NullOr(ShellLatestTurnRow),
    session: Schema.NullOr(ProjectionThreadSessionDbRowSchema),
    sessionStop: Schema.NullOr(Schema.Literals(["idle", "requested"])),
    hasLinks: Schema.Number,
  });
  // The partial user index already stores replyTo. Avoid fetching a potentially
  // large prompt from the message table for every latest turn on reconnect.
  const readShellCoreRows = (filter: Fragment, single: boolean, projectId?: string) =>
    sql`${
      single
        ? sql``
        : sql`WITH coordinators AS MATERIALIZED (
      SELECT project_id, json_extract(assistant_json, '$.coordinatorThreadId') AS thread_id
      FROM projection_projects WHERE assistant_json IS NOT NULL AND deleted_at IS NULL
      ${projectId === undefined ? sql`` : sql`AND project_id = ${projectId}`}
    )`
    }
      SELECT ${threadColumns},
        turns.turn_id AS "turnId", turns.state, turns.requested_at AS "requestedAt", turns.started_at AS "startedAt",
        turns.completed_at AS "completedAt", turns.assistant_message_id AS "assistantMessageId",
        turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId", turns.source_proposed_plan_id AS "sourceProposedPlanId",
        (SELECT json_extract(pm.source_json, '$.replyTo')
           FROM projection_thread_messages pm INDEXED BY idx_projection_thread_messages_user_requests
          WHERE pm.thread_id=threads.thread_id AND pm.message_id=turns.pending_message_id AND pm.role='user'
        ) AS "replyTo", ${agentTurn} AS "quiet", ${noticeSourceColumn()} AS "noticeSource",
        sessions.status, sessions.provider_name AS "providerName", sessions.provider_instance_id AS "providerInstanceId",
        sessions.provider_session_id AS "providerSessionId", sessions.provider_thread_id AS "providerThreadId",
        sessions.runtime_mode AS "sessionRuntimeMode", sessions.active_turn_id AS "activeTurnId",
        sessions.last_error AS "lastError", sessions.updated_at AS "sessionUpdatedAt",
        ${sessionStopReason(sql, "sessions")} AS "sessionStop",
        ${single ? sql`EXISTS (SELECT 1 FROM projection_thread_pull_requests links WHERE links.thread_id=threads.thread_id)` : sql`0`} AS "hasLinks"
      FROM projection_threads threads
      LEFT JOIN projection_turns turns ON turns.thread_id=threads.thread_id AND turns.turn_id=threads.latest_turn_id AND threads.archived_at IS NULL
      LEFT JOIN projection_thread_sessions sessions ON sessions.thread_id=threads.thread_id
      ${
        single
          ? sql`LEFT JOIN projection_projects coordinator ON coordinator.project_id=threads.project_id AND coordinator.deleted_at IS NULL
        AND json_extract(coordinator.assistant_json,'$.coordinatorThreadId')=threads.thread_id`
          : sql`LEFT JOIN coordinators coordinator ON coordinator.project_id=threads.project_id AND coordinator.thread_id=threads.thread_id`
      }
      ${filter}
    `.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          thread: row,
          hasLinks: row.hasLinks,
          sessionStop: row.sessionStop,
          turn: row.turnId === null ? null : row,
          session:
            row.status === null
              ? null
              : {
                  threadId: row.threadId,
                  status: row.status,
                  providerName: row.providerName,
                  providerInstanceId: row.providerInstanceId,
                  providerSessionId: row.providerSessionId,
                  providerThreadId: row.providerThreadId,
                  activeTurnId: row.activeTurnId,
                  lastError: row.lastError,
                  runtimeMode: row.sessionRuntimeMode,
                  updatedAt: row.sessionUpdatedAt,
                },
        })),
      ),
    );
  const getShellCoreRow = SqlSchema.findOneOption({
    Request: activeThreadLookup,
    Result: ShellCoreRow,
    execute: (request) =>
      readShellCoreRows(sql`WHERE ${activeThreadFilter(request)} LIMIT 1`, true),
  });
  const listShellCoreRows = SqlSchema.findAll({
    Request: ActiveThreadRowsRequest,
    Result: ShellCoreRow,
    execute: (request) =>
      readShellCoreRows(
        sql`WHERE threads.deleted_at IS NULL AND threads.archived_at IS NULL
      ${activeThreadRowsFilter(request)} ORDER BY threads.project_id, threads.created_at, threads.thread_id`,
        false,
        request.projectId,
      ),
  });
  const listActiveThreadTitleRows = SqlSchema.findAll({
    Request: ProjectIdLookupInput,
    Result: Schema.Struct({ id: ThreadId, projectId: ProjectId, title: Schema.String }),
    execute: ({ projectId }) => sql`
      SELECT thread_id AS "id", project_id AS "projectId", title
      FROM projection_threads threads
      WHERE threads.deleted_at IS NULL AND threads.archived_at IS NULL
        AND threads.project_id = ${projectId}
      ORDER BY threads.created_at, threads.thread_id`,
  });

  const getThreadRuntimeContextRow = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadRuntimeContextDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          threads.thread_id AS id,
          threads.project_id AS "projectId",
          threads.title,
          threads.title_state_json AS "titleState",
          sessions.thread_id AS "threadId",
          sessions.status,
          sessions.provider_name AS "providerName",
          sessions.provider_instance_id AS "providerInstanceId",
          sessions.runtime_mode AS "runtimeMode",
          sessions.active_turn_id AS "activeTurnId",
          sessions.last_error AS "lastError",
          sessions.updated_at AS "updatedAt"
        FROM projection_threads AS threads
        LEFT JOIN projection_thread_sessions AS sessions
          ON sessions.thread_id = threads.thread_id
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
        LIMIT 1
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({
            id: row.id,
            projectId: row.projectId,
            title: row.title,
            titleState: row.titleState,
            session: row.threadId === null ? null : row,
          })),
        ),
      ),
  });

  const getTurnStartMessageRow = SqlSchema.findOneOption({
    Request: TurnStartMessageLookupInput,
    Result: ProjectionTurnStartMessageDbRowSchema,
    execute: ({ threadId, messageId }) => sql`
      SELECT
        message_id AS "messageId",
        thread_id AS "threadId",
        turn_id AS "turnId",
        role,
        text,
        attachments_json AS "attachments",
        context_json AS "context",
        source_json AS "source",
        is_streaming AS "isStreaming",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        EXISTS (
          SELECT 1
          FROM projection_thread_messages AS other
          WHERE other.thread_id = ${threadId}
            AND other.message_id != ${messageId}
            AND other.role = 'user'
            AND (
              LOWER(TRIM(other.text, ${MESSAGE_TRIM_WHITESPACE})) != '/compact'
              OR COALESCE(json_array_length(other.attachments_json), 0) > 0
            )
        ) AS "hasOtherUserMessages",
        (
          SELECT json_extract(held.payload_json, '$.transcript')
          FROM projection_thread_activities held
          WHERE held.thread_id = ${threadId} AND held.kind = 'agent.handoff.held'
            AND NOT EXISTS (
              SELECT 1 FROM projection_turns turns
              JOIN projection_thread_messages previous ON previous.message_id = turns.pending_message_id
              WHERE turns.thread_id = held.thread_id AND turns.turn_id IS NOT NULL
                AND previous.message_id != ${messageId} AND substr(previous.text, 1, 1) != '/'
            )
          LIMIT 1
        ) AS "handoffTranscript"
      FROM projection_thread_messages
      WHERE thread_id = ${threadId} AND message_id = ${messageId}
      LIMIT 1
    `,
  });

  const listThreadMessageRowsByThread = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: ThreadId, turnId: Schema.optional(TurnId) }),
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ threadId, turnId }) =>
      sql`
        SELECT
          message_id AS "messageId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          attachments_json AS "attachments",
          context_json AS "context",
          source_json AS "source",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_messages
        ${turnId !== undefined ? sql`INDEXED BY idx_projection_thread_messages_thread_turn` : sql``}
        WHERE thread_id = ${threadId}
        ${turnId === undefined ? sql`` : sql`AND turn_id = ${turnId}`}
        ORDER BY created_at ASC, message_id ASC
      `,
  });

  const listThreadProposedPlanRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          plan_id AS "planId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          plan_markdown AS "planMarkdown",
          implemented_at AS "implementedAt",
          implementation_thread_id AS "implementationThreadId",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_proposed_plans
        WHERE thread_id = ${threadId}
        ORDER BY created_at ASC, plan_id ASC
      `,
  });

  const listThreadPullRequestRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadPullRequestDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          host,
          repository,
          number,
          url,
          source,
          linked_at AS "linkedAt",
          snapshot_json AS "snapshot",
          stack_json AS "stack"
        FROM projection_thread_pull_requests
        WHERE thread_id = ${threadId}
        ORDER BY linked_at ASC, number ASC
      `,
  });

  const listThreadActivityRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM (
          SELECT
            activity_id,
            thread_id,
            turn_id,
            tone,
            kind,
            summary,
            payload_json,
            sequence,
            created_at
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
          ORDER BY
            sequence DESC,
            created_at DESC,
            activity_id DESC
          LIMIT ${THREAD_DETAIL_ACTIVITY_LIMIT}
        ) AS recent_activities
        ORDER BY
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `,
  });

  // Handoff markers live in the event log, which is the only record that
  // survives a trimmed conversation. Finding them by payload decodes every
  // activity event of the thread, which on a long coordinator thread froze the
  // server for seconds. The first read of a thread, and the first after
  // retention advances, looks them up by command ID instead
  // (indexedHandoffMarkerRows). The log is append-only, so the markers are then
  // kept per thread and only events after the last one read are scanned.
  const threadStreamHeadRow = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: Schema.Struct({
      sequence: Schema.Number,
      eventId: Schema.String,
      prunedThrough: Schema.Number,
    }),
    execute: (threadId) => sql`SELECT
      sequence,
      event_id AS "eventId",
      COALESCE((SELECT pruned_through_sequence FROM orchestration_retention_state WHERE id = 1), 0) AS "prunedThrough"
      FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
      ORDER BY sequence DESC LIMIT 1`,
  });
  const eventStillAtSequenceRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ sequence: Schema.Number, eventId: Schema.String }),
    Result: Schema.Struct({ sequence: Schema.Number }),
    execute: ({ sequence, eventId }) => sql`SELECT sequence FROM orchestration_events
      WHERE sequence = ${sequence} AND event_id = ${eventId}`,
  });
  const handoffMarkerRows = SqlSchema.findAll({
    Request: Schema.Struct({
      threadId: ThreadId,
      afterSequence: Schema.Number,
      throughSequence: Schema.Number,
    }),
    // Decoded only once it is known to be after the creation boundary, so a
    // marker from an earlier use of the thread ID is never parsed.
    Result: Schema.Struct({ activity: Schema.NullOr(Schema.String) }),
    // The creation boundary matters when a deleted thread ID is reused: only
    // markers after the latest `thread.created` count, so it is returned in
    // order with them and resets the list below.
    execute: ({ threadId, afterSequence, throughSequence }) => sql`SELECT
        CASE WHEN event_type = 'thread.activity-appended'
          THEN json_extract(payload_json,'$.activity') END AS activity
      FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
      AND sequence > ${afterSequence} AND sequence <= ${throughSequence}
      AND (event_type = 'thread.created' OR (event_type = 'thread.activity-appended'
        AND json_extract(payload_json,'$.activity.kind')
          IN ('agent.handoff.fenced','agent.handoff.held','agent.handoff.released')))
      ORDER BY sequence`,
  });
  // Every marker is written by a `cp-handoff-*` command (AgentMachines.ts), so
  // the command ID index leads to them without reading other payloads. Command
  // IDs are only a naming convention, so a caller must compare the result with
  // projectedHandoffMarkerIds before trusting it.
  // The + on the last sequence keeps SQLite from using it as a range: with statistics
  // from when the log was small, it walked every event up to it instead.
  const indexedHandoffMarkerRows = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: ThreadId, throughSequence: Schema.Number }),
    Result: Schema.Struct({
      activity: Schema.NullOr(Schema.String),
      activityId: Schema.NullOr(Schema.String),
    }),
    execute: ({ threadId, throughSequence }) => sql`SELECT
        CASE WHEN event_type = 'thread.activity-appended'
          THEN json_extract(payload_json,'$.activity') END AS activity,
        CASE WHEN event_type = 'thread.activity-appended'
          THEN json_extract(payload_json,'$.activity.id') END AS "activityId"
      FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
      AND sequence IN (
        SELECT sequence FROM orchestration_events WHERE aggregate_kind = 'thread'
          AND stream_id = ${threadId} AND event_type = 'thread.created'
        UNION ALL
        SELECT sequence FROM orchestration_events
          WHERE command_id >= 'cp-handoff-' AND command_id < 'cp-handoff.')
      AND +sequence <= ${throughSequence}
      AND (event_type = 'thread.created' OR (event_type = 'thread.activity-appended'
        AND json_extract(payload_json,'$.activity.kind')
          IN ('agent.handoff.fenced','agent.handoff.held','agent.handoff.released')))
      ORDER BY sequence`,
  });
  // Written in the same transaction as the marker's event and kept by reverts
  // and retention, so an ID here that the lookup above missed means it missed a
  // marker. Not enough by itself: a repeated marker is one row here.
  const projectedHandoffMarkerIds = SqlSchema.findAll({
    Request: ThreadId,
    Result: Schema.Struct({ activityId: Schema.String }),
    execute: (threadId) => sql`SELECT activity_id AS "activityId"
      FROM projection_thread_activities WHERE thread_id = ${threadId}
      AND kind IN ('agent.handoff.fenced','agent.handoff.held','agent.handoff.released')`,
  });
  const decodeHandoffMarker = Schema.decodeUnknownEffect(
    Schema.fromJsonString(OrchestrationThreadActivity),
  );
  let handoffMarkerCachePrunedThrough = 0;
  const handoffMarkerCache = new Map<
    string,
    {
      readonly sequence: number;
      readonly eventId: string;
      readonly markers: ReadonlyArray<OrchestrationThreadActivity>;
    }
  >();
  const getHandoffActivities: ProjectionSnapshotQueryShape["getHandoffActivities"] = (id) =>
    Effect.gen(function* () {
      const head = yield* threadStreamHeadRow(id);
      if (Option.isNone(head)) {
        handoffMarkerCache.delete(id);
        return [];
      }
      if (head.value.prunedThrough > handoffMarkerCachePrunedThrough) {
        handoffMarkerCache.clear();
        handoffMarkerCachePrunedThrough = head.value.prunedThrough;
      }
      const cached = handoffMarkerCache.get(id);
      // A rolled-back transaction can take back the events a read inside it
      // saw, and SQLite then hands their sequences to other events. The cached
      // head is the newest event that was read, so if it is still there,
      // everything before it is too. This holds because events are only ever
      // appended at runtime and every event ID is a fresh UUID: a runtime
      // delete of events, or IDs reused after a rollback, would break it.
      const base =
        cached !== undefined &&
        cached.sequence <= head.value.sequence &&
        (cached.sequence === head.value.sequence
          ? cached.eventId === head.value.eventId
          : Option.isSome(yield* eventStillAtSequenceRow(cached)))
          ? cached
          : undefined;
      if (base?.sequence === head.value.sequence) return base.markers;
      const throughSequence = head.value.sequence;
      const scan = handoffMarkerRows({
        threadId: id,
        afterSequence: base?.sequence ?? 0,
        throughSequence,
      });
      const lookup = Effect.gen(function* () {
        const found = yield* indexedHandoffMarkerRows({ threadId: id, throughSequence });
        // A marker from before the ID was created again does not count as found.
        const created = found.findLastIndex((row) => row.activity === null);
        const ids = new Set(found.slice(created + 1).map((row) => row.activityId));
        const projected = yield* projectedHandoffMarkerIds(id);
        return projected.every((row) => ids.has(row.activityId)) ? found : yield* scan;
      });
      const rows = yield* base ? scan : lookup;
      let markers = base ? [...base.markers] : [];
      let appended: Array<string> = [];
      for (const row of rows) {
        if (row.activity === null) {
          markers = [];
          appended = [];
        } else appended.push(row.activity);
      }
      for (const activity of appended) markers.push(yield* decodeHandoffMarker(activity));
      handoffMarkerCache.delete(id);
      handoffMarkerCache.set(id, { ...head.value, markers });
      if (handoffMarkerCache.size > HANDOFF_MARKER_CACHE_THREADS) {
        for (const oldest of handoffMarkerCache.keys()) {
          handoffMarkerCache.delete(oldest);
          break;
        }
      }
      return markers;
    }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.handoff:query",
          "ProjectionSnapshotQuery.handoff:decode",
        ),
      ),
    );

  const getUserInputActivityRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ threadId: ThreadId, requestId: ApprovalRequestId }),
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, requestId }) => sql`
      SELECT
        activity_id AS "activityId",
        thread_id AS "threadId",
        turn_id AS "turnId",
        tone,
        kind,
        summary,
        payload_json AS "payload",
        sequence,
        created_at AS "createdAt"
      FROM projection_thread_activities
      WHERE thread_id = ${threadId}
        AND kind IN ('user-input.requested', 'user-input.resolved')
        AND json_extract(payload_json, '$.requestId') = ${requestId}
      ORDER BY sequence DESC, created_at DESC, activity_id DESC
      LIMIT 1
    `,
  });

  const getUserInputActivity: ProjectionSnapshotQueryShape["getUserInputActivity"] = (input) =>
    getUserInputActivityRow(input).pipe(
      Effect.map(Option.map(mapThreadActivityRow)),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getUserInputActivity:query",
          "ProjectionSnapshotQuery.getUserInputActivity:decodeRow",
        ),
      ),
    );

  const listActivityRowsByKind = SqlSchema.findAll({
    Request: Schema.Struct({ kind: Schema.String }),
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ kind }) => sql`
      SELECT
        a.activity_id AS "activityId",
        a.thread_id AS "threadId",
        a.turn_id AS "turnId",
        a.tone,
        a.kind,
        a.summary,
        a.payload_json AS "payload",
        a.sequence,
        a.created_at AS "createdAt"
      FROM projection_thread_activities a
      JOIN projection_threads t ON t.thread_id = a.thread_id
      WHERE a.kind = ${kind}
        AND t.deleted_at IS NULL
        AND t.archived_at IS NULL
      ORDER BY a.created_at ASC, a.activity_id ASC
    `,
  });

  const listActivitiesByKind: ProjectionSnapshotQueryShape["listActivitiesByKind"] = (kind) =>
    listActivityRowsByKind({ kind }).pipe(
      Effect.map((rows) => rows.map(mapThreadActivityRow)),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.listActivitiesByKind:query",
          "ProjectionSnapshotQuery.listActivitiesByKind:decodeRow",
        ),
      ),
    );

  const listThreadActivityIdsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadActivityIdRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT activity_id AS "activityId"
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
        ORDER BY
          sequence DESC,
          created_at DESC,
          activity_id DESC
        LIMIT ${THREAD_DETAIL_ACTIVITY_LIMIT}
      `,
  });

  const listThreadActivityRowsByIds = SqlSchema.findAll({
    Request: ThreadActivityIdsLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ activityIds }) =>
      sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        -- The selectors already scoped these globally unique ids to the
        -- thread inside this transaction. Keep this as a primary-key lookup.
        WHERE ${sql.in("activity_id", activityIds)}
      `,
  });

  const listThreadActivityRowsByThreadAndKinds = SqlSchema.findAll({
    Request: ThreadActivityKindsLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, activityKinds }) =>
      sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM (
          SELECT
            activity_id,
            thread_id,
            turn_id,
            tone,
            kind,
            summary,
            payload_json,
            sequence,
            created_at
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
            AND ${sql.in("kind", activityKinds)}
          ORDER BY
            sequence DESC,
            created_at DESC,
            activity_id DESC
          LIMIT ${THREAD_DETAIL_ACTIVITY_LIMIT}
        ) AS recent_activities
        ORDER BY
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `,
  });

  const getThreadSessionRowByThread = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          status,
          provider_name AS "providerName",
          provider_instance_id AS "providerInstanceId",
          runtime_mode AS "runtimeMode",
          active_turn_id AS "activeTurnId",
          last_error AS "lastError",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        WHERE thread_id = ${threadId}
        LIMIT 1
      `,
  });

  const getLatestTurnRowByThread = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId",
          json_extract(pm.source_json, '$.replyTo') AS "replyTo"
        FROM projection_threads threads
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        LEFT JOIN projection_thread_messages pm ON pm.message_id = turns.pending_message_id
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
        LIMIT 1
      `,
  });

  const listCheckpointRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionCheckpointDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_status AS "status",
          checkpoint_files_json AS "files",
          assistant_message_id AS "assistantMessageId",
          completed_at AS "completedAt"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND checkpoint_turn_count IS NOT NULL
        ORDER BY checkpoint_turn_count ASC
      `,
  });

  // Checkpoints and proposed plans are not windowed on the first page: the
  // changes panel and the phone's review screen list every turn, loaded or
  // not. A client that asks for an older page already holds all of them, so
  // that page carries only those of its own turns.
  // The unary pluses keep the planner on the (thread_id, requested_at,
  // turn_id) index: the checkpoint count index would walk the whole thread.
  const listCheckpointRowsByThreadWindow = SqlSchema.findAll({
    Request: ThreadTurnRangeLookupInput,
    Result: ProjectionCheckpointDbRowSchema,
    execute: ({ threadId, minAnchorAt, minTurnKey, beforeAnchorAt, beforeTurnKey }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_status AS "status",
          checkpoint_files_json AS "files",
          assistant_message_id AS "assistantMessageId",
          completed_at AS "completedAt"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND requested_at >= ${minAnchorAt}
          AND requested_at <= ${beforeAnchorAt}
          AND (requested_at > ${minAnchorAt} OR turn_id >= ${minTurnKey})
          AND (requested_at < ${beforeAnchorAt} OR turn_id < ${beforeTurnKey})
          AND +checkpoint_turn_count IS NOT NULL
        ORDER BY +checkpoint_turn_count ASC
      `,
  });

  const listThreadProposedPlanRowsByThreadWindow = SqlSchema.findAll({
    Request: ThreadTurnRangeLookupInput,
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: ({ threadId, minAnchorAt, minTurnKey, beforeAnchorAt, beforeTurnKey }) =>
      sql`
        SELECT
          plan_id AS "planId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          plan_markdown AS "planMarkdown",
          implemented_at AS "implementedAt",
          implementation_thread_id AS "implementationThreadId",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_proposed_plans
        WHERE thread_id = ${threadId}
          AND turn_id IN (
            SELECT turn_id FROM projection_turns
            WHERE thread_id = ${threadId}
              AND requested_at >= ${minAnchorAt}
              AND requested_at <= ${beforeAnchorAt}
              AND (requested_at > ${minAnchorAt} OR turn_id >= ${minTurnKey})
              AND (requested_at < ${beforeAnchorAt} OR turn_id < ${beforeTurnKey})
          )
        ORDER BY created_at ASC, plan_id ASC
      `,
  });

  // Resolves a page of recent turns for a windowed thread detail read. Walks
  // back from the exclusive (beforeAnchorAt, beforeTurnKey) keyset boundary
  // (sentinels "~"/"" mean unbounded, i.e. the first page) until it has seen
  // `userTurnLimit` user-anchored turns — turns whose pending message is a
  // user message; subagent/fan-out turns between them ride along — or hits the
  // `maxRawTurns` ceiling that bounds pathological fan-out. The `candidates`
  // CTE applies the keyset bound and LIMIT before the window functions run;
  // its ORDER BY uses raw columns so the migration-037
  // (thread_id, requested_at, turn_id) index serves both range and order with
  // no temp B-tree — the scan is genuinely bounded by the LIMIT. (Raw
  // turn_id DESC places NULLs exactly where COALESCE-to-'' would, below every
  // real id.) The caller derives the continuation cursor from the oldest
  // returned row.
  // Highest thread-DETAIL event sequence for this thread that the projection
  // has applied (bounded by the global snapshot sequence read in the same
  // transaction). This is the thread-scoped watermark a windowed page carries
  // so clients can defer merging until their live subscription has caught up;
  // the global sequence is not waitable per-thread. The event_type filter
  // must match ws.ts's isThreadDetailEvent exactly: the subscription only
  // delivers these types, so a watermark counting any other event could
  // never be reached by the client and would park the page forever. Served
  // by the event store's (aggregate_kind, stream_id, sequence) index.
  const getThreadEventWatermarkRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ threadId: ThreadId, maxSequence: Schema.Number }),
    Result: Schema.Struct({ threadSequence: Schema.NullOr(Schema.Number) }),
    execute: ({ threadId, maxSequence }) =>
      sql`
        SELECT MAX(sequence) AS "threadSequence"
        FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${threadId}
          AND sequence <= ${maxSequence}
          AND ((event_type='thread.meta-updated' AND ${sql.literal(hasQuietState)}) OR event_type IN (
            'thread.message-sent',
            'thread.proposed-plan-upserted',
            'thread.activity-appended',
            'thread.turn-diff-completed',
            'thread.reverted',
            'thread.session-set'
          ))
      `,
  });

  const listTurnWindowRows = SqlSchema.findAll({
    Request: ThreadTurnWindowLookupInput,
    Result: ProjectionTurnWindowRowSchema,
    execute: ({ threadId, beforeAnchorAt, beforeTurnKey, userTurnLimit, maxRawTurns }) =>
      sql`
        WITH candidates AS (
          SELECT
            turns.requested_at AS anchor_at,
            COALESCE(turns.turn_id, '') AS turn_key,
            turns.pending_message_id, turns.state
          FROM projection_turns AS turns
          WHERE turns.thread_id = ${threadId}
            AND (
              turns.requested_at < ${beforeAnchorAt}
              OR (
                turns.requested_at = ${beforeAnchorAt}
                AND COALESCE(turns.turn_id, '') < ${beforeTurnKey}
              )
            )
          ORDER BY turns.requested_at DESC, turns.turn_id DESC
          LIMIT ${maxRawTurns}
        ),
        walked AS (
          SELECT
            candidates.anchor_at,
            candidates.turn_key, candidates.pending_message_id, candidates.state,
            CASE WHEN messages.role = 'user' THEN 1 ELSE 0 END AS is_user_turn,
            SUM(CASE WHEN messages.role = 'user' THEN 1 ELSE 0 END) OVER (
              ORDER BY candidates.anchor_at DESC, candidates.turn_key DESC
            ) AS user_turns_seen
          FROM candidates
          LEFT JOIN projection_thread_messages AS messages
            ON messages.message_id = candidates.pending_message_id
        )
        SELECT
          anchor_at AS "anchorAt",
          turn_key AS "turnKey",
          pending_message_id AS "requestId", state
        FROM walked
        WHERE user_turns_seen < ${userTurnLimit}
          OR (user_turns_seen = ${userTurnLimit} AND is_user_turn = 1)
        ORDER BY anchor_at ASC, turn_key ASC
      `,
  });

  // Windowed variants of the two heavy collections. Turn-linked rows are
  // bounded by the page's (anchor, turn key) keyset range over
  // projection_turns; rows with no turn linkage (user messages always, and
  // turnless activities like pre-turn context-window updates) are bounded by
  // the matching turn-anchor time range so they land on the same page as the
  // turns around them.
  const listThreadMessageRowsByThreadWindow = SqlSchema.findAll({
    Request: ThreadTurnRangeLookupInput,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ threadId, minAnchorAt, minTurnKey, beforeAnchorAt, beforeTurnKey }) =>
      sql`
        SELECT
          message_id AS "messageId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          attachments_json AS "attachments",
          context_json AS "context",
          source_json AS "source",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM (
          -- Two index lookups rather than one OR: a single statement walked
          -- every message of the thread in creation order and read each row
          -- to test its turn. The halves cannot overlap (turn set or not).
          SELECT
            message_id, thread_id, turn_id, role, text, attachments_json, context_json,
            source_json, is_streaming, created_at, updated_at
          FROM projection_thread_messages
          WHERE thread_id = ${threadId}
            AND turn_id IN (
              SELECT turn_id FROM projection_turns
              WHERE thread_id = ${threadId}
                AND turn_id IS NOT NULL
                AND (
                  requested_at > ${minAnchorAt}
                  OR (
                    requested_at = ${minAnchorAt}
                    AND turn_id >= ${minTurnKey}
                  )
                )
                AND (
                  requested_at < ${beforeAnchorAt}
                  OR (
                    requested_at = ${beforeAnchorAt}
                    AND turn_id < ${beforeTurnKey}
                  )
                )
            )
          UNION ALL
          SELECT
            message_id, thread_id, turn_id, role, text, attachments_json, context_json,
            source_json, is_streaming, created_at, updated_at
          FROM projection_thread_messages
          WHERE thread_id = ${threadId}
            AND created_at >= ${minAnchorAt}
            AND created_at < ${beforeAnchorAt}
            AND turn_id IS NULL
        ) AS window_messages
        -- The unary plus keeps the planner from walking the creation index
        -- for the whole thread just to skip this sort of the window's rows.
        ORDER BY +created_at ASC, +message_id ASC
      `,
  });

  const pinnedThreadActivityIdsCte = (threadId: string) => sql`
pending_approval_requests AS (
          SELECT request_id, thread_id
          FROM projection_pending_approvals
          WHERE thread_id = ${threadId}
            AND status = 'pending'
        ),
        pending_approval_activities AS (
          SELECT
            activity.activity_id,
            ROW_NUMBER() OVER (
              PARTITION BY pending.request_id
              ORDER BY activity.created_at DESC, activity.activity_id DESC
            ) AS request_order
          FROM pending_approval_requests AS pending
          CROSS JOIN projection_thread_activities AS activity
          WHERE activity.thread_id = pending.thread_id
            AND activity.kind = 'approval.requested'
            AND json_extract(activity.payload_json, '$.requestId') = pending.request_id
        ),
        pending_user_input_thread AS (
          SELECT thread_id
          FROM projection_threads
          WHERE thread_id = ${threadId}
            AND pending_user_input_count > 0
        ),
        user_input_lifecycle AS (
          SELECT
            activity.activity_id,
            activity.kind,
            ROW_NUMBER() OVER (
              PARTITION BY json_extract(activity.payload_json, '$.requestId')
              ORDER BY activity.created_at DESC, activity.activity_id DESC
            ) AS request_order
          FROM pending_user_input_thread AS pending
          CROSS JOIN projection_thread_activities AS activity
          WHERE activity.thread_id = pending.thread_id
            AND (
              activity.kind IN ('user-input.requested', 'user-input.resolved')
              OR (
                activity.kind = 'provider.user-input.respond.failed'
                AND ${staleInputFailure(sql`activity.payload_json`)}
              )
            )
            AND json_extract(activity.payload_json, '$.requestId') IS NOT NULL
        ),
        pinned_activity_ids AS (
          SELECT activity_id
          FROM pending_approval_activities
          WHERE request_order = 1
          UNION ALL
          SELECT activity_id
          FROM user_input_lifecycle
          WHERE request_order = 1
            AND kind = 'user-input.requested'
        )
  `;

  // Blocking request payloads must remain available even if they predate the
  // recent activity window. Each CTE returns at most one unresolved row per
  // request, so the merge below stays bounded by actionable work.
  const listPinnedThreadActivityRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        WITH ${pinnedThreadActivityIdsCte(threadId)}
        SELECT
          activity.activity_id AS "activityId",
          activity.thread_id AS "threadId",
          activity.turn_id AS "turnId",
          activity.tone,
          activity.kind,
          activity.summary,
          activity.payload_json AS "payload",
          activity.sequence,
          activity.created_at AS "createdAt"
        FROM pinned_activity_ids AS pinned
        INNER JOIN projection_thread_activities AS activity
          ON activity.activity_id = pinned.activity_id
        ORDER BY activity.created_at ASC, activity.activity_id ASC
      `,
  });

  const listPinnedThreadActivityIdsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadActivityIdRowSchema,
    execute: ({ threadId }) =>
      sql`
        WITH ${pinnedThreadActivityIdsCte(threadId)}
        SELECT activity_id AS "activityId"
        FROM pinned_activity_ids
      `,
  });

  const listThreadActivityRowsByThreadWindow = SqlSchema.findAll({
    Request: ThreadTurnRangeLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, minAnchorAt, minTurnKey, beforeAnchorAt, beforeTurnKey }) =>
      sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        WHERE activity_id IN (
          SELECT activity_id FROM (
            -- Two lookups on idx_projection_thread_activities_thread_turn
            -- rather than one OR, which read every activity row of the thread
            -- to test its turn. The halves cannot overlap (turn set or not).
            SELECT activity_id, sequence, created_at
            FROM projection_thread_activities
            WHERE thread_id = ${threadId}
              AND turn_id IN (
                SELECT turn_id FROM projection_turns
                WHERE thread_id = ${threadId}
                  AND turn_id IS NOT NULL
                  AND (
                    requested_at > ${minAnchorAt}
                    OR (
                      requested_at = ${minAnchorAt}
                      AND turn_id >= ${minTurnKey}
                    )
                  )
                  AND (
                    requested_at < ${beforeAnchorAt}
                    OR (
                      requested_at = ${beforeAnchorAt}
                      AND turn_id < ${beforeTurnKey}
                    )
                  )
              )
            UNION ALL
            SELECT activity_id, sequence, created_at
            FROM projection_thread_activities
            WHERE thread_id = ${threadId}
              AND turn_id IS NULL
              AND created_at >= ${minAnchorAt}
              AND created_at < ${beforeAnchorAt}
          ) AS window_activities
          ORDER BY
            sequence DESC,
            created_at DESC,
            activity_id DESC
          LIMIT ${THREAD_DETAIL_ACTIVITY_LIMIT}
        )
        ORDER BY
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `,
  });

  const listThreadActivityIdsByThreadWindow = SqlSchema.findAll({
    Request: ThreadTurnRangeLookupInput,
    Result: ProjectionThreadActivityIdRowSchema,
    execute: ({ threadId, minAnchorAt, minTurnKey, beforeAnchorAt, beforeTurnKey }) =>
      sql`
        SELECT activity_id AS "activityId"
        FROM (
            -- Two lookups on idx_projection_thread_activities_thread_turn
            -- rather than one OR, which read every activity row of the thread
            -- to test its turn. The halves cannot overlap (turn set or not).
            SELECT activity_id, sequence, created_at
            FROM projection_thread_activities
            WHERE thread_id = ${threadId}
              AND turn_id IN (
                SELECT turn_id FROM projection_turns
                WHERE thread_id = ${threadId}
                  AND turn_id IS NOT NULL
                  AND (
                    requested_at > ${minAnchorAt}
                    OR (
                      requested_at = ${minAnchorAt}
                      AND turn_id >= ${minTurnKey}
                    )
                  )
                  AND (
                    requested_at < ${beforeAnchorAt}
                    OR (
                      requested_at = ${beforeAnchorAt}
                      AND turn_id < ${beforeTurnKey}
                    )
                  )
              )
            UNION ALL
            SELECT activity_id, sequence, created_at
            FROM projection_thread_activities
            WHERE thread_id = ${threadId}
              AND turn_id IS NULL
              AND created_at >= ${minAnchorAt}
              AND created_at < ${beforeAnchorAt}
          ) AS window_activities
          ORDER BY
            sequence DESC,
            created_at DESC,
            activity_id DESC
          LIMIT ${THREAD_DETAIL_ACTIVITY_LIMIT}
      `,
  });

  const getFullThreadDiffContextRow = SqlSchema.findOneOption({
    Request: FullThreadDiffContextLookupInput,
    Result: ProjectionFullThreadDiffContextRowSchema,
    execute: ({ threadId, checkpointTurnCount }) =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          projects.workspace_root AS "workspaceRoot",
          threads.worktree_path AS "worktreePath",
          (
            SELECT MAX(turns.checkpoint_turn_count)
            FROM projection_turns AS turns
            WHERE turns.thread_id = threads.thread_id
              AND turns.checkpoint_turn_count IS NOT NULL
          ) AS "latestCheckpointTurnCount",
          (
            SELECT turns.checkpoint_ref
            FROM projection_turns AS turns
            WHERE turns.thread_id = threads.thread_id
              AND turns.checkpoint_turn_count = ${checkpointTurnCount}
            LIMIT 1
          ) AS "toCheckpointRef"
        FROM projection_threads AS threads
        INNER JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
        LIMIT 1
      `,
  });

  const getSnapshot: ProjectionSnapshotQueryShape["getSnapshot"] = () =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listProjects:query",
                "ProjectionSnapshotQuery.getSnapshot:listProjects:decodeRows",
              ),
            ),
          ),
          listThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreads:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreads:decodeRows",
              ),
            ),
          ),
          listThreadMessageRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadMessages:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadMessages:decodeRows",
              ),
            ),
          ),
          listThreadProposedPlanRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadProposedPlans:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadProposedPlans:decodeRows",
              ),
            ),
          ),
          listThreadPullRequestRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadPullRequests:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadPullRequests:decodeRows",
              ),
            ),
          ),
          listThreadActivityRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadActivities:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadActivities:decodeRows",
              ),
            ),
          ),
          listThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadSessions:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listCheckpointRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listCheckpoints:query",
                "ProjectionSnapshotQuery.getSnapshot:listCheckpoints:decodeRows",
              ),
            ),
          ),
          listLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listLatestTurns:query",
                "ProjectionSnapshotQuery.getSnapshot:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listProjectionState:query",
                "ProjectionSnapshotQuery.getSnapshot:listProjectionState:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(
          ([
            projectRows,
            threadRows,
            messageRows,
            proposedPlanRows,
            pullRequestRows,
            activityRows,
            sessionRows,
            checkpointRows,
            latestTurnRows,
            stateRows,
          ]) =>
            Effect.gen(function* () {
              const messagesByThread = new Map<string, Array<OrchestrationMessage>>();
              const proposedPlansByThread = new Map<string, Array<OrchestrationProposedPlan>>();
              const pullRequestsByThread = groupPullRequestRowsByThread(pullRequestRows);
              const activitiesByThread = new Map<string, Array<OrchestrationThreadActivity>>();
              const checkpointsByThread = new Map<string, Array<OrchestrationCheckpointSummary>>();
              const sessionsByThread = new Map<string, OrchestrationSession>();
              const latestTurnByThread = new Map<string, OrchestrationLatestTurn>();

              let updatedAt: string | null = null;

              for (const row of projectRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of threadRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of stateRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }

              for (const row of messageRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
                const threadMessages = messagesByThread.get(row.threadId) ?? [];
                threadMessages.push({
                  id: row.messageId,
                  role: row.role,
                  text: row.text,
                  ...(row.attachments !== null ? { attachments: row.attachments } : {}),
                  ...(row.context !== null ? { context: row.context } : {}),
                  ...(row.source !== null ? { source: row.source } : {}),
                  turnId: row.turnId,
                  streaming: row.isStreaming === 1,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                });
                messagesByThread.set(row.threadId, threadMessages);
              }

              for (const row of proposedPlanRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
                const threadProposedPlans = proposedPlansByThread.get(row.threadId) ?? [];
                threadProposedPlans.push({
                  id: row.planId,
                  turnId: row.turnId,
                  planMarkdown: row.planMarkdown,
                  implementedAt: row.implementedAt,
                  implementationThreadId: row.implementationThreadId,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                });
                proposedPlansByThread.set(row.threadId, threadProposedPlans);
              }

              for (const row of activityRows) {
                updatedAt = maxIso(updatedAt, row.createdAt);
                const threadActivities = activitiesByThread.get(row.threadId) ?? [];
                threadActivities.push({
                  id: row.activityId,
                  tone: row.tone,
                  kind: row.kind,
                  summary: row.summary,
                  payload: row.payload,
                  turnId: row.turnId,
                  ...(row.sequence !== null ? { sequence: row.sequence } : {}),
                  createdAt: row.createdAt,
                });
                activitiesByThread.set(row.threadId, threadActivities);
              }

              for (const row of checkpointRows) {
                updatedAt = maxIso(updatedAt, row.completedAt);
                const threadCheckpoints = checkpointsByThread.get(row.threadId) ?? [];
                threadCheckpoints.push({
                  turnId: row.turnId,
                  checkpointTurnCount: row.checkpointTurnCount,
                  checkpointRef: row.checkpointRef,
                  status: row.status,
                  files: row.files,
                  assistantMessageId: row.assistantMessageId,
                  completedAt: row.completedAt,
                });
                checkpointsByThread.set(row.threadId, threadCheckpoints);
              }

              for (const row of latestTurnRows) {
                updatedAt = maxIso(updatedAt, row.requestedAt);
                if (row.startedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.startedAt);
                }
                if (row.completedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.completedAt);
                }
                if (latestTurnByThread.has(row.threadId)) {
                  continue;
                }
                latestTurnByThread.set(row.threadId, {
                  turnId: row.turnId,
                  state:
                    row.state === "error"
                      ? "error"
                      : row.state === "interrupted"
                        ? "interrupted"
                        : row.state === "completed"
                          ? "completed"
                          : "running",
                  requestedAt: row.requestedAt,
                  startedAt: row.startedAt,
                  completedAt: row.completedAt,
                  assistantMessageId: row.assistantMessageId,
                  ...(row.sourceProposedPlanThreadId !== null && row.sourceProposedPlanId !== null
                    ? {
                        sourceProposedPlan: {
                          threadId: row.sourceProposedPlanThreadId,
                          planId: row.sourceProposedPlanId,
                        },
                      }
                    : {}),
                });
              }

              for (const row of sessionRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
                sessionsByThread.set(row.threadId, {
                  threadId: row.threadId,
                  status: row.status,
                  providerName: row.providerName,
                  ...(row.providerInstanceId !== null
                    ? { providerInstanceId: row.providerInstanceId }
                    : {}),
                  runtimeMode: row.runtimeMode,
                  activeTurnId: row.activeTurnId,
                  lastError: row.lastError,
                  updatedAt: row.updatedAt,
                });
              }

              const repositoryIdentities = yield* resolveRepositoryIdentitiesForProjects(
                projectRows,
                { includeDeleted: true },
              );

              const projects: ReadonlyArray<OrchestrationProject> = projectRows.map((row) => ({
                id: row.projectId,
                title: row.title,
                workspaceRoot: row.workspaceRoot,
                repositoryIdentity: repositoryIdentities.get(row.projectId) ?? null,
                defaultModelSelection: row.defaultModelSelection,
                defaultThreadEnvMode: row.defaultThreadEnvMode,
                autoPull: row.autoPull === 1,
                faviconPath: row.faviconPath ?? null,
                projectIcon: row.projectIcon ?? null,
                mark: row.mark ?? null,
                orderKey: row.orderKey ?? null,
                ...(row.assistant ? { assistant: row.assistant } : {}),
                scripts: row.scripts,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                deletedAt: row.deletedAt,
              }));

              const threads: ReadonlyArray<OrchestrationThread> = threadRows.map((row) => ({
                id: row.threadId,
                projectId: row.projectId,
                title: row.title,
                modelSelection: row.modelSelection,
                runtimeMode: row.runtimeMode,
                interactionMode: row.interactionMode,
                branch: row.branch,
                worktreePath: row.worktreePath,
                ...mapThreadPullRequests(
                  pullRequestsByThread.get(row.threadId) ?? [],
                  row.projectId,
                  repositoryIdentities.get(row.projectId),
                ),
                branchPullRequest: row.branchPullRequest,
                latestTurn: latestTurnByThread.get(row.threadId) ?? null,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                archivedAt: row.archivedAt,
                ...(row.quietThread ? { quietThread: row.quietThread } : {}),
                settledOverride: row.settledOverride,
                settledAt: row.settledAt,
                unsettledAt: row.unsettledAt,
                snoozedUntil: row.snoozedUntil,
                snoozedAt: row.snoozedAt,
                pinnedAt: row.pinnedAt,
                pinOrderKey: row.pinOrderKey ?? null,
                activeOrderKey: row.activeOrderKey ?? null,
                titleRegeneration: mapTitleRegeneration(row),
                titleState: row.titleState,
                deletedAt: row.deletedAt,
                messages: messagesByThread.get(row.threadId) ?? [],
                proposedPlans: proposedPlansByThread.get(row.threadId) ?? [],
                activities: activitiesByThread.get(row.threadId) ?? [],
                checkpoints: checkpointsByThread.get(row.threadId) ?? [],
                session: sessionsByThread.get(row.threadId) ?? null,
              }));

              const snapshot = {
                snapshotSequence: computeSnapshotSequence(stateRows),
                tasks: yield* listTasks(sql),
                taskIntents: yield* listTaskIntents(sql),
                projects,
                threads,
                updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
              };

              return yield* decodeReadModel(snapshot).pipe(
                Effect.mapError(
                  toPersistenceDecodeError("ProjectionSnapshotQuery.getSnapshot:decodeReadModel"),
                ),
              );
            }),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getSnapshot:query")(error);
        }),
      );

  const getCommandReadModel: ProjectionSnapshotQueryShape["getCommandReadModel"] = () =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listProjects:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listProjects:decodeRows",
              ),
            ),
          ),
          listThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreads:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreads:decodeRows",
              ),
            ),
          ),
          listCommandThreadProposedPlanRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadProposedPlans:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadProposedPlans:decodeRows",
              ),
            ),
          ),
          listThreadPullRequestRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadPullRequests:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadPullRequests:decodeRows",
              ),
            ),
          ),
          listThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadSessions:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listLatestTurns:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listProjectionState:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listProjectionState:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(
          ([
            projectRows,
            threadRows,
            proposedPlanRows,
            pullRequestRows,
            sessionRows,
            latestTurnRows,
            stateRows,
          ]) =>
            Effect.gen(function* () {
              const linkedThreadIds = new Set(pullRequestRows.map((row) => row.threadId));
              const linkedProjectIds = new Set(
                threadRows
                  .filter((row) => linkedThreadIds.has(row.threadId))
                  .map((row) => row.projectId),
              );
              const repositoryIdentities = yield* resolveRepositoryIdentitiesForProjects(
                projectRows.filter((row) => linkedProjectIds.has(row.projectId)),
              );
              let updatedAt: string | null = null;
              const projects: OrchestrationProject[] = [];
              const threads: OrchestrationThread[] = [];

              for (let index = 0; index < projectRows.length; index += 1) {
                const row = projectRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.updatedAt);
                projects.push({
                  id: row.projectId,
                  title: row.title,
                  workspaceRoot: row.workspaceRoot,
                  repositoryIdentity: repositoryIdentities.get(row.projectId) ?? null,
                  defaultModelSelection: row.defaultModelSelection,
                  defaultThreadEnvMode: row.defaultThreadEnvMode,
                  autoPull: row.autoPull === 1,
                  faviconPath: row.faviconPath ?? null,
                  projectIcon: row.projectIcon ?? null,
                  mark: row.mark ?? null,
                  orderKey: row.orderKey ?? null,
                  ...(row.assistant ? { assistant: row.assistant } : {}),
                  scripts: row.scripts,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                  deletedAt: row.deletedAt,
                });
              }
              for (let index = 0; index < threadRows.length; index += 1) {
                const row = threadRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (let index = 0; index < proposedPlanRows.length; index += 1) {
                const row = proposedPlanRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (let index = 0; index < sessionRows.length; index += 1) {
                const row = sessionRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (let index = 0; index < latestTurnRows.length; index += 1) {
                const row = latestTurnRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.requestedAt);
                if (row.startedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.startedAt);
                }
                if (row.completedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.completedAt);
                }
              }
              for (let index = 0; index < stateRows.length; index += 1) {
                const row = stateRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }

              const latestTurnByThread = new Map<string, OrchestrationLatestTurn>();
              for (let index = 0; index < latestTurnRows.length; index += 1) {
                const row = latestTurnRows[index];
                if (!row) {
                  continue;
                }
                latestTurnByThread.set(row.threadId, mapLatestTurn(row));
              }
              const proposedPlansByThread = new Map<string, Array<OrchestrationProposedPlan>>();
              const pullRequestsByThread = groupPullRequestRowsByThread(pullRequestRows);
              const sessionByThread = new Map<string, OrchestrationSession>();

              for (let index = 0; index < sessionRows.length; index += 1) {
                const row = sessionRows[index];
                if (!row) {
                  continue;
                }
                sessionByThread.set(row.threadId, mapSessionRow(row));
              }

              for (let index = 0; index < proposedPlanRows.length; index += 1) {
                const row = proposedPlanRows[index];
                if (!row) {
                  continue;
                }
                const threadProposedPlans = proposedPlansByThread.get(row.threadId) ?? [];
                threadProposedPlans.push(mapCommandProposedPlanRow(row));
                proposedPlansByThread.set(row.threadId, threadProposedPlans);
              }

              for (let index = 0; index < threadRows.length; index += 1) {
                const row = threadRows[index];
                if (!row) {
                  continue;
                }
                threads.push({
                  id: row.threadId,
                  projectId: row.projectId,
                  title: row.title,
                  modelSelection: row.modelSelection,
                  runtimeMode: row.runtimeMode,
                  interactionMode: row.interactionMode,
                  branch: row.branch,
                  worktreePath: row.worktreePath,
                  ...mapThreadPullRequests(
                    pullRequestsByThread.get(row.threadId) ?? [],
                    row.projectId,
                    repositoryIdentities.get(row.projectId),
                  ),
                  branchPullRequest: row.branchPullRequest,
                  latestTurn: latestTurnByThread.get(row.threadId) ?? null,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                  archivedAt: row.archivedAt,
                  ...(row.quietThread ? { quietThread: row.quietThread } : {}),
                  settledOverride: row.settledOverride,
                  settledAt: row.settledAt,
                  unsettledAt: row.unsettledAt,
                  snoozedUntil: row.snoozedUntil,
                  snoozedAt: row.snoozedAt,
                  pinnedAt: row.pinnedAt,
                  pinOrderKey: row.pinOrderKey ?? null,
                  activeOrderKey: row.activeOrderKey ?? null,
                  titleRegeneration: mapTitleRegeneration(row),
                  titleState: row.titleState,
                  deletedAt: row.deletedAt,
                  messages: [],
                  proposedPlans: proposedPlansByThread.get(row.threadId) ?? [],
                  activities: [],
                  checkpoints: [],
                  session: sessionByThread.get(row.threadId) ?? null,
                });
              }

              return {
                snapshotSequence: computeSnapshotSequence(stateRows),
                tasks: yield* listTasks(sql),
                taskIntents: yield* listTaskIntents(sql),
                projects,
                threads,
                updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
              } satisfies OrchestrationReadModel;
            }),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getCommandReadModel:query")(error);
        }),
      );

  /** The thread as a shell list shows it. */
  const mapThreadShell = (
    { thread: row, turn, session, sessionStop }: typeof ShellCoreRow.Type,
    pullRequests: ReadonlyArray<ThreadPullRequestLink>,
    identity: OrchestrationProject["repositoryIdentity"] | undefined,
  ): OrchestrationThreadShell => ({
    id: row.threadId,
    projectId: row.projectId,
    title: row.title,
    modelSelection: row.modelSelection,
    runtimeMode: row.runtimeMode,
    interactionMode: row.interactionMode,
    branch: row.branch,
    worktreePath: row.worktreePath,
    branchPullRequest: row.branchPullRequest,
    ...mapThreadPullRequests(pullRequests, row.projectId, identity),
    latestTurn: turn ? mapLatestTurn(turn) : null,
    ...shellNotice(turn ?? undefined, row),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    archivedAt: row.archivedAt,
    ...(row.quietThread ? { quietThread: row.quietThread } : {}),
    settledOverride: row.settledOverride,
    settledAt: row.settledAt,
    unsettledAt: row.unsettledAt,
    snoozedUntil: row.snoozedUntil,
    snoozedAt: row.snoozedAt,
    pinnedAt: row.pinnedAt,
    ...(row.createdByThreadId ? { createdByThreadId: row.createdByThreadId } : {}),
    pinOrderKey: row.pinOrderKey ?? null,
    activeOrderKey: row.activeOrderKey ?? null,
    titleRegeneration: mapTitleRegeneration(row),
    titleState: row.titleState,
    session: session ? mapSessionRow(session) : null,
    ...(sessionStop ? { sessionStop } : {}),
    latestUserMessageAt: row.latestUserMessageAt,
    hasPendingApprovals: row.pendingApprovalCount > 0,
    hasPendingUserInput: row.pendingUserInputCount > 0,
    hasActionableProposedPlan: row.hasActionableProposedPlan > 0,
    backgroundLiveness: threadBackgroundLiveness.getThreadBackgroundLiveness(row.threadId),
    planProgress: threadPlanProgress.getThreadPlanProgress(row.threadId),
  });

  const getShellSnapshot: ProjectionSnapshotQueryShape["getShellSnapshot"] = (options) => {
    const unsettledOnly = options?.unsettledOnly === true;
    return sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listProjects:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listProjects:decodeRows",
              ),
            ),
          ),
          listShellCoreRows({ unsettledOnly }).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listThreads:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listThreads:decodeRows",
              ),
            ),
          ),
          listActiveThreadPullRequestRows({ unsettledOnly }).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listThreadPullRequests:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listThreadPullRequests:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listProjectionState:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listProjectionState:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(([projectRows, threadRows, pullRequestRows, stateRows]) =>
          Effect.gen(function* () {
            let updatedAt: string | null = null;
            for (const row of projectRows) {
              updatedAt = maxIso(updatedAt, row.updatedAt);
            }
            for (const { thread, turn, session } of threadRows) {
              updatedAt = maxIso(updatedAt, thread.updatedAt);
              if (session) updatedAt = maxIso(updatedAt, session.updatedAt);
              if (turn) {
                updatedAt = maxIso(updatedAt, turn.requestedAt);
                if (turn.startedAt) updatedAt = maxIso(updatedAt, turn.startedAt);
                if (turn.completedAt) updatedAt = maxIso(updatedAt, turn.completedAt);
              }
            }
            for (const row of stateRows) {
              updatedAt = maxIso(updatedAt, row.updatedAt);
            }

            const activeProjectRows = projectRows.filter((row) => row.deletedAt === null);
            const [repositoryIdentities, statusPlacements] = yield* Effect.all(
              [
                resolveRepositoryIdentitiesForProjects(activeProjectRows),
                placementsFor(activeProjectRows),
              ],
              { concurrency: "unbounded" },
            );
            const pullRequestsByThread = groupPullRequestRowsByThread(pullRequestRows);
            const snapshot = {
              snapshotSequence: computeSnapshotSequence(stateRows),
              tasks: yield* listTasks(sql),
              taskIntents: yield* listTaskIntents(sql),
              projects: Arr.filterMap(projectRows, (row) =>
                row.deletedAt === null
                  ? Result.succeed(
                      mapProjectShellRow(
                        row,
                        repositoryIdentities.get(row.projectId) ?? null,
                        statusPlacements,
                      ),
                    )
                  : Result.failVoid,
              ),
              threads: threadRows.map((row) =>
                mapThreadShell(
                  row,
                  pullRequestsByThread.get(row.thread.threadId) ?? [],
                  repositoryIdentities.get(row.thread.projectId),
                ),
              ),
              updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
            };

            return yield* decodeShellSnapshot(snapshot).pipe(
              Effect.mapError(
                toPersistenceDecodeError(
                  "ProjectionSnapshotQuery.getShellSnapshot:decodeShellSnapshot",
                ),
              ),
            );
          }),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getShellSnapshot:query")(error);
        }),
      );
  };

  const getArchivedShellSnapshot: ProjectionSnapshotQueryShape["getArchivedShellSnapshot"] = () =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listProjects:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listProjects:decodeRows",
              ),
            ),
          ),
          listArchivedThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreads:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreads:decodeRows",
              ),
            ),
          ),
          listArchivedThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreadSessions:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listArchivedThreadPullRequestRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreadPullRequests:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreadPullRequests:decodeRows",
              ),
            ),
          ),
          listArchivedLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listLatestTurns:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listProjectionState:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listProjectionState:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(
          ([projectRows, threadRows, sessionRows, pullRequestRows, latestTurnRows, stateRows]) =>
            Effect.gen(function* () {
              let updatedAt: string | null = null;
              for (const row of projectRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of threadRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of sessionRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of latestTurnRows) {
                updatedAt = maxIso(updatedAt, row.requestedAt);
                if (row.startedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.startedAt);
                }
                if (row.completedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.completedAt);
                }
              }
              for (const row of stateRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }

              const pullRequestsByThread = groupPullRequestRowsByThread(pullRequestRows);
              const activeProjectIds = new Set(threadRows.map((row) => row.projectId));
              const activeProjectRows = projectRows.filter(
                (row) => row.deletedAt === null && activeProjectIds.has(row.projectId),
              );
              const [repositoryIdentities, statusPlacements] = yield* Effect.all(
                [
                  resolveRepositoryIdentitiesForProjects(activeProjectRows),
                  placementsFor(activeProjectRows),
                ],
                { concurrency: "unbounded" },
              );
              const latestTurnByThread = new Map(
                latestTurnRows.map((row) => [row.threadId, mapLatestTurn(row)] as const),
              );
              const sessionByThread = new Map(
                sessionRows.map((row) => [row.threadId, mapSessionRow(row)] as const),
              );
              const snapshot = {
                snapshotSequence: computeSnapshotSequence(stateRows),
                projects: Arr.filterMap(projectRows, (row) =>
                  row.deletedAt === null && activeProjectIds.has(row.projectId)
                    ? Result.succeed(
                        mapProjectShellRow(
                          row,
                          repositoryIdentities.get(row.projectId) ?? null,
                          statusPlacements,
                        ),
                      )
                    : Result.failVoid,
                ),
                threads: threadRows.map((row): OrchestrationThreadShell => ({
                  id: row.threadId,
                  projectId: row.projectId,
                  title: row.title,
                  modelSelection: row.modelSelection,
                  runtimeMode: row.runtimeMode,
                  interactionMode: row.interactionMode,
                  branch: row.branch,
                  worktreePath: row.worktreePath,
                  branchPullRequest: row.branchPullRequest,
                  ...mapThreadPullRequests(
                    pullRequestsByThread.get(row.threadId) ?? [],
                    row.projectId,
                    repositoryIdentities.get(row.projectId),
                  ),
                  latestTurn: latestTurnByThread.get(row.threadId) ?? null,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                  archivedAt: row.archivedAt,
                  ...(row.quietThread ? { quietThread: row.quietThread } : {}),
                  settledOverride: row.settledOverride,
                  settledAt: row.settledAt,
                  unsettledAt: row.unsettledAt,
                  snoozedUntil: row.snoozedUntil,
                  snoozedAt: row.snoozedAt,
                  pinnedAt: row.pinnedAt,
                  ...(row.createdByThreadId ? { createdByThreadId: row.createdByThreadId } : {}),
                  pinOrderKey: row.pinOrderKey ?? null,
                  activeOrderKey: row.activeOrderKey ?? null,
                  titleRegeneration: mapTitleRegeneration(row),
                  titleState: row.titleState,
                  session: sessionByThread.get(row.threadId) ?? null,
                  latestUserMessageAt: row.latestUserMessageAt,
                  hasPendingApprovals: row.pendingApprovalCount > 0,
                  hasPendingUserInput: row.pendingUserInputCount > 0,
                  hasActionableProposedPlan: row.hasActionableProposedPlan > 0,
                  backgroundLiveness: threadBackgroundLiveness.getThreadBackgroundLiveness(
                    row.threadId,
                  ),
                  planProgress: threadPlanProgress.getThreadPlanProgress(row.threadId),
                })),
                updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
              };

              return yield* decodeShellSnapshot(snapshot).pipe(
                Effect.mapError(
                  toPersistenceDecodeError(
                    "ProjectionSnapshotQuery.getArchivedShellSnapshot:decodeShellSnapshot",
                  ),
                ),
              );
            }),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getArchivedShellSnapshot:query")(
            error,
          );
        }),
      );

  const getSnapshotSequence: ProjectionSnapshotQueryShape["getSnapshotSequence"] = () =>
    listProjectionStateRows(undefined).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getSnapshotSequence:query",
          "ProjectionSnapshotQuery.getSnapshotSequence:decodeRows",
        ),
      ),
      Effect.map((stateRows) => ({
        snapshotSequence: computeSnapshotSequence(stateRows),
      })),
    );

  const getCounts: ProjectionSnapshotQueryShape["getCounts"] = () =>
    readProjectionCounts(undefined).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getCounts:query",
          "ProjectionSnapshotQuery.getCounts:decodeRow",
        ),
      ),
      Effect.map((row): ProjectionSnapshotCounts => ({
        projectCount: row.projectCount,
        threadCount: row.threadCount,
      })),
    );

  const getEventReplayStats: ProjectionSnapshotQueryShape["getEventReplayStats"] = (input) =>
    readEventReplayStats(input).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getEventReplayStats:query",
          "ProjectionSnapshotQuery.getEventReplayStats:decodeRow",
        ),
      ),
      Effect.map((row): ProjectionEventReplayStats => ({
        eventCount: row.eventCount,
        payloadBytes: row.payloadBytes,
      })),
    );

  const searchThreads: ProjectionSnapshotQueryShape["searchThreads"] = Effect.fn(
    "ProjectionSnapshotQuery.searchThreads",
  )(function* (input) {
    const escapedQuery = escapeLikePattern(input.query);
    const rows = yield* searchActiveThreadRows({
      pattern: `%${escapedQuery}%`,
      limit: input.limit ?? 50,
    }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.searchThreads:query",
          "ProjectionSnapshotQuery.searchThreads:decodeRows",
        ),
      ),
    );
    const matches = yield* Effect.forEach(rows, (row) =>
      Effect.map(
        row.source === "user"
          ? Effect.succeed(shownQuestion(row.messageId, row.matchText))
          : shownReply(sql, row.threadId, row.matchText),
        (text) => ({ row, text }),
      ),
    );
    const query = foldAsciiCase(input.query);
    return {
      matches: matches
        // A match in text the user never sees is no match.
        .filter(({ row, text }) => text === row.matchText || foldAsciiCase(text).includes(query))
        .map(({ row, text }) => ({
          threadId: row.threadId,
          projectId: row.projectId,
          source: row.source,
          snippet: buildSearchSnippet(text, input.query),
          messageCreatedAt: row.messageCreatedAt,
        })),
    };
  });

  const getActiveProjectByWorkspaceRoot: ProjectionSnapshotQueryShape["getActiveProjectByWorkspaceRoot"] =
    (workspaceRoot) =>
      getActiveProjectRowByWorkspaceRoot({ workspaceRoot }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getActiveProjectByWorkspaceRoot:query",
            "ProjectionSnapshotQuery.getActiveProjectByWorkspaceRoot:decodeRow",
          ),
        ),
        Effect.flatMap((option) =>
          Option.isNone(option)
            ? Effect.succeed(Option.none<OrchestrationProject>())
            : repositoryIdentityResolver.resolve(option.value.workspaceRoot).pipe(
                Effect.map((repositoryIdentity) =>
                  Option.some({
                    id: option.value.projectId,
                    title: option.value.title,
                    workspaceRoot: option.value.workspaceRoot,
                    repositoryIdentity,
                    defaultModelSelection: option.value.defaultModelSelection,
                    defaultThreadEnvMode: option.value.defaultThreadEnvMode,
                    autoPull: option.value.autoPull === 1,
                    faviconPath: option.value.faviconPath ?? null,
                    projectIcon: option.value.projectIcon ?? null,
                    mark: option.value.mark ?? null,
                    orderKey: option.value.orderKey ?? null,
                    ...(option.value.assistant ? { assistant: option.value.assistant } : {}),
                    scripts: option.value.scripts,
                    createdAt: option.value.createdAt,
                    updatedAt: option.value.updatedAt,
                    deletedAt: option.value.deletedAt,
                  } satisfies OrchestrationProject),
                ),
              ),
        ),
      );

  const getActiveThreadTitles: ProjectionSnapshotQueryShape["getActiveThreadTitles"] = (
    projectId,
  ) =>
    listActiveThreadTitleRows({ projectId }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getActiveThreadTitles:query",
          "ProjectionSnapshotQuery.getActiveThreadTitles:decodeRows",
        ),
      ),
    );

  const getActiveThreadShells: ProjectionSnapshotQueryShape["getActiveThreadShells"] = (input) => {
    if (input.threadIds?.length === 0) return Effect.succeed([]);
    const request = { ...input, unsettledOnly: false };
    return sql
      .withTransaction(
        Effect.all([listShellCoreRows(request), listActiveThreadPullRequestRows(request)]),
      )
      .pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getActiveThreadShells:query",
            "ProjectionSnapshotQuery.getActiveThreadShells:decodeRows",
          ),
        ),
        Effect.flatMap(([threadRows, pullRequestRows]) =>
          Effect.gen(function* () {
            // Only a linked pull request needs the Project's repository.
            const project =
              pullRequestRows.length === 0
                ? undefined
                : (yield* getProjectRepositories([input.projectId]))[0];
            const pullRequestsByThread = groupPullRequestRowsByThread(pullRequestRows);
            return threadRows.map((row) =>
              mapThreadShell(
                row,
                pullRequestsByThread.get(row.thread.threadId) ?? [],
                project?.repositoryIdentity,
              ),
            );
          }),
        ),
      );
  };

  const getProjectShells: ProjectionSnapshotQueryShape["getProjectShells"] = (projectIds) => {
    if (projectIds?.length === 0) return Effect.succeed([]);
    return listProjectRows({ activeOnly: true, projectIds }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getProjectShells:query",
          "ProjectionSnapshotQuery.getProjectShells:decodeRows",
        ),
      ),
      Effect.flatMap((projects) =>
        Effect.all([resolveRepositoryIdentitiesForProjects(projects), placementsFor(projects)], {
          concurrency: "unbounded",
        }).pipe(
          Effect.map(([identities, records]) =>
            projects.map((row) =>
              mapProjectShellRow(row, identities.get(row.projectId) ?? null, records),
            ),
          ),
        ),
      ),
    );
  };

  const getProjectRepositories: ProjectionSnapshotQueryShape["getProjectRepositories"] = (
    projectIds,
  ) => {
    if (projectIds?.length === 0) return Effect.succeed([]);
    return listActiveProjectRepositoryRows({ projectIds }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getProjectRepositories:query",
          "ProjectionSnapshotQuery.getProjectRepositories:decodeRows",
        ),
      ),
      Effect.flatMap((projects) =>
        resolveRepositoryIdentitiesForProjects(projects).pipe(
          Effect.map((identities) =>
            projects.map((row) => ({
              id: row.projectId,
              title: row.title,
              workspaceRoot: row.workspaceRoot,
              repositoryIdentity: identities.get(row.projectId) ?? null,
            })),
          ),
        ),
      ),
    );
  };

  const getProjectShellById: ProjectionSnapshotQueryShape["getProjectShellById"] = (projectId) =>
    getActiveProjectRowById({ projectId }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getProjectShellById:query",
          "ProjectionSnapshotQuery.getProjectShellById:decodeRow",
        ),
      ),
      Effect.flatMap((option) =>
        Option.isNone(option)
          ? Effect.succeed(Option.none<OrchestrationProjectShell>())
          : Effect.all(
              [
                repositoryIdentityResolver.resolve(option.value.workspaceRoot),
                placementsFor([option.value]),
              ],
              { concurrency: "unbounded" },
            ).pipe(
              Effect.map(([repositoryIdentity, records]) =>
                Option.some(mapProjectShellRow(option.value, repositoryIdentity, records)),
              ),
            ),
      ),
    );

  const getFirstActiveThreadIdByProjectId: ProjectionSnapshotQueryShape["getFirstActiveThreadIdByProjectId"] =
    (projectId) =>
      getFirstActiveThreadIdByProject({ projectId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getFirstActiveThreadIdByProjectId:query",
            "ProjectionSnapshotQuery.getFirstActiveThreadIdByProjectId:decodeRow",
          ),
        ),
        Effect.map(Option.map((row) => row.threadId)),
      );

  const getImportedAgentSessionSources: ProjectionSnapshotQueryShape["getImportedAgentSessionSources"] =
    Effect.fn("ProjectionSnapshotQuery.getImportedAgentSessionSources")(function* (projectId) {
      const rows = yield* listImportedAgentSessionSourceRows({ projectId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getImportedAgentSessionSources:query",
            "ProjectionSnapshotQuery.getImportedAgentSessionSources:decodeRows",
          ),
        ),
      );
      return rows.flatMap((row) => {
        const payload = decodeImportedTranscriptsPayload(row.runtimePayload);
        if (Option.isNone(payload)) return [];
        return payload.value.importedTranscripts.flatMap((entry) => {
          const source = decodeAgentSessionImportSource(entry);
          if (
            Option.isNone(source) ||
            row.threadId !==
              `import:${source.value.providerInstanceId}:${source.value.providerSessionId}`
          ) {
            return [];
          }
          return [{ threadId: row.threadId, source: source.value }];
        });
      });
    });

  const getThreadCheckpointContext: ProjectionSnapshotQueryShape["getThreadCheckpointContext"] = (
    threadId,
  ) =>
    Effect.gen(function* () {
      const threadRow = yield* getThreadCheckpointContextThreadRow({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadCheckpointContext:getThread:query",
            "ProjectionSnapshotQuery.getThreadCheckpointContext:getThread:decodeRow",
          ),
        ),
      );
      if (Option.isNone(threadRow)) {
        return Option.none<ProjectionThreadCheckpointContext>();
      }

      const checkpointRows = yield* listCheckpointRowsByThread({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadCheckpointContext:listCheckpoints:query",
            "ProjectionSnapshotQuery.getThreadCheckpointContext:listCheckpoints:decodeRows",
          ),
        ),
      );

      return Option.some({
        threadId: threadRow.value.threadId,
        projectId: threadRow.value.projectId,
        workspaceRoot: threadRow.value.workspaceRoot,
        worktreePath: threadRow.value.worktreePath,
        checkpoints: checkpointRows.map((row): OrchestrationCheckpointSummary => ({
          turnId: row.turnId,
          checkpointTurnCount: row.checkpointTurnCount,
          checkpointRef: row.checkpointRef,
          status: row.status,
          files: row.files,
          assistantMessageId: row.assistantMessageId,
          completedAt: row.completedAt,
        })),
      });
    });

  const getFullThreadDiffContext: NonNullable<
    ProjectionSnapshotQueryShape["getFullThreadDiffContext"]
  > = (threadId, toTurnCount) =>
    Effect.gen(function* () {
      const row = yield* getFullThreadDiffContextRow({
        threadId,
        checkpointTurnCount: toTurnCount,
      }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getFullThreadDiffContext:query",
            "ProjectionSnapshotQuery.getFullThreadDiffContext:decodeRow",
          ),
        ),
      );
      if (Option.isNone(row)) {
        return Option.none<ProjectionFullThreadDiffContext>();
      }

      return Option.some({
        threadId: row.value.threadId,
        projectId: row.value.projectId,
        workspaceRoot: row.value.workspaceRoot,
        worktreePath: row.value.worktreePath,
        latestCheckpointTurnCount: row.value.latestCheckpointTurnCount ?? 0,
        toCheckpointRef: row.value.toCheckpointRef,
      });
    });

  const getThreadShellById: ProjectionSnapshotQueryShape["getThreadShellById"] = (
    threadId,
    handoff,
  ) =>
    Effect.gen(function* () {
      const threadRow = yield* getShellCoreRow({ threadId, handoff }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadShellById:query",
            "ProjectionSnapshotQuery.getThreadShellById:decode",
          ),
        ),
      );
      if (Option.isNone(threadRow)) return Option.none<OrchestrationThreadShell>();
      const { thread: row, turn, session, sessionStop, hasLinks } = threadRow.value;
      const pullRequestRows = hasLinks
        ? yield* listThreadPullRequestRowsByThread({ threadId }).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getThreadShellById:listPullRequests:query",
                "ProjectionSnapshotQuery.getThreadShellById:listPullRequests:decodeRows",
              ),
            ),
          )
        : [];
      return Option.some({
        id: row.threadId,
        projectId: row.projectId,
        title: row.title,
        modelSelection: row.modelSelection,
        runtimeMode: row.runtimeMode,
        interactionMode: row.interactionMode,
        branch: row.branch,
        worktreePath: row.worktreePath,
        ...mapThreadPullRequests(
          pullRequestRows.map(mapPullRequestRow),
          row.projectId,
          pullRequestRows.length === 0
            ? null
            : yield* getActiveProjectRowById({ projectId: row.projectId }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getThreadShellById:getProject:query",
                    "ProjectionSnapshotQuery.getThreadShellById:getProject:decodeRow",
                  ),
                ),
                Effect.flatMap((projectRow) =>
                  Option.isNone(projectRow)
                    ? Effect.succeed(null)
                    : repositoryIdentityResolver.resolve(projectRow.value.workspaceRoot),
                ),
              ),
        ),
        branchPullRequest: row.branchPullRequest,
        latestTurn: turn ? mapLatestTurn(turn) : null,
        ...shellNotice(turn ?? undefined, row),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        archivedAt: row.archivedAt,
        ...(row.quietThread ? { quietThread: row.quietThread } : {}),
        settledOverride: row.settledOverride,
        settledAt: row.settledAt,
        unsettledAt: row.unsettledAt,
        snoozedUntil: row.snoozedUntil,
        snoozedAt: row.snoozedAt,
        pinnedAt: row.pinnedAt,
        ...(row.createdByThreadId ? { createdByThreadId: row.createdByThreadId } : {}),
        pinOrderKey: row.pinOrderKey ?? null,
        activeOrderKey: row.activeOrderKey ?? null,
        titleRegeneration: mapTitleRegeneration(row),
        titleState: row.titleState,
        session: session ? mapSessionRow(session) : null,
        ...(sessionStop ? { sessionStop } : {}),
        latestUserMessageAt: row.latestUserMessageAt,
        hasPendingApprovals: row.pendingApprovalCount > 0,
        hasPendingUserInput: row.pendingUserInputCount > 0,
        hasActionableProposedPlan: row.hasActionableProposedPlan > 0,
        backgroundLiveness: threadBackgroundLiveness.getThreadBackgroundLiveness(row.threadId),
        planProgress: threadPlanProgress.getThreadPlanProgress(row.threadId),
      } satisfies OrchestrationThreadShell);
    });

  const getThreadRuntimeContext: ProjectionSnapshotQueryShape["getThreadRuntimeContext"] =
    Effect.fn("ProjectionSnapshotQuery.getThreadRuntimeContext")(function* (threadId) {
      const context = yield* getThreadRuntimeContextRow({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadRuntimeContext:query",
            "ProjectionSnapshotQuery.getThreadRuntimeContext:decodeRow",
          ),
        ),
      );
      return Option.map(context, (row) => ({
        id: row.id,
        projectId: row.projectId,
        title: row.title,
        titleState: row.titleState,
        session: row.session === null ? null : mapSessionRow(row.session),
      }));
    });

  const getTurnStartMessage: ProjectionSnapshotQueryShape["getTurnStartMessage"] = Effect.fn(
    "ProjectionSnapshotQuery.getTurnStartMessage",
  )(function* (input) {
    const message = yield* getTurnStartMessageRow(input).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getTurnStartMessage:query",
          "ProjectionSnapshotQuery.getTurnStartMessage:decodeRow",
        ),
      ),
    );
    return Option.map(message, (row) => ({
      message: {
        id: row.messageId,
        role: row.role,
        text: row.text,
        turnId: row.turnId,
        streaming: row.isStreaming === 1,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        ...(row.attachments !== null ? { attachments: row.attachments } : {}),
        ...(row.context !== null ? { context: row.context } : {}),
        ...(row.source !== null ? { source: row.source } : {}),
      },
      hasOtherUserMessages: row.hasOtherUserMessages === 1,
      ...(row.handoffTranscript ? { handoffTranscript: row.handoffTranscript } : {}),
    }));
  });

  // Sentinel for the unbounded newest end; "~" sorts after any ISO timestamp.
  const ANCHOR_UNBOUNDED = "~";

  // Contiguous turn range bounding a windowed detail read; undefined loads the
  // full thread. Resolved from a window request inside the snapshot
  // transaction (see getThreadDetailSnapshot).
  interface ThreadDetailBounds {
    readonly minAnchorAt: string;
    readonly minTurnKey: string;
    readonly beforeAnchorAt: string;
    readonly beforeTurnKey: string;
  }

  type ThreadDetailActivityRead =
    | {
        readonly mode: "raw";
        readonly query?: ProjectionThreadDetailQuery;
      }
    | {
        readonly mode: "client";
        readonly includeArchived?: boolean;
      };

  const listProjectedThreadActivities = Effect.fn(
    "ProjectionSnapshotQuery.listProjectedThreadActivities",
  )(function* (threadId: ThreadId, bounds: ThreadDetailBounds | undefined) {
    const [activityIdRows, pinnedActivityIdRows] = yield* Effect.all([
      (bounds === undefined
        ? listThreadActivityIdsByThread({ threadId })
        : listThreadActivityIdsByThreadWindow({ threadId, ...bounds })
      ).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadDetailById:listActivityIds:query",
            "ProjectionSnapshotQuery.getThreadDetailById:listActivityIds:decodeRows",
          ),
        ),
      ),
      listPinnedThreadActivityIdsByThread({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadDetailById:listPinnedActivityIds:query",
            "ProjectionSnapshotQuery.getThreadDetailById:listPinnedActivityIds:decodeRows",
          ),
        ),
      ),
    ]);
    const activityIds = [
      ...new Set([...activityIdRows, ...pinnedActivityIdRows].map(({ activityId }) => activityId)),
    ];
    const activities: OrchestrationThreadActivity[] = [];

    for (
      let offset = 0;
      offset < activityIds.length;
      offset += THREAD_DETAIL_ACTIVITY_PAYLOAD_BATCH_SIZE
    ) {
      const batchIds = activityIds.slice(
        offset,
        offset + THREAD_DETAIL_ACTIVITY_PAYLOAD_BATCH_SIZE,
      );
      const batchRows = yield* listThreadActivityRowsByIds({ activityIds: batchIds }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadDetailById:listActivityPayloadBatch:query",
            "ProjectionSnapshotQuery.getThreadDetailById:listActivityPayloadBatch:decodeRows",
          ),
        ),
      );
      for (const row of batchRows) {
        activities.push(projectActivityPayload(mapThreadActivityRow(row)));
      }
    }

    return activities.toSorted(
      (left, right) =>
        (left.sequence ?? -1) - (right.sequence ?? -1) ||
        left.createdAt.localeCompare(right.createdAt) ||
        left.id.localeCompare(right.id),
    );
  });

  const readThreadDetailCore = (
    threadId: ThreadId,
    bounds: ThreadDetailBounds | undefined,
    activityRead: ThreadDetailActivityRead = { mode: "raw" },
    handoff?: HandoffReadScope,
  ) =>
    Effect.gen(function* () {
      const threadRow = yield* getActiveThreadRowById({
        threadId,
        handoff,
        includeArchived:
          activityRead.mode === "raw"
            ? activityRead.query?.includeArchived === true
            : activityRead.includeArchived === true,
      }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadDetailById:getThread:query",
            "ProjectionSnapshotQuery.getThreadDetailById:getThread:decodeRow",
          ),
        ),
      );

      if (Option.isNone(threadRow)) {
        return Option.none();
      }

      const olderPage =
        bounds !== undefined && bounds.beforeAnchorAt !== ANCHOR_UNBOUNDED ? bounds : undefined;
      const messageTurnId =
        activityRead.mode === "raw" ? activityRead.query?.messageTurnId : undefined;
      const activitiesEffect =
        activityRead.mode === "client"
          ? listProjectedThreadActivities(threadId, bounds)
          : Effect.all([
              (activityRead.query?.activityKinds === undefined
                ? bounds === undefined
                  ? listThreadActivityRowsByThread({ threadId })
                  : listThreadActivityRowsByThreadWindow({ threadId, ...bounds })
                : activityRead.query.activityKinds.length === 0
                  ? Effect.succeed([])
                  : listThreadActivityRowsByThreadAndKinds({
                      threadId,
                      activityKinds: activityRead.query.activityKinds,
                    })
              ).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getThreadDetailById:listActivities:query",
                    "ProjectionSnapshotQuery.getThreadDetailById:listActivities:decodeRows",
                  ),
                ),
              ),
              activityRead.query?.activityKinds === undefined
                ? listPinnedThreadActivityRowsByThread({ threadId }).pipe(
                    Effect.mapError(
                      toPersistenceSqlOrDecodeError(
                        "ProjectionSnapshotQuery.getThreadDetailById:listPinnedActivities:query",
                        "ProjectionSnapshotQuery.getThreadDetailById:listPinnedActivities:decodeRows",
                      ),
                    ),
                  )
                : Effect.succeed([]),
            ]).pipe(
              Effect.map(([activityRows, pinnedActivityRows]) =>
                [
                  ...new Map(
                    [...activityRows, ...pinnedActivityRows].map(
                      (row) => [row.activityId, row] as const,
                    ),
                  ).values(),
                ]
                  .toSorted(
                    (left, right) =>
                      (left.sequence ?? -1) - (right.sequence ?? -1) ||
                      left.createdAt.localeCompare(right.createdAt) ||
                      left.activityId.localeCompare(right.activityId),
                  )
                  .map(mapThreadActivityRow),
              ),
            );

      const [
        messageRows,
        proposedPlanRows,
        pullRequestRows,
        activities,
        checkpointRows,
        latestTurnRow,
        sessionRow,
      ] = yield* Effect.all([
        (bounds === undefined
          ? messageTurnId === null
            ? Effect.succeed([])
            : listThreadMessageRowsByThread({
                threadId,
                ...(messageTurnId === undefined ? {} : { turnId: messageTurnId }),
              })
          : listThreadMessageRowsByThreadWindow({ threadId, ...bounds })
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listMessages:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listMessages:decodeRows",
            ),
          ),
        ),
        (olderPage === undefined
          ? listThreadProposedPlanRowsByThread({ threadId })
          : listThreadProposedPlanRowsByThreadWindow({ threadId, ...olderPage })
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listPlans:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listPlans:decodeRows",
            ),
          ),
        ),
        listThreadPullRequestRowsByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listPullRequests:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listPullRequests:decodeRows",
            ),
          ),
        ),
        activitiesEffect,
        (olderPage === undefined
          ? listCheckpointRowsByThread({ threadId })
          : listCheckpointRowsByThreadWindow({ threadId, ...olderPage })
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listCheckpoints:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listCheckpoints:decodeRows",
            ),
          ),
        ),
        getLatestTurnRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:getLatestTurn:query",
              "ProjectionSnapshotQuery.getThreadDetailById:getLatestTurn:decodeRow",
            ),
          ),
        ),
        getThreadSessionRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:getSession:query",
              "ProjectionSnapshotQuery.getThreadDetailById:getSession:decodeRow",
            ),
          ),
        ),
      ]);

      // Only look up the project's workspaceRoot when the thread has linked PRs;
      // repository identity resolution runs outside the SQLite transaction.
      const projectWorkspaceRoot =
        pullRequestRows.length === 0
          ? null
          : Option.match(
              yield* getActiveProjectRowById({ projectId: threadRow.value.projectId }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getThreadDetailById:getProject:query",
                    "ProjectionSnapshotQuery.getThreadDetailById:getProject:decodeRow",
                  ),
                ),
              ),
              {
                onNone: () => null,
                onSome: (projectRow) => projectRow.workspaceRoot,
              },
            );

      // Resolve the page's original turn requests independently of the bounded
      // activity disclosure. Older replies must stay quiet after a reconnect.
      const agentTurnIds = new Map<string, boolean>();
      if (threadRow.value.quietThread && messageRows.length) {
        const ids = [...new Set(messageRows.flatMap((row) => (row.turnId ? [row.turnId] : [])))];
        const rows = yield* quietTurnRows(sql, threadId, ids).pipe(
          Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.quietTurns")),
        );
        for (const row of rows) agentTurnIds.set(row.turnId, !row.direct);
      }
      return Option.some({
        threadRow: threadRow.value,
        agentTurnIds,
        projectWorkspaceRoot,
        messageRows,
        proposedPlanRows,
        pullRequestRows,
        activities,
        checkpointRows,
        latestTurnRow,
        sessionRow,
        clientActivitiesProjected: activityRead.mode === "client",
      });
    });

  const finalizeThreadDetail = (
    core: Effect.Success<ReturnType<typeof readThreadDetailCore>> extends Option.Option<infer T>
      ? T
      : never,
  ): Effect.Effect<OrchestrationThread, ProjectionRepositoryError> =>
    Effect.gen(function* () {
      const repositoryIdentity =
        core.pullRequestRows.length === 0 || core.projectWorkspaceRoot === null
          ? null
          : yield* repositoryIdentityResolver.resolve(core.projectWorkspaceRoot);

      const evidence =
        core.threadRow.quietThread && dbPath && dbPath !== ":memory:"
          ? yield* Effect.try(() =>
              readQuietPage(dbPath + ".quiet", core.threadRow.threadId, core.messageRows),
            ).pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
      const thread = {
        id: core.threadRow.threadId,
        projectId: core.threadRow.projectId,
        title: core.threadRow.title,
        modelSelection: core.threadRow.modelSelection,
        runtimeMode: core.threadRow.runtimeMode,
        interactionMode: core.threadRow.interactionMode,
        branch: core.threadRow.branch,
        worktreePath: core.threadRow.worktreePath,
        ...mapThreadPullRequests(
          core.pullRequestRows.map(mapPullRequestRow),
          core.threadRow.projectId,
          repositoryIdentity,
        ),
        branchPullRequest: core.threadRow.branchPullRequest,
        latestTurn: Option.isSome(core.latestTurnRow)
          ? mapLatestTurn(core.latestTurnRow.value)
          : null,
        createdAt: core.threadRow.createdAt,
        updatedAt: core.threadRow.updatedAt,
        archivedAt: core.threadRow.archivedAt,
        ...(core.threadRow.quietThread ? { quietThread: core.threadRow.quietThread } : {}),
        settledOverride: core.threadRow.settledOverride,
        settledAt: core.threadRow.settledAt,
        unsettledAt: core.threadRow.unsettledAt,
        snoozedUntil: core.threadRow.snoozedUntil,
        snoozedAt: core.threadRow.snoozedAt,
        pinnedAt: core.threadRow.pinnedAt,
        pinOrderKey: core.threadRow.pinOrderKey ?? null,
        activeOrderKey: core.threadRow.activeOrderKey ?? null,
        titleRegeneration: mapTitleRegeneration(core.threadRow),
        titleState: core.threadRow.titleState,
        deletedAt: null,
        messages: core.messageRows.map((row) => {
          const quietEvidence = evidence?.get(row.messageId);
          const message = {
            ...(quietEvidence ? { quietEvidence } : {}),
            ...(row.turnId &&
            core.agentTurnIds.has(row.turnId) &&
            (row.role === "assistant" || row.role === "reasoning")
              ? { quiet: core.agentTurnIds.get(row.turnId)! }
              : {}),
            id: row.messageId,
            role: row.role,
            text: row.text,
            turnId: row.turnId,
            streaming: row.isStreaming === 1,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
          };
          if (row.attachments !== null) {
            Object.assign(message, { attachments: row.attachments });
          }
          if (row.context !== null) {
            Object.assign(message, { context: row.context });
          }
          if (row.source !== null) {
            Object.assign(message, { source: row.source });
          }
          return message;
        }),
        proposedPlans: core.proposedPlanRows.map(mapProposedPlanRow),
        activities: core.activities,
        // The row schema has already checked these, file lists included, and a
        // long thread has thousands. They are added back after the decode.
        checkpoints: [],
        session: Option.isSome(core.sessionRow) ? mapSessionRow(core.sessionRow.value) : null,
      };

      const decoded: OrchestrationThread = {
        ...(yield* decodeThread(thread).pipe(
          Effect.mapError(
            toPersistenceDecodeError("ProjectionSnapshotQuery.getThreadDetailById:decodeThread"),
          ),
        )),
        checkpoints: core.checkpointRows.map((row): OrchestrationCheckpointSummary => ({
          turnId: row.turnId,
          checkpointTurnCount: row.checkpointTurnCount,
          checkpointRef: row.checkpointRef,
          status: row.status,
          files: row.files,
          assistantMessageId: row.assistantMessageId,
          completedAt: row.completedAt,
        })),
      };
      if (core.clientActivitiesProjected) {
        markActivitiesProjected(decoded.activities);
      }
      return decoded;
    });

  const getThreadDetailById: ProjectionSnapshotQueryShape["getThreadDetailById"] = (
    threadId,
    query,
  ) =>
    Effect.gen(function* () {
      const core = yield* readThreadDetailCore(threadId, undefined, {
        mode: "raw",
        ...(query === undefined ? {} : { query }),
      });
      if (Option.isNone(core)) {
        return Option.none<OrchestrationThread>();
      }
      return Option.some(yield* finalizeThreadDetail(core.value));
    });

  // Bounds pathological fan-out: one user turn that spawned hundreds of
  // subagent turns still pages in bounded chunks, at the cost of splitting the
  // fan-out group across pages (the cursor continues the same group). Also
  // structurally bounds the window scan via the candidates CTE's LIMIT.
  const THREAD_DETAIL_MAX_RAW_TURNS_PER_PAGE = 150;

  const getThreadDetailSnapshot: ProjectionSnapshotQueryShape["getThreadDetailSnapshot"] = (
    threadId,
    window,
    handoff,
  ) =>
    // Read the thread detail and the snapshot sequence within a single
    // transaction so the sequence is consistent with the returned state; a
    // projector update landing between two separate reads could otherwise return
    // a sequence ahead of the thread detail, causing the client to resume from
    // too far and drop events. Window resolution runs inside the same
    // transaction so the page boundary is consistent with the returned rows.
    sql
      .withTransaction(
        Effect.gen(function* () {
          type ThreadDetailTxResult = {
            readonly snapshotSequence: number;
            readonly core: Effect.Success<
              ReturnType<typeof readThreadDetailCore>
            > extends Option.Option<infer T>
              ? T
              : never;
            readonly page?: OrchestrationThreadDetailPage;
          };
          if (window?.turnLimit === undefined) {
            const core = yield* readThreadDetailCore(
              threadId,
              undefined,
              {
                mode: "client",
              },
              handoff,
            );
            if (Option.isNone(core)) {
              return Option.none<ThreadDetailTxResult>();
            }
            const { snapshotSequence } = yield* getSnapshotSequence();
            return Option.some<ThreadDetailTxResult>({ snapshotSequence, core: core.value });
          }

          // A malformed or foreign-thread cursor falls back to the first page
          // rather than failing: the client's stale cursor after a revert or
          // reconnect should degrade to "reload recent history", not error.
          const decodedCursor =
            window.beforeCursor === undefined
              ? null
              : decodeThreadDetailPageCursor(window.beforeCursor);
          const cursor = decodedCursor?.threadId === threadId ? decodedCursor : null;

          const windowRows = yield* listTurnWindowRows({
            threadId,
            beforeAnchorAt: cursor?.beforeAnchorAt ?? ANCHOR_UNBOUNDED,
            beforeTurnKey: cursor?.beforeTurnId ?? "",
            userTurnLimit: window.turnLimit,
            maxRawTurns: THREAD_DETAIL_MAX_RAW_TURNS_PER_PAGE,
          }).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getThreadDetailSnapshot:listTurnWindow:query",
                "ProjectionSnapshotQuery.getThreadDetailSnapshot:listTurnWindow:decodeRows",
              ),
            ),
          );

          const oldest = windowRows[0];
          const hasMore =
            oldest !== undefined &&
            (yield* listTurnWindowRows({
              threadId,
              beforeAnchorAt: oldest.anchorAt,
              beforeTurnKey: oldest.turnKey,
              userTurnLimit: 1,
              maxRawTurns: 1,
            }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadDetailSnapshot:probeOlder:query",
                  "ProjectionSnapshotQuery.getThreadDetailSnapshot:probeOlder:decodeRows",
                ),
              ),
            )).length > 0;
          // An empty window (no turns before the cursor, or a thread with no
          // turns at all) still returns thread metadata with empty collections
          // for turn-linked rows; turnless rows are bounded to the same empty
          // range. The first page of a turnless thread stays unwindowed so
          // pre-turn content (e.g. a just-created thread) is not hidden. Once
          // paging reaches the oldest turn, include turnless messages before
          // the first turn, such as history imported from a provider session.
          const bounds: ThreadDetailBounds | undefined =
            oldest === undefined && cursor === null
              ? undefined
              : {
                  minAnchorAt: hasMore ? (oldest?.anchorAt ?? "") : "",
                  minTurnKey: hasMore ? (oldest?.turnKey ?? "") : "",
                  beforeAnchorAt: cursor?.beforeAnchorAt ?? ANCHOR_UNBOUNDED,
                  beforeTurnKey: cursor?.beforeTurnId ?? "",
                };
          // Empty window behind a cursor: nothing older remains.
          const emptyBounds =
            oldest === undefined && cursor !== null
              ? { minAnchorAt: "", minTurnKey: "", beforeAnchorAt: "", beforeTurnKey: "" }
              : undefined;

          const core = yield* readThreadDetailCore(
            threadId,
            emptyBounds ?? bounds,
            {
              mode: "client",
              ...(window.includeArchived ? { includeArchived: true } : {}),
            },
            handoff,
          );
          if (Option.isNone(core)) {
            return Option.none<ThreadDetailTxResult>();
          }

          const { snapshotSequence } = yield* getSnapshotSequence();
          const watermarkRow = yield* getThreadEventWatermarkRow({
            threadId,
            maxSequence: snapshotSequence,
          }).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getThreadDetailSnapshot:threadWatermark:query",
                "ProjectionSnapshotQuery.getThreadDetailSnapshot:threadWatermark:decodeRow",
              ),
            ),
          );
          const threadSequence = Option.match(watermarkRow, {
            onNone: () => 0,
            onSome: (row) => row.threadSequence ?? 0,
          });
          // Reuse the bounded turn query. Never expose a hidden request or
          // attach turn evidence to ordinary client snapshots.
          const visible = window.agentTurns
            ? new Set(
                core.value.messageRows
                  .filter((m) => m.role === "user" && m.source?.kind === "agent")
                  .map((m) => m.messageId),
              )
            : undefined;
          const agentTurns:
            | Array<NonNullable<OrchestrationThreadDetailPage["agentTurns"]>[number]>
            | undefined = visible ? [] : undefined;
          if (visible && agentTurns)
            for (const row of windowRows) {
              if (
                !row.requestId ||
                !visible.has(row.requestId) ||
                !row.turnKey ||
                row.state === "pending"
              )
                continue;
              const requestId = row.requestId;
              const turnId = TurnId.make(row.turnKey);
              const state = row.state;
              let verifiedEdit = false;
              const checkpoint = core.value.checkpointRows.find((c) => c.turnId === turnId);
              if (
                state === "completed" &&
                checkpoint?.status === "ready" &&
                checkpoint.files.length
              ) {
                // Use raw worker evidence in this transaction. Client activity
                // previews can be truncated or contain paths from unrelated tools.
                const edit = Option.getOrUndefined(
                  yield* requestEdits({
                    threadId,
                    messageId: requestId,
                    continuation: null,
                  }).pipe(
                    Effect.mapError(
                      toPersistenceSqlOrDecodeError(
                        "ProjectionSnapshotQuery.getThreadDetailSnapshot:edits:query",
                        "ProjectionSnapshotQuery.getThreadDetailSnapshot:edits:decode",
                      ),
                    ),
                  ),
                );
                verifiedEdit =
                  edit?.turnId === turnId &&
                  hasCheckpointedEdit(edit.files, edit.payloads, edit.root);
              }
              const [resume] =
                (state === "interrupted" || state === "completed") &&
                windowRows.at(-2) === row &&
                windowRows.at(-1)?.requestId === null
                  ? yield* sql<{ resumed: string }>`
                SELECT proof.resumed_turn AS resumed FROM provider_restart_lineage proof
                JOIN projection_turns first ON first.thread_id=proof.thread_id
                  AND first.turn_id=proof.previous_turn AND first.pending_message_id=${requestId}
                JOIN projection_turns last ON last.thread_id=proof.thread_id
                  AND last.turn_id=proof.resumed_turn AND last.pending_message_id IS NULL
                  AND last.state='completed' AND last.row_id>first.row_id
                WHERE proof.thread_id=${threadId} AND proof.thread_created_at=${core.value.threadRow.createdAt}
                  AND proof.previous_turn=${turnId}
                  AND NOT EXISTS (SELECT 1 FROM projection_turns other
                    WHERE other.thread_id=proof.thread_id AND other.row_id>first.row_id AND other.row_id<last.row_id)
              `.pipe(
                      Effect.mapError(
                        toPersistenceSqlError("ProjectionSnapshotQuery.restartLineage"),
                      ),
                    )
                  : [];
              agentTurns.push({
                ...(resume ? { resumedTurnId: TurnId.make(resume.resumed) } : {}),
                requestId,
                turnId,
                state,
                ...(verifiedEdit ? { verifiedEdit: true } : {}),
                ...(state === "running" ? { guardedAnswer: true as const } : {}),
              });
            }
          // An older home only looks for a turn, and waits for ever for a message without one.
          const turnless = [...(visible ?? [])].filter(
            (requestId) => !agentTurns?.some((turn) => turn.requestId === requestId),
          );
          if (agentTurns && turnless.length > 0)
            for (const { requestId } of yield* sql<{ requestId: MessageId }>`
              SELECT DISTINCT json_extract(payload_json,'$.requestId') AS "requestId"
              FROM projection_thread_activities
              WHERE thread_id=${threadId} AND kind='provider.turn.start.failed'
                AND json_extract(payload_json,'$.unanswered')=1
                AND json_extract(payload_json,'$.requestId') IN ${sql.in(turnless)}`.pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.unansweredStarts")),
            ))
              agentTurns.push({
                requestId,
                turnId: TurnId.make(`cp-not-run:${requestId}`),
                state: "error",
              });
          // Absence from a bounded message window proves nothing. Consult the
          // same durable command log that deduplicates a concurrent dispatch.
          const id = window.decisionRequest;
          const absent =
            window.agentTurns &&
            id?.startsWith("cp-remote-send:" + threadId + ":") &&
            (yield* sql`SELECT 1
              WHERE NOT EXISTS (SELECT 1 FROM orchestration_command_receipts WHERE command_id=${id})
              AND NOT EXISTS (SELECT 1 FROM orchestration_events WHERE command_id=${id})
              AND NOT EXISTS (SELECT 1 FROM projection_thread_messages WHERE message_id=${id})`.pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.decisionReceipt")),
            )).length > 0;
          return Option.some<ThreadDetailTxResult>({
            snapshotSequence,
            core: core.value,
            page: {
              ...(absent && id ? { uncommittedDecision: id } : {}),
              ...(agentTurns ? { agentTurns } : {}),
              beforeCursor:
                hasMore && oldest !== undefined
                  ? encodeThreadDetailPageCursor({
                      threadId,
                      beforeAnchorAt: oldest.anchorAt,
                      beforeTurnId: oldest.turnKey,
                    })
                  : null,
              hasMore,
              snapshotSequence,
              threadSequence,
            },
          });
        }),
      )
      .pipe(
        Effect.flatMap((result) => {
          if (Option.isNone(result)) {
            return Effect.succeed(Option.none<OrchestrationThreadDetailSnapshot>());
          }
          const { snapshotSequence, core, page } = result.value;
          return finalizeThreadDetail(core).pipe(
            Effect.flatMap((thread) =>
              Effect.map(shownMessages(sql, threadId, thread.messages), (messages) => ({
                ...thread,
                messages,
              })),
            ),
            Effect.map((thread) =>
              Option.some<OrchestrationThreadDetailSnapshot>({
                snapshotSequence,
                thread,
                ...(page !== undefined ? { page } : {}),
              }),
            ),
          );
        }),
        Effect.mapError((error) =>
          isPersistenceError(error)
            ? error
            : toPersistenceSqlError("ProjectionSnapshotQuery.getThreadDetailSnapshot:transaction")(
                error,
              ),
        ),
      );

  return {
    getCommandReadModel,
    getHandoffActivities,
    getUserInputActivity,
    listActivitiesByKind,
    getSnapshot,
    getShellSnapshot,
    getArchivedShellSnapshot,
    getDeletedWorktreeThreads,
    searchThreads,
    getSnapshotSequence,
    getCounts,
    getEventReplayStats,
    getActiveProjectByWorkspaceRoot,
    getProjectShellById,
    getProjectShells,
    getProjectRepositories,
    getFirstActiveThreadIdByProjectId,
    getImportedAgentSessionSources,
    getThreadCheckpointContext,
    getFullThreadDiffContext,
    getThreadShellById,
    getActiveThreadTitles,
    getActiveThreadShells,
    getThreadRuntimeContext,
    getTurnStartMessage,
    getThreadDetailById,
    getThreadDetailSnapshot,
  } satisfies ProjectionSnapshotQueryShape;
});

export const OrchestrationProjectionSnapshotQueryLive = Layer.effect(
  ProjectionSnapshotQuery,
  makeProjectionSnapshotQuery,
);
