import { makeStatusCard } from "./statusCard.ts";
import {
  StatusHistoryInput,
  StatusMoveInput,
  StatusSubmitInput,
  StatusHistoryResult,
  StatusMoveResult,
} from "@cp/contracts";
import {
  reconciledStatusAction,
  AssistantNeedsYouError,
  AssistantNeedsYouReplyResult,
  EnvironmentId,
  findGlobalAssistantProject,
  isProjectInAssistantReach,
  isStatusNeedingUser,
  isStatusBoardVisible,
  ProjectId,
  ProjectStatus,
  ThreadId,
  type AssistantStatusActionInput,
  AssistantStatusActionResult,
  type AssistantStatusBoard,
  type AssistantNeedsYouEntry,
  type AssistantNeedsYouMachine,
  type AssistantNeedsYouReplyInput,
  type AssistantNeedsYouResult,
  type OrchestrationProjectShell,
} from "@cp/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Path from "effect/Path";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import { ServerConfig } from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectionTurnRepositoryLive } from "../persistence/Layers/ProjectionTurns.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { StatusListResult } from "../mcp/toolkits/agents/tools.ts";
import { Reach, type ReachMachine } from "./Reach.ts";
import { type ReachCaller, type StatusHoldInput, StatusHoldResult } from "./reachProtocol.ts";
import { statusAgentTitles } from "./statusAgentTitles.ts";
import { makeStatusUserAction } from "./statusUserAction.ts";
import { makeStatusAnswerHold, makeStatusQuestionReply } from "./statusQuestionReply.ts";

// Opaque tuple keys keep machine and Project boundaries unambiguous.
const scopedKey = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export interface AssistantNeedsYouShape {
  readonly statusHistory?: (
    input: StatusHistoryInput,
  ) => Effect.Effect<typeof StatusHistoryResult.Type, AssistantNeedsYouError>;
  readonly statusMove?: (
    input: StatusMoveInput,
  ) => Effect.Effect<typeof StatusMoveResult.Type, AssistantNeedsYouError>;
  readonly statusSubmit?: (
    input: StatusSubmitInput,
  ) => Effect.Effect<typeof AssistantNeedsYouReplyResult.Type, AssistantNeedsYouError>;
  readonly hold?: (input: StatusHoldInput) => Effect.Effect<boolean, AssistantNeedsYouError>;
  readonly action: (
    input: AssistantStatusActionInput,
  ) => Effect.Effect<AssistantStatusActionResult, AssistantNeedsYouError>;
  readonly read: Effect.Effect<AssistantNeedsYouResult, AssistantNeedsYouError>;
  readonly readFresh?: Effect.Effect<AssistantNeedsYouResult, AssistantNeedsYouError>;
  readonly reply: (
    input: AssistantNeedsYouReplyInput,
  ) => Effect.Effect<{ readonly queued: boolean }, AssistantNeedsYouError>;
}

const unavailable = Effect.fail(
  new AssistantNeedsYouError({
    detail: "Update the Assistant server to read or answer questions across machines.",
  }),
);
export const AssistantNeedsYou = Context.Reference<AssistantNeedsYouShape>(
  "cp/reach/AssistantNeedsYou",
  {
    defaultValue: () => ({
      statusHistory: () => Effect.succeed({ updates: [] }),
      statusMove: () => unavailable,
      statusSubmit: () => unavailable,
      action: () => unavailable,
      read: unavailable,
      reply: () => unavailable,
    }),
  },
);

function isLiveProject(project: OrchestrationProjectShell) {
  return (
    project.assistant != null &&
    project.assistant.archivedAt == null &&
    project.assistant.retiredAt == null &&
    project.assistant.scope !== "global"
  );
}

export function sortNeedsYou(items: ReadonlyArray<AssistantNeedsYouEntry>) {
  return [...items].sort((a, b) => {
    const left = a.status.decision.deadline;
    const right = b.status.decision.deadline;
    if (left !== undefined && right !== undefined && left !== right)
      return left.localeCompare(right);
    if (left !== undefined && right === undefined) return -1;
    if (right !== undefined && left === undefined) return 1;
    return (
      b.status.decision.openedAt.localeCompare(a.status.decision.openedAt) ||
      scopedKey([a.environmentId, a.projectId, a.status.id]).localeCompare(
        scopedKey([b.environmentId, b.projectId, b.status.id]),
      )
    );
  });
}

const PEER_CACHE_MS = 5_000;
const LEGACY_HYDRATION_BUDGET_MS = 2_000;
const LegacyBoard = Schema.Struct({
  environmentId: Schema.String,
  projectId: Schema.String,
  coordinatorThreadId: Schema.String,
  statuses: Schema.Array(ProjectStatus),
});
const LegacyBoardsJson = Schema.fromJsonString(Schema.Array(LegacyBoard));
const legacyBoardKey = (board: Omit<typeof LegacyBoard.Type, "statuses">) =>
  scopedKey([board.environmentId, board.projectId, board.coordinatorThreadId]);
interface PeerRead {
  readonly entries: ReadonlyArray<{
    readonly source: Omit<AssistantStatusBoard, "statuses">;
    readonly statuses: ReadonlyArray<ProjectStatus>;
  }>;
  readonly machine: AssistantNeedsYouMachine;
}
interface PeerCache {
  generation: number;
  value?: { readonly result: PeerRead; readonly at: number };
  pending?: { readonly result: Deferred.Deferred<PeerRead>; readonly generation: number };
}

export const make = Effect.gen(function* () {
  const reach = yield* Reach;
  const snapshots = yield* ProjectionSnapshotQuery;
  const settings = yield* ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const card = yield* makeStatusCard;
  const actLocally = yield* makeStatusUserAction;
  const holdLocally = yield* makeStatusAnswerHold;
  const replyLocally = yield* makeStatusQuestionReply;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const scope = yield* Scope.Scope;
  const peerSlots = yield* Semaphore.make(4);
  const writeSlot = yield* Semaphore.make(1);
  const boardsPath = path.join(config.stateDir, "assistant-needs-you-boards.json");
  // Older overviews omit question revisions. Keep only boards actually read from
  // status.list, so restarts can display known stale questions without inventing one.
  const legacyBoards = new Map(
    (yield* fileSystem.readFileString(boardsPath).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(LegacyBoardsJson)),
      Effect.orElseSucceed((): ReadonlyArray<typeof LegacyBoard.Type> => []),
    )).map((board) => [legacyBoardKey(board), board]),
  );
  const saveBoards = writeSlot.withPermits(1)(
    Effect.suspend(() => Schema.encodeEffect(LegacyBoardsJson)([...legacyBoards.values()])).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: boardsPath, contents })),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.ignore,
    ),
  );
  const peerReads = new Map<string, PeerCache>();
  const projectsReadFailed = () =>
    new AssistantNeedsYouError({ detail: "Could not read the Assistant's Projects." });
  const context = Effect.gen(function* () {
    // Read only the Projects (not every thread shell): this runs on every client poll.
    // The sequence is read first so it never claims newer state than the Projects hold.
    const { snapshotSequence } = yield* snapshots
      .getSnapshotSequence()
      .pipe(Effect.mapError(projectsReadFailed));
    const projects = yield* snapshots.getProjectShells().pipe(Effect.mapError(projectsReadFailed));
    const home = findGlobalAssistantProject(projects);
    if (home?.assistant == null)
      return yield* new AssistantNeedsYouError({
        detail: "This machine does not run the Assistant. Reopen the Assistant and try again.",
      });
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(
        () =>
          new AssistantNeedsYouError({ detail: "Could not read the Assistant's reach settings." }),
      ),
    );
    return {
      snapshotSequence,
      projects,
      settings: current.assistant,
      caller: { threadId: home.assistant.coordinatorThreadId, threadTitle: "Assistant" },
    };
  });
  const readPeer = (machine: ReachMachine, caller: Pick<ReachCaller, "threadId" | "threadTitle">) =>
    Effect.gen(function* () {
      const overview = yield* reach.overview(machine, caller).pipe(
        Effect.map(({ result }) => ({
          result,
          stale: false,
          problem: undefined as string | undefined,
        })),
        Effect.catch(({ error, lastKnown }) =>
          Effect.succeed({ result: lastKnown, stale: true, problem: error.detail }),
        ),
      );
      const entries: Array<{
        source: Omit<AssistantStatusBoard, "statuses">;
        statuses: ReadonlyArray<ProjectStatus>;
      }> = [];
      let problem = overview.problem;
      let snapshotSequence = overview.result?.snapshotSequence;
      let hydrationFailed = false;
      let boardsChanged = false;
      const hydrationDeadline = (yield* Clock.currentTimeMillis) + LEGACY_HYDRATION_BUDGET_MS;
      if (!overview.stale) {
        const liveBoards = new Set(
          (overview.result?.projects ?? []).map((project) =>
            legacyBoardKey({
              environmentId: machine.id,
              projectId: project.projectId,
              coordinatorThreadId: project.coordinatorThreadId,
            }),
          ),
        );
        for (const [key, board] of legacyBoards) {
          if (board.environmentId === machine.id && !liveBoards.has(key)) {
            legacyBoards.delete(key);
            boardsChanged = true;
          }
        }
      }
      // An older owner supplies row ids only. Reuse any shell already read for agent placement or bridging.
      const cached = overview.result?.projects.some((p) => p.agentTitles === undefined)
        ? reach.cachedShell?.(machine.id)
        : undefined;
      const cachedProjects = new Map(cached?.projects.map((p) => [p.id as string, p]));
      const cachedThreads = new Map(cached?.threads.map((t) => [t.id, t]));
      for (const project of overview.result?.projects ?? []) {
        let projectStale = overview.stale;
        let statuses: ReadonlyArray<ProjectStatus> =
          project.statuses ??
          project.needsYou.flatMap((entry) => (entry.status === undefined ? [] : [entry.status]));
        // Older peers already expose full boards through status.list. Do not invent a question revision.
        if (project.statuses === undefined) {
          // A separately fetched legacy board may be newer than this overview's version.
          snapshotSequence = undefined;
          const board = {
            environmentId: machine.id,
            projectId: project.projectId,
            coordinatorThreadId: project.coordinatorThreadId,
          };
          const boardKey = legacyBoardKey(board);
          statuses = legacyBoards.get(boardKey)?.statuses ?? statuses;
          const remaining = hydrationDeadline - (yield* Clock.currentTimeMillis);
          if (overview.stale || hydrationFailed || remaining <= 0) {
            projectStale = true;
            problem ??=
              "Showing last known questions. Some question revisions could not be checked.";
          } else {
            const failure =
              "Question details did not answer within the peer read budget. Showing last known questions.";
            const result = yield* reach
              .call(
                machine,
                "status.list",
                { projectId: project.projectId },
                caller,
                StatusListResult,
                {
                  timeout: Duration.millis(remaining),
                },
              )
              .pipe(
                Effect.map((result) => ({
                  statuses: result.statuses,
                  error: undefined as string | undefined,
                })),
                Effect.catch((error) => Effect.succeed({ statuses, error: error.detail })),
                Effect.timeoutOrElse({
                  duration: Duration.millis(remaining),
                  orElse: () => Effect.succeed({ statuses, error: failure }),
                }),
              );
            statuses = result.statuses;
            if (result.error === undefined) {
              legacyBoards.set(boardKey, { ...board, statuses });
              boardsChanged = true;
            } else {
              hydrationFailed = true;
              problem = result.error;
              projectStale = true;
            }
          }
        }
        const cachedBoard = cachedProjects.get(project.projectId)?.assistant;
        const agentTitles =
          project.agentTitles ??
          (cachedBoard?.coordinatorThreadId === project.coordinatorThreadId &&
          cachedBoard.archivedAt == null
            ? statusAgentTitles(project.projectId, statuses, cachedThreads)
            : undefined);
        entries.push({
          source: {
            ...(agentTitles === undefined ? {} : { agentTitles }),
            environmentId: EnvironmentId.make(machine.id),
            machineLabel: machine.label,
            projectId: ProjectId.make(project.projectId),
            projectTitle: project.title,
            ...(project.mark ? { mark: project.mark } : {}),
            coordinatorThreadId: ThreadId.make(project.coordinatorThreadId),
            stale: projectStale,
            ...(project.failedAnswerIds ? { failedAnswerIds: project.failedAnswerIds } : {}),
          },
          statuses,
        });
      }
      if (boardsChanged) yield* saveBoards;
      const statusActions = reach.statusActionsFor?.(machine.id);
      return {
        entries,
        machine: {
          environmentId: EnvironmentId.make(machine.id),
          label: machine.label,
          ...(statusActions === undefined ? {} : { statusActions }),
          statusCard: reach.statusCardFor?.(machine.id) === true,
          statusQuestions: reach.statusQuestionsFor?.(machine.id) === true,
          ...(snapshotSequence === undefined ? {} : { snapshotSequence }),
          state: overview.stale
            ? ("offline" as const)
            : problem === undefined
              ? ("online" as const)
              : ("error" as const),
          ...(problem === undefined ? {} : { detail: problem }),
        },
      };
    });
  const readPeerCached = (
    machine: ReachMachine,
    caller: Pick<ReachCaller, "threadId" | "threadTitle">,
  ): Effect.Effect<PeerRead> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let cached = peerReads.get(machine.id);
        if (cached === undefined) {
          cached = { generation: 0 };
          peerReads.set(machine.id, cached);
        }
        if (cached.pending !== undefined) {
          const pending = cached.pending;
          const result = yield* restore(Deferred.await(pending.result));
          return pending.generation === cached.generation
            ? result
            : yield* restore(readPeerCached(machine, caller));
        }
        const now = yield* Clock.currentTimeMillis;
        if (cached.value !== undefined && now - cached.value.at < PEER_CACHE_MS)
          return cached.value.result;
        const pending = {
          result: yield* Deferred.make<PeerRead>(),
          generation: cached.generation,
        };
        cached.pending = pending;
        const entry = cached;
        // The service owns this bounded flight. A cancelled RPC stops waiting,
        // rather than cancelling the peer call that other readers share.
        yield* peerSlots
          .withPermits(1)(readPeer(machine, caller))
          .pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                delete entry.pending;
                if (Exit.isSuccess(exit) && pending.generation === entry.generation)
                  entry.value = { result: exit.value, at: yield* Clock.currentTimeMillis };
                yield* Deferred.done(pending.result, exit);
              }),
            ),
            Effect.interruptible,
            Effect.forkIn(scope),
          );
        const result = yield* restore(Deferred.await(pending.result));
        return pending.generation === entry.generation
          ? result
          : yield* restore(readPeerCached(machine, caller));
      }),
    );
  const read = Effect.gen(function* () {
    const current = yield* context;
    const self = yield* environment.getDescriptor;
    const boards: AssistantStatusBoard[] = [];
    const items: AssistantNeedsYouEntry[] = [];
    const machines: AssistantNeedsYouMachine[] = [
      {
        environmentId: self.environmentId,
        label: self.label,
        statusCard: true,
        statusActions: true,
        statusQuestions: true,
        snapshotSequence: current.snapshotSequence,
        state: "online",
      },
    ];
    const seen = new Set<string>();
    const add = (
      source: Omit<AssistantStatusBoard, "statuses">,
      statuses: ReadonlyArray<ProjectStatus>,
    ) => {
      boards.push({ ...source, statuses: statuses.filter(isStatusBoardVisible) });
      for (const status of statuses) {
        if (status.decision === undefined || !isStatusNeedingUser(status)) continue;
        const key = scopedKey([source.environmentId, source.projectId, status.id]);
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({ ...source, status: { ...status, decision: status.decision } });
      }
    };
    const localProjects = current.projects.filter(
      (project) =>
        isLiveProject(project) && isProjectInAssistantReach(current.settings, project.id),
    );
    // Only threads named by visible rows need titles.
    const agentIds = localProjects.flatMap((project) =>
      (project.assistant!.statuses ?? []).flatMap((row) =>
        isStatusBoardVisible(row) ? (row.agents ?? []) : [],
      ),
    );
    const agentThreads = yield* Effect.forEach(
      new Set(agentIds),
      (threadId) => snapshots.getThreadRuntimeContext(threadId),
      { concurrency: 1 },
    ).pipe(Effect.mapError(projectsReadFailed));
    const threadsById = new Map(
      agentThreads.flatMap((thread) =>
        Option.isSome(thread) ? [[thread.value.id, thread.value] as const] : [],
      ),
    );
    for (const project of localProjects) {
      add(
        {
          environmentId: self.environmentId,
          machineLabel: self.label,
          projectId: project.id,
          projectTitle: project.title,
          agentTitles: statusAgentTitles(
            project.id,
            project.assistant!.statuses ?? [],
            threadsById,
          ),
          ...(project.mark ? { mark: project.mark } : {}),
          coordinatorThreadId: project.assistant!.coordinatorThreadId,
          stale: false,
        },
        project.assistant!.statuses ?? [],
      );
    }
    const linked = [
      ...new Map((yield* reach.machines).map((machine) => [machine.id, machine])).values(),
    ].filter((machine) => machine.id !== self.environmentId);
    const linkedIds = new Set(linked.map((machine) => machine.id));
    for (const [id, cached] of peerReads) {
      if (!linkedIds.has(id) && cached.pending === undefined) peerReads.delete(id);
    }
    let prunedBoards = false;
    for (const [key, board] of legacyBoards) {
      if (!linkedIds.has(board.environmentId)) {
        legacyBoards.delete(key);
        prunedBoards = true;
      }
    }
    if (prunedBoards) yield* saveBoards;
    const remote = yield* Effect.forEach(
      linked,
      (machine) => readPeerCached(machine, current.caller),
      {
        concurrency: 4,
      },
    );
    for (const result of remote) {
      machines.push(result.machine);
      for (const entry of result.entries) {
        if (isProjectInAssistantReach(current.settings, entry.source.projectId))
          add(entry.source, entry.statuses);
      }
    }
    return { items: sortNeedsYou(items), machines, boards };
  });
  const reply: AssistantNeedsYouShape["reply"] = (input) =>
    Effect.gen(function* () {
      const current = yield* context;
      if (!isProjectInAssistantReach(current.settings, input.projectId))
        return yield* new AssistantNeedsYouError({
          detail: "This Project is outside the Assistant's reach.",
        });
      const self = yield* environment.getEnvironmentId;
      if (input.environmentId === self) return yield* replyLocally(input);
      const machine = (yield* reach.machines).find((entry) => entry.id === input.environmentId);
      if (machine === undefined)
        return yield* new AssistantNeedsYouError({
          detail: "This machine is no longer linked to the Assistant.",
        });
      if (input.questionId !== undefined && reach.statusQuestionsFor?.(machine.id) !== true)
        return yield* new AssistantNeedsYouError({
          detail: `Update Control Plane on ${machine.label} to ask about this item.`,
        });
      // The callee validates its own environment, live Project, coordinator, question and revision atomically with the append.
      return yield* reach
        .call(machine, "status.reply", input, current.caller, AssistantNeedsYouReplyResult, {
          fresh: true,
        })
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              const cached = peerReads.get(machine.id);
              if (cached !== undefined) {
                cached.generation += 1;
                delete cached.value;
              }
            }),
          ),
          Effect.mapError(
            (error) =>
              new AssistantNeedsYouError({
                detail: `${error.detail} The ${input.questionId === undefined ? "answer" : "question"} was not confirmed; refresh before trying again.`,
              }),
          ),
        );
    });
  const action: AssistantNeedsYouShape["action"] = (input) =>
    Effect.gen(function* () {
      if (input.environmentId === (yield* environment.getEnvironmentId))
        return yield* actLocally(input);
      const current = yield* context;
      if (!isProjectInAssistantReach(current.settings, input.projectId))
        return yield* new AssistantNeedsYouError({
          detail: "This Project is outside the Assistant's reach.",
        });
      const machine = (yield* reach.machines).find((m) => m.id === input.environmentId);
      if (!machine)
        return yield* new AssistantNeedsYouError({
          detail: "This machine is no longer linked to the Assistant.",
        });
      const updateRequired = new AssistantNeedsYouError({
        detail: `Update Control Plane on ${machine.label} to use this.`,
      });
      if (reach.statusActionsFor?.(machine.id) === false) return yield* updateRequired;
      const write = reach.call(
        machine,
        "status.action",
        input,
        current.caller,
        AssistantStatusActionResult,
        {
          fresh: true,
        },
      );
      return yield* write.pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (error.kind === "offline")
              return yield* new AssistantNeedsYouError({
                detail: `${machine.label} isn't reachable.`,
              });
            if (reach.statusActionsFor?.(machine.id) === false) return yield* updateRequired;
            const failure = new AssistantNeedsYouError({ detail: error.detail });
            if (error.kind !== "timeout") return yield* failure;
            const board = yield* reach
              .call(
                machine,
                "status.list",
                {
                  projectId: input.projectId,
                  includeHidden: true,
                },
                current.caller,
                StatusListResult,
                { fresh: true },
              )
              .pipe(Effect.mapError(() => failure));
            const row = board.statuses.find((entry) => entry.id === input.statusId);
            const saved = reconciledStatusAction(input, row);
            if (saved !== undefined) return saved;
            // A legacy peer cannot identify a restored row. Replay its durable receipt.
            if (input.action === "undo-done" && row && row.userUndoFrom === undefined)
              return yield* write.pipe(Effect.mapError(() => failure));
            return yield* failure;
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            const cache = peerReads.get(machine.id);
            if (cache) {
              cache.generation++;
              delete cache.value;
            }
          }),
        ),
      );
    });
  const routeCard =
    <I extends StatusHistoryInput, A, Encoded>(
      op: "status.history" | "status.move" | "status.submit",
      local: (input: I) => Effect.Effect<A, AssistantNeedsYouError>,
      result: Schema.Codec<A, Encoded>,
      legacy?: A,
    ) =>
    (input: I) =>
      Effect.gen(function* () {
        if (input.environmentId === (yield* environment.getEnvironmentId))
          return yield* local(input);
        const current = yield* context;
        const machine = (yield* reach.machines).find((m) => m.id === input.environmentId);
        if (!machine || !isProjectInAssistantReach(current.settings, input.projectId))
          return yield* new AssistantNeedsYouError({
            detail: "This Project is outside the Assistant's reach.",
          });
        if (reach.statusCardFor?.(machine.id) !== true) {
          if (legacy !== undefined) return legacy;
          return yield* new AssistantNeedsYouError({
            detail: `Update Control Plane on ${machine.label} to use this.`,
          });
        }
        const value = yield* reach
          .call(machine, op, input, current.caller, result, { fresh: true })
          .pipe(Effect.mapError((error) => new AssistantNeedsYouError({ detail: error.detail })));
        if (op !== "status.history") {
          const cached = peerReads.get(machine.id);
          if (cached) {
            cached.generation++;
            delete cached.value;
          }
        }
        return value;
      });
  const hold = (input: StatusHoldInput) =>
    Effect.gen(function* () {
      const current = yield* context;
      if (!isProjectInAssistantReach(current.settings, input.projectId)) return false;
      if (input.environmentId === (yield* environment.getEnvironmentId))
        return (yield* holdLocally(input)).recorded;
      const machine = (yield* reach.machines).find((m) => m.id === input.environmentId);
      if (!machine) return false;
      const result = yield* reach
        .call(machine, "status.hold", input, current.caller, StatusHoldResult, {
          fresh: true,
        })
        .pipe(Effect.option);
      return Option.isSome(result) && result.value.recorded;
    });
  // A numbered answer must not resolve against the five-second overview
  // cache. Invalidate in-flight generations as well as completed reads.
  const readFresh = Effect.suspend(() => {
    for (const peer of peerReads.values()) {
      peer.generation++;
      delete peer.value;
    }
    return read;
  });
  return {
    read,
    readFresh,
    reply,
    action,
    hold,
    statusHistory: routeCard("status.history", card.history, StatusHistoryResult, { updates: [] }),
    statusSubmit: routeCard("status.submit", card.submit, AssistantNeedsYouReplyResult),
    statusMove: routeCard("status.move", card.move, StatusMoveResult),
  } satisfies AssistantNeedsYouShape;
});

export const AssistantNeedsYouLive = Layer.effect(AssistantNeedsYou, make).pipe(
  Layer.provide(ProjectionTurnRepositoryLive),
);
