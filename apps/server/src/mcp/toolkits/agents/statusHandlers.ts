import { clarifyStatus } from "../../../orchestration/StatusModelReactor.ts";
/**
 * The `cp_status_*` handlers, spread into the agents toolkit. Fork-owned.
 *
 * A coordinator reads and writes its own Project's board, and the user's
 * Assistant (the global Assistant Project's coordinator or a pinned channel)
 * also any Project in its reach, named by `projectId`. Standing agents also
 * hold the `agents` capability, so every call checks the caller's live role,
 * and the decider checks it again. Each write is one `project.status.set`
 * naming one workstream. When the Assistant writes another Project's board,
 * that Project's coordinator gets one short note per window.
 *
 * @module statusHandlers
 */
import {
  agentManagerRole,
  CommandId,
  isAssistantChannel,
  isProjectInAssistantReach,
  MessageId,
  countStatusesNeedingUser,
  isStatusAgentLive,
  remoteStatusAgentShell,
  isStatusBoardVisible,
  isStatusProgress,
  isStatusReason,
  isExternalStatusWait,
  withStatusKind,
  statusStateForKind,
  type OrchestrationAgentMessageSource,
  ProjectId,
  type ProjectStatus,
  type ProjectStatusChange,
  sortProjectStatuses,
  type StatusAgentShell,
  statusStallMinutesOf,
  statusStallOf,
  ThreadId,
  type ReachRemoteActor,
} from "@cp/contracts";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type * as Toolkit from "effect/unstable/ai/Toolkit";

import { AgentMachines } from "../../../agentMachines/AgentMachines.ts";
import { makeStatusPlacements } from "../../../agentMachines/statusPlacements.ts";
import { statusStaleReason } from "../../../orchestration/statusFreshness.ts";
import {
  requestsStatusDecision,
  STATUS_DECISION_OWNER_ONLY,
} from "../../../orchestration/statusDecider.ts";
import { agentSendId } from "../../../orchestration/agentProtocol.ts";
import { OrchestrationCommandInvariantError } from "../../../orchestration/Errors.ts";
import {
  localManagerChildren,
  remoteManagerChildIds,
} from "../../../orchestration/statusManagerChildren.ts";
import * as OrchestrationEngine from "../../../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  type AgentsToolkit,
  AgentToolFailedError,
  StatusCoordinatorOnlyError,
  type StatusListInput,
  StatusListResult,
  StatusOtherProjectError,
  type StatusSetInput,
  StatusSetResult,
} from "./tools.ts";
import { Reach, type ReachError } from "../../../reach/Reach.ts";

type StatusHandlers = Pick<
  Toolkit.HandlersFrom<Toolkit.Tools<typeof AgentsToolkit>>,
  "cp_status_list" | "cp_status_set"
>;

const readFailed = (cause: unknown) =>
  new AgentToolFailedError({ detail: "Could not read this Project's Status.", cause });

/** One note per Assistant thread and Project in each window, however many rows it edits. */
export const ASSISTANT_STATUS_NOTE_WINDOW_MS = 10 * 60 * 1000;

/** Message id of the coordinator note: the same inside one window, so a repeat dispatch is a no-op. */
export function assistantStatusNoteId(
  coordinatorId: string,
  assistantThreadId: string,
  nowMs: number,
): string {
  return agentSendId(
    coordinatorId,
    `status-note:${assistantThreadId}:${Math.floor(nowMs / ASSISTANT_STATUS_NOTE_WINDOW_MS)}`,
  );
}

/** What the coordinator reads: the first edit of the window, and where to see the rest. */
export function assistantStatusNoteText(change: ProjectStatusChange): string {
  const what =
    change.kind === "remove"
      ? `removed workstream [status:${change.id}]`
      : `updated workstream [status:${change.id}]`;
  return `The user's Assistant just edited your Status board: it ${what}. It may make more edits in the next few minutes. cp_status_list shows the board as it stands now. No reply needed; correct a row only if something is wrong.`;
}

const isInvariantError = Schema.is(OrchestrationCommandInvariantError);

/** The decider's reason (a length, a duplicate title, a past deadline) reaches the agent as written. */
const changeFailed = <E>(cause: Cause.Cause<E>): Effect.Effect<never, AgentToolFailedError> => {
  if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause as Cause.Cause<never>);
  const error = Cause.findErrorOption(cause);
  const detail =
    Option.isSome(error) && isInvariantError(error.value)
      ? error.value.detail
      : "Could not save the status.";
  return Effect.fail(new AgentToolFailedError({ detail, cause }));
};

/**
 * The warning a write earns when the saved row claims work no agent is doing,
 * or undefined. `agents` holds the linked threads' shells, null when gone.
 */
export function statusWriteWarning(
  status: ProjectStatus | null,
  agents: ReadonlyArray<StatusAgentShell | null>,
  stallMinutes: number,
): string | undefined {
  if (status === null || stallMinutes <= 0 || status.dismissedAt !== undefined) return undefined;
  if (!isStatusBoardVisible(status) || status.kind === "waiting") return undefined;
  const linked = (status.agents?.length ?? 0) > 0;
  if (linked && (status.state === "working" || status.state === "queued")) {
    if (agents.some(isStatusAgentLive)) return undefined;
    if (agents.some((agent) => agent?.unreachable))
      return "A linked machine is unreachable. Check its connection or update this workstream if work has moved.";
    return `This row says ${status.state}, but none of its agents is running. If nobody is on it now, set kind to queued, done or waiting (with waitingOn), or link the agent that is. Left as is, the user sees it as Stalled after ${stallMinutes} minutes.`;
  }
  if (!linked && status.state === "working") {
    return `This row says working with no agent linked. Link the agent doing it (agents), or the user sees it as Stalled once it goes ${stallMinutes} minutes without an update.`;
  }
  return undefined;
}

/** Tool input to the command's change. Flat on the wire because OpenCode stringifies nested unions. */
export function statusChangeOf(input: StatusSetInput): ProjectStatusChange | string {
  if (!input.kind)
    return "A Status write requires kind: decide, your-move, in-progress, waiting, queued or done.";
  if (input.remove === true) return { kind: "remove", id: input.id };
  if (input.kind === "waiting" && input.waitingOn && isExternalStatusWait(input.waitingOn))
    return "Leave external waits off Status. Track the work the team can do next.";
  if (input.kind === "waiting" && input.waitingOn && !isStatusProgress(input.waitingOn))
    return "Name the specific obstacle, what it prevents and what will happen next.";
  const deadline =
    input.deadline === undefined
      ? undefined
      : input.deadline.trim().length === 0
        ? null
        : input.deadline.trim();
  if (deadline != null && Number.isNaN(Date.parse(deadline))) {
    return `Deadline '${deadline}' is not an ISO date-time.`;
  }
  const { update, detail, summary } = input;
  // On a question, detail is part of the reason the user reads before answering.
  const readableDetail = input.kind === "decide" ? isStatusReason : isStatusProgress;
  return {
    kind: "upsert",
    id: input.id,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(update && isStatusProgress(update) ? { update } : {}),
    ...(input.deployVersion !== undefined ? { deployVersion: input.deployVersion } : {}),
    ...(input.nextDeploy !== undefined ? { nextDeploy: input.nextDeploy } : {}),
    ...(input.outcomes !== undefined ? { outcomes: input.outcomes } : {}),
    ...(input.rank !== undefined ? { rank: input.rank } : {}),
    ...(input.questions !== undefined ? { questions: input.questions } : {}),
    statusKind: input.kind,
    ...(input.scheduleId !== undefined ? { scheduleId: input.scheduleId?.trim() || null } : {}),
    state: statusStateForKind(input.kind),
    ...(input.action !== undefined ? { action: input.action } : {}),
    ...(input.url !== undefined ? { url: input.url } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    ...(input.waitingOn !== undefined ? { waitingOn: input.waitingOn } : {}),
    ...(summary !== undefined
      ? { summary: isStatusProgress(summary) ? summary : (input.title ?? input.kind) }
      : {}),
    ...(detail !== undefined && (!detail || readableDetail(detail)) ? { detail } : {}),
    ...(input.agents !== undefined ? { agents: input.agents.map((id) => ThreadId.make(id)) } : {}),
    ...(input.question !== undefined ? { question: input.question } : {}),
    ...(input.recommendation !== undefined ? { recommendation: input.recommendation } : {}),
    ...(input.confirmAnswer ? { confirmAnswer: input.confirmAnswer } : {}),
    ...(input.secondAnswer !== undefined ? { secondAnswer: input.secondAnswer } : {}),
    ...(input.answer !== undefined ? { answer: input.answer } : {}),
    ...(input.blocking !== undefined ? { blocking: input.blocking } : {}),
    ...(input.why !== undefined ? { why: input.why } : {}),
    ...(deadline !== undefined
      ? {
          deadline:
            deadline === null
              ? null
              : DateTime.formatIso(DateTime.makeUnsafe(Date.parse(deadline))),
        }
      : {}),
    ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
    ...(input.clearDecision !== undefined ? { clearDecision: input.clearDecision } : {}),
    ...(input.close !== undefined ? { close: input.close } : {}),
  };
}

/** Who writes a board, and whose coordinator hears about it. */
export interface StatusWriter {
  readonly actorThreadId: ThreadId;
  readonly projectId: ProjectId;
  /** Set when the Assistant writes another Project's board and may message its coordinator. */
  readonly note: { readonly coordinatorThreadId: ThreadId; readonly assistantTitle: string } | null;
  /** The Assistant on a linked server; `actorThreadId` is then its thread there. */
  readonly remoteActor?: ReachRemoteActor | undefined;
}

/**
 * Reads and writes a board on this server, for a caller already admitted:
 * the MCP handlers below for a thread here, the reach route for the
 * Assistant on a linked server.
 */
export const makeStatusCore = Effect.gen(function* () {
  const placements = yield* makeStatusPlacements;
  const statusPeer = Option.getOrUndefined(yield* Effect.serviceOption(AgentMachines));
  const engine = yield* OrchestrationEngine.OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  // Optional: toolkits built without a database skip the local child lookup.
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const crypto = yield* Crypto.Crypto;
  const settings = yield* ServerSettings.ServerSettingsService;

  const stallMinutes = settings.getSettings.pipe(
    Effect.map((current) => statusStallMinutesOf(current.statusStallMinutes)),
    Effect.orElseSucceed(() => statusStallMinutesOf(undefined)),
  );

  /** Linked agents' shells; an unreadable one counts as gone. */
  const agentShells = (
    projectId: ProjectId,
    status: ProjectStatus,
    nowMs: number,
    placed: ReadonlySet<string>,
  ) =>
    Effect.forEach(status.agents ?? [], (threadId) => {
      const remote = status.remoteAgents?.find((agent) => agent.threadId === threadId);
      if (remote) return Effect.succeed(remoteStatusAgentShell(remote, nowMs));
      if (placed.has(threadId)) return Effect.succeed(null);
      return snapshots.getThreadShellById(threadId).pipe(
        Effect.map((shell) =>
          Option.isSome(shell) && shell.value.projectId === projectId ? shell.value : null,
        ),
        Effect.orElseSucceed(() => null),
      );
    });

  /** Live children of the row's linked managers, verified in the same Project. */
  const managerChildShells = (
    projectId: ProjectId,
    status: ProjectStatus,
    nowMs: number,
    placed: ReadonlySet<string>,
  ) =>
    Effect.gen(function* () {
      const linked = status.agents ?? [];
      if (linked.length === 0) return [];
      const ids = new Set(remoteManagerChildIds(linked, status.remoteAgents));
      const local = Option.isSome(sql)
        ? yield* localManagerChildren(sql.value, linked)
        : new Map<ThreadId, ThreadId[]>();
      for (const list of local.values()) {
        for (const id of list) if (!linked.includes(id)) ids.add(id);
      }
      if (ids.size === 0) return [];
      const shells = yield* agentShells(projectId, { ...status, agents: [...ids] }, nowMs, placed);
      return shells.filter(isStatusAgentLive);
    });

  /** Tells the owning coordinator once per window; best effort, never fails the edit. */
  const noteCoordinator = (
    writer: StatusWriter,
    note: NonNullable<StatusWriter["note"]>,
    change: ProjectStatusChange,
    createdAt: string,
  ) => {
    const id = assistantStatusNoteId(
      note.coordinatorThreadId,
      writer.actorThreadId,
      Date.parse(createdAt),
    );
    const source: OrchestrationAgentMessageSource = {
      kind: "agent",
      threadId: writer.actorThreadId,
      threadTitle: note.assistantTitle,
    };
    return engine
      .dispatch({
        type: "thread.message.user.append",
        commandId: CommandId.make(id),
        threadId: note.coordinatorThreadId,
        message: {
          messageId: MessageId.make(id),
          text: assistantStatusNoteText(change),
          attachments: [],
          source,
        },
        createdAt,
      })
      .pipe(Effect.ignore);
  };

  const readStatuses = (projectId: ProjectId) =>
    snapshots.getProjectShellById(projectId).pipe(
      Effect.mapError(readFailed),
      Effect.map((row) => Option.getOrUndefined(row)?.assistant?.statuses ?? []),
    );

  const inspectBoard = (
    projectId: ProjectId,
    statuses: ReadonlyArray<ProjectStatus>,
    nowMs: number,
    includeHidden = false,
  ) =>
    Effect.gen(function* () {
      const minutes = yield* stallMinutes;
      const scope = includeHidden ? statuses : statuses.filter(isStatusBoardVisible);
      // A placement without proven ownership must not fall back to a local namesake.
      const placed = new Set(
        scope.some((row) => row.agents?.length)
          ? (yield* placements.pipe(Effect.mapError(readFailed))).map((record) => record.threadId)
          : [],
      );
      return yield* Effect.forEach(sortProjectStatuses(scope), (raw) =>
        Effect.gen(function* () {
          const status = withStatusKind(raw);
          const hidden = !isStatusBoardVisible(status);
          const agents = hidden ? [] : yield* agentShells(projectId, status, nowMs, placed);
          const stale = statusStaleReason(status, agents, nowMs);
          // An idle linked manager whose workers still run is not stalled. The
          // returned agents stay the linked ones.
          const children = hidden
            ? []
            : yield* managerChildShells(projectId, status, nowMs, placed);
          const stall = hidden
            ? null
            : statusStallOf(
                status,
                children.length ? [...agents, ...children] : agents,
                nowMs,
                minutes,
              );
          return { status, stale, stall, agents };
        }),
      );
    });

  const list = (
    projectId: ProjectId,
    input: Pick<StatusListInput, "stale" | "includeHidden"> = {},
  ) =>
    Effect.gen(function* () {
      const nowMs = Date.parse(DateTime.formatIso(yield* DateTime.now));
      const statuses = yield* readStatuses(projectId);
      // Finished work stays listed until it is shipped or closed.
      const rows = (yield* inspectBoard(
        projectId,
        input.includeHidden ? statuses : statuses.filter((s) => !s.dismissedAt && !s.scheduleId),
        nowMs,
        true,
      )).filter((row) => !input.stale || row.stale !== undefined);
      const stalled = rows.flatMap(({ status, stall }) =>
        stall ? [{ id: status.id, reason: stall.reason }] : [],
      );
      return {
        statuses: rows.map(({ status, stale }) =>
          stale === undefined ? status : { ...status, stale },
        ),
        ...(stalled.length > 0 ? { stalled } : {}),
      } satisfies StatusListResult;
    });

  const set = (writer: StatusWriter, input: StatusSetInput, commandKey?: string) =>
    Effect.gen(function* () {
      const { actorThreadId, projectId } = writer;
      const previous =
        input.summary && !isStatusProgress(input.summary)
          ? (yield* readStatuses(projectId)).find((s) => s.id === input.id)
          : undefined;
      const change = statusChangeOf(previous ? { ...input, summary: previous.summary } : input);
      if (typeof change === "string") return yield* new AgentToolFailedError({ detail: change });
      const key = commandKey ?? (yield* crypto.randomUUIDv4.pipe(Effect.orDie));
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      yield* engine
        .dispatch(
          {
            type: "project.status.set",
            commandId: CommandId.make(`mcp-status:${key}`),
            projectId,
            actorThreadId,
            ...(writer.remoteActor !== undefined ? { remoteActor: writer.remoteActor } : {}),
            ...(input.revision !== undefined ? { expectedRevision: input.revision } : {}),
            change,
            createdAt,
          },
          statusPeer ? { statusPeer } : undefined,
        )
        .pipe(Effect.catchCause(changeFailed));
      if (writer.note === null)
        clarifyStatus(
          projectId,
          input.id,
          `mcp-status:${key}`,
          input.remove ? undefined : input.clarification,
        );
      if (writer.note !== null) {
        yield* noteCoordinator(writer, writer.note, change, createdAt);
      }
      const statuses = yield* readStatuses(projectId);
      const rows = yield* inspectBoard(projectId, statuses, Date.parse(createdAt));
      const saved = rows.find((row) => row.status.id === input.id);
      const rawSaved = saved?.status ?? statuses.find((row) => row.id === input.id);
      const warning = saved && statusWriteWarning(saved.status, saved.agents, yield* stallMinutes);
      const stale = rows.flatMap(({ status, stale: reason }) =>
        reason === undefined ? [] : [{ id: status.id, title: status.title, reason }],
      );
      const asking = input.kind === "decide";
      const updates = [input.summary, input.update, asking ? undefined : input.detail];
      const boardWarning = [
        ...(updates.some((t) => t && !isStatusProgress(t))
          ? [
              "Rewrite the update in one or two plain sentences about what changed and what comes next. Omit internal identifiers, counts and receipts.",
            ]
          : []),
        ...([input.why, asking ? input.detail : undefined].some((t) => t && !isStatusReason(t))
          ? [
              "The user cannot see the reason on this question. Rewrite it in plain words without commit, thread or receipt details.",
            ]
          : []),
      ].join(" ");
      return {
        id: input.id,
        status: rawSaved ? withStatusKind(rawSaved) : null,
        ...(boardWarning ? { boardWarning: "State saved. " + boardWarning } : {}),
        needsYou: countStatusesNeedingUser(statuses),
        stale: stale.slice(0, 8),
        ...(stale.length > 8 ? { staleRemaining: stale.length - 8 } : {}),
        ...(warning !== undefined ? { warning } : {}),
      } satisfies StatusSetResult;
    });

  return { list, set };
});

export const makeStatusHandlers = Effect.gen(function* () {
  const snapshots = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  const settings = yield* ServerSettings.ServerSettingsService;
  const core = yield* makeStatusCore;
  const reach = yield* Reach;

  /**
   * Whose board the call touches, checked live: the caller's own Project for a
   * coordinator (a replaced one, or one whose Project was archived, is
   * refused), and for the Assistant also any live non-global Project in its
   * reach, here or on a linked machine.
   */
  const requireBoard = Effect.fn("StatusTools.requireBoard")(function* (
    requested: string | undefined,
  ) {
    const invocation = yield* McpInvocationContext.requireMcpCapability("agents");
    const caller = yield* snapshots
      .getThreadShellById(invocation.threadId)
      .pipe(Effect.mapError(readFailed));
    if (Option.isNone(caller) || caller.value.archivedAt != null || caller.value.settledAt != null)
      return yield* new StatusCoordinatorOnlyError();
    const home = yield* snapshots
      .getProjectShellById(caller.value.projectId)
      .pipe(Effect.mapError(readFailed));
    if (Option.isNone(home)) return yield* new StatusCoordinatorOnlyError();
    const own = {
      kind: "local" as const,
      writer: { actorThreadId: caller.value.id, projectId: home.value.id, note: null },
    };
    if (isAssistantChannel(home.value, caller.value)) {
      if (requested === undefined || requested === home.value.id) return own;
      const { assistant } = yield* settings.getSettings.pipe(Effect.mapError(readFailed));
      const notInReach = new AgentToolFailedError({
        detail: `'${requested}' is not a Project in your reach. Use a projectId from cp_assistant_overview.`,
      });
      if (!isProjectInAssistantReach(assistant, requested)) return yield* notInReach;
      const target = yield* snapshots
        .getProjectShellById(ProjectId.make(requested))
        .pipe(Effect.mapError(readFailed));
      if (Option.isNone(target)) {
        const callerRef = { threadId: caller.value.id, threadTitle: caller.value.title };
        const machine = yield* reach.locateProject(requested, callerRef);
        if (Option.isNone(machine)) return yield* notInReach;
        return { kind: "remote" as const, machine: machine.value.machine, callerRef };
      }
      const marker = target.value.assistant;
      if (marker == null || marker.scope === "global" || marker.archivedAt != null) {
        return yield* notInReach;
      }
      return {
        kind: "local" as const,
        writer: {
          actorThreadId: caller.value.id,
          projectId: target.value.id,
          note: assistant.messageCoordinators
            ? { coordinatorThreadId: marker.coordinatorThreadId, assistantTitle: "Assistant" }
            : null,
        },
      };
    }
    if (agentManagerRole(home.value, caller.value) !== "coordinator") {
      return yield* new StatusCoordinatorOnlyError();
    }
    if (requested !== undefined && requested !== home.value.id) {
      return yield* new StatusOtherProjectError();
    }
    return own;
  });

  const reachFailed = (error: ReachError) => new AgentToolFailedError({ detail: error.detail });

  return {
    cp_status_list: (input: StatusListInput) =>
      Effect.gen(function* () {
        const board = yield* requireBoard(input.projectId);
        if (board.kind === "remote") {
          return yield* reach
            .call(board.machine, "status.list", input, board.callerRef, StatusListResult)
            .pipe(Effect.mapError(reachFailed));
        }
        return yield* core.list(board.writer.projectId, input);
      }),

    cp_status_set: (input) =>
      Effect.gen(function* () {
        const board = yield* requireBoard(input.projectId);
        if (board.kind === "remote") {
          const change = statusChangeOf(input);
          if (typeof change === "string")
            return yield* new AgentToolFailedError({ detail: change });
          if (input.kind === "decide" || requestsStatusDecision(change)) {
            return yield* new AgentToolFailedError({ detail: STATUS_DECISION_OWNER_ONLY });
          }
          if (
            input.deployVersion !== undefined ||
            input.nextDeploy !== undefined ||
            input.outcomes !== undefined ||
            input.close !== undefined
          )
            return yield* new AgentToolFailedError({
              detail:
                "Only the owning Project coordinator can set deployment membership or outcomes, or close work.",
            });
          // Older hosts accept unrestricted status.set. Never retry with that op.
          const { assistant } = yield* settings.getSettings.pipe(Effect.mapError(readFailed));
          return yield* reach
            .call(
              board.machine,
              "status.setNonDecision",
              { projectId: input.projectId, input, note: assistant.messageCoordinators },
              board.callerRef,
              StatusSetResult,
            )
            .pipe(
              Effect.mapError((error) =>
                error.kind === "refused" && error.detail.includes("(400: Bad Request)")
                  ? new AgentToolFailedError({
                      detail: `Update Control Plane on ${board.machine.label} before editing its Status board, or ask the owning coordinator to update it.`,
                    })
                  : reachFailed(error),
              ),
            );
        }
        return yield* core.set(board.writer, input);
      }),
  } satisfies StatusHandlers;
});
