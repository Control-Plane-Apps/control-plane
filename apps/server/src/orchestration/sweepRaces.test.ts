/**
 * Each sweep lists threads once and then lets other commands run between its steps. These
 * run the real engine, so they cover its guards as well as the sweeps themselves.
 */
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type PullRequestRef,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { GitManager } from "../git/GitManager.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolver } from "../project/RepositoryIdentityResolver.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { OrchestrationEngineLive } from "./Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import * as PullRequestSyncReactor from "./PullRequestSyncReactor.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "./ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "./ThreadPlanProgress.ts";
import * as ThreadPullRequestReactor from "./ThreadPullRequestReactor.ts";
import * as ThreadSettlementReactor from "./ThreadSettlementReactor.ts";

const CREATED = "2026-09-28T10:00:00.000Z";
const MERGED = "2026-09-28T11:00:00.000Z";
const NOW = "2026-09-28T12:00:00.000Z";
const PROJECT = ProjectId.make("project");
const REPOSITORY = "owner/repository";
const URL = `https://github.com/${REPOSITORY}/pull/42`;
const steady = ThreadId.make("steady");
const working = ThreadId.make("working");
const archived = ThreadId.make("archived");
const deleted = ThreadId.make("deleted");
const threads = [working, archived, deleted, steady];

const identity = {
  canonicalKey: `github.com/${REPOSITORY}`,
  provider: "github",
  displayName: REPOSITORY,
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: `git@github.com:${REPOSITORY}.git`,
  },
};

const EngineLayer = OrchestrationEngineLive.pipe(
  Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
  Layer.provideMerge(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provideMerge(OrchestrationProjectionPipelineLive),
  Layer.provide(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provideMerge(
    Layer.succeed(RepositoryIdentityResolver, { resolve: () => Effect.succeed(identity) }),
  ),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-sweep-races-" })),
  Layer.provideMerge(NodeServices.layer),
);

const seed = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(NOW));
  const engine = yield* OrchestrationEngineService;
  yield* engine.dispatch({
    type: "project.create",
    commandId: CommandId.make("project"),
    projectId: PROJECT,
    title: "Project",
    workspaceRoot: "/tmp/sweep-races",
    createdAt: CREATED,
  });
  for (const threadId of threads)
    yield* engine.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: PROJECT,
      title: threadId,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "feature",
      worktreePath: null,
      createdAt: CREATED,
    });
  return engine;
});

/** What people do to the three other threads while a sweep that listed all four is running. */
const changeThreads = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  yield* engine.dispatch({
    type: "thread.turn.start",
    commandId: CommandId.make("start-turn"),
    threadId: working,
    message: {
      messageId: MessageId.make("message"),
      role: "user",
      text: "Continue",
      attachments: [],
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: NOW,
  });
  yield* engine.dispatch({
    type: "thread.archive",
    commandId: CommandId.make("archive"),
    threadId: archived,
  });
  yield* engine.dispatch({
    type: "thread.delete",
    commandId: CommandId.make("delete"),
    threadId: deleted,
  });
}).pipe(Effect.orDie);

/** Host answers. The first one arrives only after `changeThreads`. */
const hostLayer = Layer.unwrap(
  Effect.gen(function* () {
    const context = yield* Effect.context<OrchestrationEngineService>();
    const changeOnce = yield* Effect.cached(changeThreads.pipe(Effect.provideContext(context)));
    const pullRequest = {
      number: 42,
      title: "Pull request",
      url: URL,
      state: "merged" as const,
      updatedAt: MERGED,
      closedAt: null,
      mergedAt: MERGED,
    };
    return Layer.mergeAll(
      Layer.mock(GitManager)({
        branchPullRequest: () =>
          changeOnce.pipe(
            Effect.as({
              ...pullRequest,
              baseRef: "main",
              headRef: "feature",
              repositoryKey: identity.canonicalKey,
            }),
          ),
      }),
      Layer.mock(PullRequestService)({
        summary: (input: PullRequestRef) =>
          changeOnce.pipe(
            Effect.as({
              ...pullRequest,
              ...input,
              provider: "github" as const,
              headBranch: "feature",
              baseBranch: "main",
            }),
          ),
        stack: () => Effect.succeed(null),
        subscribeMerges: Effect.succeed(Stream.empty),
      }),
      Layer.mock(ServerSettingsService)({
        getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleOnMerge: true }),
        subscribeChanges: Effect.succeed(Stream.empty),
      }),
    );
  }),
);

/** The thread of each event of this type, sorted by name. */
const eventsOf = (type: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string }>`SELECT stream_id AS id
      FROM orchestration_events WHERE event_type = ${type} ORDER BY stream_id`;
    return rows.map((row) => row.id);
  });

it.effect("settles only the thread nobody touched during the sweep", () =>
  Effect.gen(function* () {
    yield* seed;
    yield* Effect.gen(function* () {
      const reactor = yield* ThreadSettlementReactor.ThreadSettlementReactor;
      yield* reactor.start();
      yield* TestClock.adjust(0);
      yield* reactor.drain;
    }).pipe(Effect.provide(ThreadSettlementReactor.layer.pipe(Layer.provide(hostLayer))));
    expect(yield* eventsOf("thread.archived")).toEqual([archived]);
    expect(yield* eventsOf("thread.settled")).toEqual([steady]);
  }).pipe(Effect.scoped, Effect.provide(EngineLayer)),
);

it.effect("saves discovered pull requests only on threads that are still there", () =>
  Effect.gen(function* () {
    yield* seed;
    yield* Effect.gen(function* () {
      const reactor = yield* ThreadPullRequestReactor.ThreadPullRequestReactor;
      yield* reactor.start();
      yield* TestClock.adjust(0);
      yield* reactor.drain;
    }).pipe(Effect.provide(ThreadPullRequestReactor.layer.pipe(Layer.provide(hostLayer))));
    expect(yield* eventsOf("thread.archived")).toEqual([archived]);
    // A turn does not change which pull request the branch has.
    expect(yield* eventsOf("thread.meta-updated")).toEqual([steady, working]);
  }).pipe(Effect.scoped, Effect.provide(EngineLayer)),
);

it.effect("syncs pull request state only to threads that are still there", () =>
  Effect.gen(function* () {
    const engine = yield* seed;
    for (const threadId of threads)
      yield* engine.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make(`link:${threadId}`),
        threadId,
        host: "github.com",
        repository: REPOSITORY,
        number: 42,
        url: URL,
        source: "manual",
      });
    yield* Effect.gen(function* () {
      const reactor = yield* PullRequestSyncReactor.PullRequestSyncReactor;
      yield* reactor.start();
      yield* TestClock.adjust(0);
      yield* reactor.drain;
    }).pipe(Effect.provide(PullRequestSyncReactor.layer.pipe(Layer.provide(hostLayer))));
    expect(yield* eventsOf("thread.archived")).toEqual([archived]);
    // A turn does not change the pull request's own state.
    expect(yield* eventsOf("thread.pull-request-synced")).toEqual([steady, working]);
  }).pipe(Effect.scoped, Effect.provide(EngineLayer)),
);
