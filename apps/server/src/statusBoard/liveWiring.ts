/**
 * Joins the agent progress feed to what writes Status lines. Pull request and
 * release facts have their own listeners and need no model. What agents say
 * goes to the status model as evidence, and agents on no line go to new work.
 *
 * The status model attaches itself. Until it does, or when it is off, lines
 * keep their last words and only new work that proves its own line is placed.
 *
 * @module liveWiring
 */
import { ProjectId, ProjectStatusId } from "@cp/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { makeStatusPlacements } from "../agentMachines/statusPlacements.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { localStatusOwner } from "../orchestration/statusModel.ts";
import { withProjectWriter } from "../reach/projectMoveFence.ts";
import { forkParked } from "../serverActivation.ts";
import { addStatusProgressSink } from "./linkedProgress.ts";
import {
  describeNewAgent,
  handledAgentsFile,
  linePullRequests,
  makeNewWork,
  startedAgents,
} from "./newWork.ts";
import { quietly } from "./statusFact.ts";
import type { NewAgent } from "./statusBoardActions.ts";

export interface AgentEvidence {
  readonly projectId: ProjectId;
  /** One line each: the model refuses evidence that could be about several. */
  readonly statusId: ProjectStatusId;
  readonly text: string;
  readonly from: string;
  readonly at: string;
}

/** What the status model offers. Both return at once and never wait for a reply. */
export interface StatusModelHook {
  readonly addEvidence: (evidence: AgentEvidence) => Effect.Effect<void>;
  /** Runs the model for a Project's `pending` agents soon. False when it cannot. */
  readonly ask: (projectId: ProjectId) => Effect.Effect<boolean>;
}

export interface LiveWiringShape {
  readonly start: Effect.Effect<void, never, Scope.Scope>;
  /** Sends evidence and questions to this model until the scope closes. */
  readonly attach: (model: StatusModelHook) => Effect.Effect<void, never, Scope.Scope>;
  /** New agents to put in the Project's next prompt, with `newWorkInstructions`. */
  readonly pending: (projectId: ProjectId) => Effect.Effect<readonly NewAgent[]>;
  /** The reply's raw `actions`. Checked against the board as it is now. */
  readonly apply: (projectId: ProjectId, actions: unknown) => Effect.Effect<void>;
}

export const LiveWiring = Context.Reference<LiveWiringShape>("cp/statusBoard/LiveWiring", {
  defaultValue: () => ({
    start: Effect.void,
    attach: () => Effect.void,
    pending: () => Effect.succeed([]),
    apply: () => Effect.void,
  }),
});

export const make = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const sql = yield* SqlClient.SqlClient;
  const placements = yield* makeStatusPlacements;
  const { stateDir } = yield* ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  let model: StatusModelHook | undefined;

  /** The Project's own board, only while this server owns it. */
  const ownBoard = Effect.fnUntraced(function* (projectId: ProjectId) {
    const project = Option.getOrUndefined(yield* snapshots.getProjectShellById(projectId));
    const board = project?.assistant;
    if (!board || !(yield* localStatusOwner(sql, projectId, board.coordinatorThreadId))) return;
    return { coordinator: board.coordinatorThreadId, rows: board.statuses ?? [] };
  });

  const newWorkFrom = (handled: Effect.Success<ReturnType<typeof handledAgentsFile>>) =>
    makeNewWork({
      handled,
      describe: (projectId, agent) =>
        placements.pipe(
          Effect.flatMap((records) => describeNewAgent(sql, records, projectId, agent)),
        ),
      board: Effect.fnUntraced(function* (projectId) {
        const board = yield* ownBoard(projectId);
        if (!board) return;
        return { rows: board.rows, pullRequests: yield* linePullRequests(sql, board.rows) };
      }),
      dispatch: (command) =>
        withProjectWriter(
          sql,
          command.projectId,
          engine.dispatch({ ...command, statusId: ProjectStatusId.make(command.statusId) }),
          "status",
        ),
      ask: (projectId) => Effect.suspend(() => model?.ask(projectId) ?? Effect.succeed(false)),
    });
  type NewWork = ReturnType<typeof newWorkFrom>;
  /** Set once this server is the active one, so the saved agents are read after the last writer. */
  const ready = yield* Deferred.make<NewWork>();
  const newWork = Deferred.await(ready);

  /** Finds agents that have said nothing yet. */
  const lookFor = Effect.fnUntraced(function* (projectId: ProjectId, since: string) {
    const board = yield* ownBoard(projectId);
    if (!board) return;
    const { report } = yield* newWork;
    const agents = yield* startedAgents(
      sql,
      yield* placements,
      projectId,
      board.coordinator,
      since,
    );
    for (const agent of agents) yield* report(projectId, agent);
  });

  const start = Effect.gen(function* () {
    yield* addStatusProgressSink({
      progress: Effect.fnUntraced(function* ({ projectId, route, text, title, at }) {
        const id = ProjectId.make(projectId);
        if (route.kind === "unrouted")
          return yield* newWork.pipe(
            Effect.flatMap(({ report }) => report(id, route.agentThreadId)),
            quietly("new agent"),
          );
        for (const statusId of route.statusIds)
          yield* (
            model?.addEvidence({
              projectId: id,
              statusId: ProjectStatusId.make(statusId),
              text,
              from: title,
              at,
            }) ?? Effect.void
          );
      }),
      pullRequest: ({ projectId, threadId, current, route }) =>
        newWork.pipe(
          Effect.flatMap(({ report, pullRequest }) => {
            pullRequest(threadId, current.url);
            return route.kind === "unrouted"
              ? report(ProjectId.make(projectId), route.agentThreadId)
              : Effect.void;
          }),
          quietly("new agent"),
        ),
    });
    const events = yield* engine.subscribeDomainEvents;
    yield* forkParked(
      Effect.gen(function* () {
        const handled = yield* handledAgentsFile(path.join(stateDir, "status-new-work.json"));
        const work = newWorkFrom(handled);
        yield* Deferred.succeed(ready, work);
        const since = DateTime.formatIso(DateTime.makeUnsafe(handled.since));
        const look = (projectId: ProjectId) => lookFor(projectId, since).pipe(quietly("new work"));
        yield* Effect.forkChild(work.run);
        yield* snapshots
          .getProjectShells()
          .pipe(
            Effect.flatMap(
              Effect.forEach(
                ({ id, assistant }) => (assistant && !assistant.scope ? look(id) : Effect.void),
                { discard: true },
              ),
            ),
            quietly("new work"),
          );
        yield* Stream.runForEach(events, (event) =>
          (event.type === "thread.created" && event.payload.createdByThreadId) ||
          (event.type === "project.meta-updated" && event.commandId?.startsWith("remote-status:"))
            ? look(event.payload.projectId)
            : Effect.void,
        );
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );
  });

  return {
    start,
    attach: (hook) =>
      Effect.acquireRelease(
        Effect.sync(() => void (model = hook)),
        () =>
          Effect.sync(() => {
            if (model === hook) model = undefined;
          }),
      ),
    pending: (projectId) =>
      Deferred.isDone(ready).pipe(
        Effect.flatMap((done) =>
          done ? Effect.map(newWork, (work) => work.pending(projectId)) : Effect.succeed([]),
        ),
      ),
    apply: (projectId, actions) =>
      newWork.pipe(
        Effect.flatMap((work) => work.apply(projectId, actions)),
        quietly("new work reply"),
      ),
  } satisfies LiveWiringShape;
});

export const layer = Layer.effect(LiveWiring, make);
