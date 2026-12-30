import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  REACH_RESULT_ACTIVITY_KIND,
  SCHEDULE_MESSAGE_PREFIX,
  ThreadId,
  TurnId,
  type ChatAttachment,
  type OrchestrationAgentMessageSource,
  type OrchestrationSessionStatus,
  type OrchestrationShellSnapshot,
  type OrchestrationThreadDetailSnapshot,
  type ProviderRuntimeEvent,
  type ProviderSession,
} from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Etag, HttpPlatform, HttpRouter } from "effect/unstable/http";
import * as HttpApi from "effect/unstable/httpapi/HttpApi";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";

import { linkTokenSubject } from "../agentMachines/linkToken.ts";
import type { RemoteAgentRecord } from "../agentMachines/RemoteAgentStore.ts";
import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { makeMemoryRemoteAgentStore, makeRecord } from "../agentMachines/testFixtures.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import { ServerConfig } from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { makeSqlitePersistenceLive } from "../persistence/Layers/Sqlite.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { ProviderSessionDirectoryLive } from "../provider/Layers/ProviderSessionDirectory.ts";
import { ProviderAuthService } from "../provider/Services/ProviderAuthService.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ProviderSessionDirectory } from "../provider/Services/ProviderSessionDirectory.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { makeProviderRegistryLayer } from "../provider/testUtils/providerRegistryMock.ts";
import { Reach, unlinkedReach } from "../reach/Reach.ts";
import { ServerActivation } from "../serverActivation.ts";
import { ServerShutdown } from "../serverShutdown.ts";
import { reconcileProviderSessions } from "../serverRuntimeStartup.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { NUDGE_MESSAGE_PREFIX } from "../quietThreads/coordinatorNudge.ts";
import * as AgentCompletionReactor from "./AgentCompletionReactor.ts";
import { markAnswered } from "./waitingStarts.ts";
import {
  agentDeliveryStartId,
  agentPeerMessageId,
  agentPushId,
  CUT_OFF_BY_RESTART,
} from "./agentProtocol.ts";
import { orchestrationHttpApiLayer } from "./http.ts";
import { OrchestrationEngineLive } from "./Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import {
  assignedStartRefusal,
  judgeRequest,
  remoteResultText,
  remoteStartFailureDetail,
} from "../agentMachines/remoteAgentState.ts";
import { ProviderCommandReactorLive } from "./Layers/ProviderCommandReactor.ts";
import { ProviderRuntimeIngestionLive } from "./Layers/ProviderRuntimeIngestion.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProviderCommandReactor } from "./Services/ProviderCommandReactor.ts";
import { ProviderRuntimeIngestionService } from "./Services/ProviderRuntimeIngestion.ts";
import * as ThreadBackgroundLiveness from "./ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "./ThreadPlanProgress.ts";

const createdAt = "2026-01-01T00:00:00.000Z";
const provider = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");
const PROJECT = ProjectId.make("project");
const COORDINATOR = ThreadId.make("coordinator");
const WORKER = ThreadId.make("worker");
const OTHER = ThreadId.make("other");

type Step = "start" | "send" | "compact";

/** A provider that hangs at the chosen step, so the test can kill the server there. */
const makeProvider = (
  hangAt: (step: Step, threadId: string) => boolean = () => false,
  /** What the provider reports, for a test that runs the ingestion as well. */
  events?: Queue.Queue<ProviderRuntimeEvent>,
) => {
  const sent: Array<{ readonly threadId: string; readonly text: string }> = [];
  const compacted: string[] = [];
  const interrupted: string[] = [];
  const stopped: string[] = [];
  const held = Deferred.makeUnsafe<void>();
  const sessions = new Map<string, ProviderSession>();
  const reached = new Map<string, Deferred.Deferred<void>>();
  const signal = (key: string) => {
    const deferred = reached.get(key) ?? Deferred.makeUnsafe<void>();
    reached.set(key, deferred);
    return deferred;
  };
  const step = (name: Step, threadId: string) =>
    Deferred.succeed(signal(`${name} ${threadId}`), undefined).pipe(
      Effect.andThen(
        hangAt(name, threadId)
          ? Deferred.await(held).pipe(
              Effect.onInterrupt(() => Effect.sync(() => void interrupted.push(threadId))),
            )
          : Effect.void,
      ),
    );
  const layer = Layer.mock(ProviderService)({
    getInstanceInfo: (instanceId) =>
      Effect.succeed({
        instanceId,
        driverKind: provider,
        enabled: true,
        displayName: undefined,
        continuationIdentity: { driverKind: provider, continuationKey: "codex:synthetic" },
      }),
    getCapabilities: () => Effect.succeed({ sessionModelSwitch: "in-session" as const }),
    listSessions: () => Effect.sync(() => [...sessions.values()]),
    isSessionBusy: () => Effect.succeed(false),
    startSession: (threadId, input) =>
      Effect.gen(function* () {
        yield* step("start", threadId);
        const session: ProviderSession = {
          threadId,
          provider,
          providerInstanceId,
          runtimeMode: input.runtimeMode,
          status: "ready",
          createdAt,
          updatedAt: createdAt,
          resumeCursor: { threadId },
          ...(input.cwd ? { cwd: input.cwd } : {}),
        };
        sessions.set(threadId, session);
        return session;
      }),
    sendTurn: ({ threadId, input }) =>
      Effect.sync(() => void sent.push({ threadId, text: input ?? "" })).pipe(
        Effect.andThen(step("send", threadId)),
        Effect.as({ threadId, turnId: TurnId.make(`turn-${threadId}-${sent.length}`) }),
      ),
    compactThread: (threadId) =>
      Effect.sync(() => void compacted.push(threadId)).pipe(
        Effect.andThen(step("compact", threadId)),
      ),
    interruptTurn: () => Effect.void,
    stopSession: ({ threadId }) =>
      Effect.sync(() => {
        stopped.push(threadId);
        sessions.delete(threadId);
      }),
    streamEvents: events ? Stream.fromQueue(events) : Stream.never,
  });
  return {
    sent,
    compacted,
    interrupted,
    stopped,
    layer,
    /** What a step that hangs gets when the provider goes down with the server. */
    exit: Deferred.die(held, new Error("The provider exited.")),
    /** Lets every step that hangs answer. */
    release: Deferred.succeed(held, undefined),
    emit: (event: ProviderRuntimeEvent) =>
      events ? Queue.offer(events, event) : Effect.die("This provider reports nothing."),
    reached: (name: Step, threadId: string) => Deferred.await(signal(`${name} ${threadId}`)),
  };
};
type FakeProvider = ReturnType<typeof makeProvider>;
type Source = OrchestrationAgentMessageSource;

const server = (
  dbPath: string,
  fake: FakeProvider,
  activation: Effect.Effect<void>,
  remoteAgents: ReadonlyArray<RemoteAgentRecord> = [],
  shutdown = { begun: false },
) =>
  AgentCompletionReactor.layer.pipe(
    Layer.provideMerge(
      ProviderCommandReactorLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderAuthService, {
              tryHandlePromptCommand: () => Effect.succeed(false),
            }),
            makeProviderRegistryLayer(),
            Layer.mock(GitWorkflowService.GitWorkflowService)({}),
            Layer.mock(TextGeneration)({}),
            Layer.mock(VcsStatusBroadcaster)({}),
          ),
        ),
      ),
    ),
    Layer.provideMerge(fake.layer),
    Layer.provideMerge(
      Layer.effect(
        RemoteAgentStore,
        makeMemoryRemoteAgentStore.pipe(
          Effect.tap((store) => Effect.forEach(remoteAgents, store.put, { discard: true })),
        ),
      ),
    ),
    Layer.provideMerge(ServerSettingsService.layerTest({})),
    Layer.provideMerge(OrchestrationEngineLive),
    Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
    Layer.provideMerge(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provideMerge(OrchestrationProjectionPipelineLive),
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provideMerge(
      ProviderSessionDirectoryLive.pipe(Layer.provide(ProviderSessionRuntime.layer)),
    ),
    Layer.provideMerge(makeSqlitePersistenceLive(dbPath)),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-waiting-starts-" })),
    Layer.provideMerge(Layer.succeed(ServerActivation, activation)),
    Layer.provideMerge(Layer.succeed(ServerShutdown, shutdown)),
    Layer.provideMerge(NodeServices.layer),
  );

/** The startup order of `serverRuntimeStartup.ts`, up to the point where commands are accepted. */
const boot = Effect.fnUntraced(function* (live: ReadonlySet<ThreadId> = new Set()) {
  yield* AgentCompletionReactor.recoverUnadoptedAsks(live);
  yield* (yield* ProviderCommandReactor).start();
  const completion = yield* AgentCompletionReactor.AgentCompletionReactor;
  yield* completion.start();
  yield* reconcileProviderSessions;
  yield* completion.recoverWaitingStarts(live);
});

class PeerApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.orchestration) {}

/** Reads threads over the real route, as a home that polls this machine, or as another client. */
const makeShellRoute = Effect.gen(function* () {
  let link = true;
  const web = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(PeerApi).pipe(
      Layer.provide(orchestrationHttpApiLayer),
      Layer.provide(
        Layer.succeed(EnvironmentAuthenticatedAuth, (request) =>
          Effect.suspend(() =>
            request.pipe(
              Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                sessionId: AuthSessionId.make("reader"),
                subject: link ? linkTokenSubject("home") : "cli",
                method: "bearer-access-token",
                scopes: new Set(
                  link
                    ? (["orchestration:read", "orchestration:operate"] as const)
                    : (["orchestration:read"] as const),
                ),
              }),
            ),
          ),
        ),
      ),
      Layer.provide(Layer.succeed(Reach, unlinkedReach)),
      Layer.provide(Layer.mock(ProjectCloneTracker)({})),
      Layer.provide(Layer.mock(ProviderRegistry)({})),
      Layer.provide(Layer.mock(GitVcsDriver)({})),
      Layer.provide(Layer.succeed(OrchestrationEngineService, yield* OrchestrationEngineService)),
      Layer.provide(Layer.succeed(ProjectionSnapshotQuery, yield* ProjectionSnapshotQuery)),
      Layer.provide(Layer.succeed(SqlClient.SqlClient, yield* SqlClient.SqlClient)),
      Layer.provideMerge(Layer.succeed(ServerConfig, yield* ServerConfig)),
      Layer.provideMerge(WorkspacePaths.layer),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provideMerge(NodeServices.layer),
    ),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
  const get = (path: string, reader: "home" | "client") =>
    Effect.promise(async () => {
      link = reader === "home";
      const response = await web.handler(new Request(`http://localhost/api/orchestration/${path}`));
      assert.strictEqual(response.status, 200);
      return response.json();
    });
  const read = (threadId: ThreadId, reader: "home" | "client" = "home") =>
    get("shell", reader).pipe(
      Effect.map((shell) =>
        (shell as OrchestrationShellSnapshot).threads.find((thread) => thread.id === threadId),
      ),
    );
  const detail = (threadId: ThreadId, reader: "home" | "client" = "home") =>
    get(`threads/${threadId}?turnLimit=2&agentTurns=true`, reader).pipe(
      Effect.map((body) => body as OrchestrationThreadDetailSnapshot),
    );
  yield* read(WORKER);
  return Object.assign(read, { detail });
});
type ShellRoute = Effect.Success<typeof makeShellRoute>;

const settle = Effect.gen(function* () {
  const commands = yield* ProviderCommandReactor;
  const completion = yield* AgentCompletionReactor.AgentCompletionReactor;
  // A reported failure becomes a result, which starts the agent that asked.
  for (let pass = 0; pass < 3; pass++) {
    yield* commands.drain;
    yield* completion.drain;
    // It pauses between its lookups.
    yield* Effect.yieldNow;
  }
});

/**
 * Runs `before` on one server and `after` on the next. The database is copied
 * while the first server still runs, so the second one gets exactly what a
 * killed process leaves behind and none of what a shutdown would add.
 */
const killAndRestart = <A, E, R, B, E2, R2>(options: {
  readonly hangAt?: (step: Step, threadId: string) => boolean;
  /** False when the server dies between the commit and its reactors. */
  readonly reactors?: false;
  readonly before: (fake: FakeProvider, shutdown: { begun: boolean }) => Effect.Effect<A, E, R>;
  readonly whileDown?: Effect.Effect<unknown, SqlError, SqlClient.SqlClient>;
  /** Kills the second server as well, once this is done. `after` then runs on a third. */
  readonly killedAgain?: (
    fake: FakeProvider,
  ) => Effect.Effect<
    unknown,
    SqlError,
    | SqlClient.SqlClient
    | OrchestrationEngineService
    | ProviderSessionDirectory
    | ProviderCommandReactor
    | AgentCompletionReactor.AgentCompletionReactor
  >;
  /** Threads that already have a provider session when the server recovers. */
  readonly live?: ReadonlySet<ThreadId>;
  readonly hangAfter?: (step: Step, threadId: string) => boolean;
  /** Agents of this Project on other machines. */
  readonly remoteAgents?: ReadonlyArray<RemoteAgentRecord>;
  /** Gets the HTTP route of each server that starts again, built before it resumes anything. */
  readonly route?: (read: ShellRoute) => void;
  readonly after: (fake: FakeProvider, first: FakeProvider) => Effect.Effect<B, E2, R2>;
}) =>
  Effect.gen(function* () {
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const first = makeProvider(options.hangAt);
    const shutdown = { begun: false };
    const activated = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(activated, Effect.void);
    yield* Effect.gen(function* () {
      if (options.reactors !== false) yield* boot();
      yield* seed;
      yield* options.before(first, shutdown);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`VACUUM INTO ${`${dir}/after.sqlite`}`;
    }).pipe(
      Effect.scoped,
      Effect.provide(
        server(`${dir}/before.sqlite`, first, Deferred.await(activated), [], shutdown),
      ),
    );
    const restart = <C, E3, R3>(
      file: string,
      fake: FakeProvider,
      use: Effect.Effect<C, E3, R3>,
      whileDown?: Effect.Effect<unknown, SqlError, SqlClient.SqlClient>,
    ) =>
      Effect.suspend(() => {
        const activation = Deferred.makeUnsafe<void>();
        return Effect.gen(function* () {
          if (whileDown) yield* whileDown;
          if (options.route) options.route(yield* makeShellRoute);
          yield* boot(options.live);
          yield* Deferred.succeed(activation, undefined);
          return yield* use;
        }).pipe(
          Effect.scoped,
          Effect.provide(
            server(`${dir}/${file}`, fake, Deferred.await(activation), options.remoteAgents),
          ),
        );
      });
    const second = makeProvider(options.hangAfter, yield* Queue.unbounded<ProviderRuntimeEvent>());
    if (!options.killedAgain)
      return yield* restart(
        "after.sqlite",
        second,
        options.after(second, first),
        options.whileDown,
      );
    yield* restart(
      "after.sqlite",
      second,
      Effect.gen(function* () {
        yield* options.killedAgain!(second);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`VACUUM INTO ${`${dir}/again.sqlite`}`;
      }),
      options.whileDown,
    );
    const third = makeProvider();
    return yield* restart("again.sqlite", third, options.after(third, second));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

let commands = 0;
const commandId = (label: string) => CommandId.make(`${label}-${++commands}`);

const createThread = (threadId: ThreadId, createdByThreadId?: ThreadId, projectId = PROJECT) =>
  Effect.gen(function* () {
    yield* (yield* OrchestrationEngineService).dispatch({
      type: "thread.create",
      commandId: commandId("create"),
      threadId,
      projectId,
      title: threadId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt,
      ...(createdByThreadId ? { createdByThreadId } : {}),
    });
  });

/** `manager` is the thread the worker belongs to. */
const seedFor = (manager: ThreadId) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* engine.dispatch({
      type: "project.create",
      commandId: commandId("project"),
      projectId: PROJECT,
      title: "Project",
      workspaceRoot: "/synthetic/project",
      createdAt,
    });
    yield* createThread(COORDINATOR);
    yield* engine.dispatch({
      type: "project.meta.update",
      commandId: commandId("coordinator"),
      projectId: PROJECT,
      assistant: { coordinatorThreadId: COORDINATOR },
    });
    yield* createThread(OTHER, COORDINATOR);
    yield* createThread(WORKER, manager);
  });
const seed = seedFor(COORDINATOR);

const send = (
  threadId: ThreadId,
  id: string,
  text = `text of ${id}`,
  source?: OrchestrationAgentMessageSource,
  options: {
    readonly attachments?: ReadonlyArray<ChatAttachment>;
    readonly runtimeMode?: "full-access" | "approval-required";
    readonly commandId?: string;
    readonly unanswered?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    yield* (yield* OrchestrationEngineService).dispatch(
      {
        type: "thread.turn.start",
        commandId: options.commandId ? CommandId.make(options.commandId) : commandId("send"),
        threadId,
        message: {
          messageId: MessageId.make(id),
          role: "user",
          text,
          attachments: options.attachments ?? [],
          ...(source ? { source } : {}),
        },
        runtimeMode: options.runtimeMode ?? "full-access",
        interactionMode: "default",
        createdAt,
      },
      options.unanswered ? { unansweredStart: true } : undefined,
    );
  });

const setSession = (
  threadId: ThreadId,
  status: OrchestrationSessionStatus,
  activeTurnId: string | null = null,
) =>
  Effect.gen(function* () {
    yield* (yield* OrchestrationEngineService).dispatch({
      type: "thread.session.set",
      commandId: commandId("session"),
      threadId,
      session: {
        threadId,
        status,
        providerName: "codex",
        providerInstanceId,
        runtimeMode: "full-access",
        activeTurnId: activeTurnId === null ? null : TurnId.make(activeTurnId),
        lastError: null,
        updatedAt: createdAt,
      },
      createdAt,
    });
  });

const change = (statement: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError>) =>
  Effect.flatMap(SqlClient.SqlClient, statement);

/** What a server without reactors would have recorded once the provider ran `id`. */
const began = (threadId: ThreadId, id: string, turnId: string) =>
  change(
    (sql) =>
      sql`UPDATE waiting_turn_starts SET handed_over_at = ${createdAt} WHERE message_id = ${id}`,
  ).pipe(Effect.andThen(setSession(threadId, "running", turnId)));

/** The provider session a restart needs to continue the running turn. */
const canContinue = (threadId: ThreadId, turnId: string) =>
  Effect.gen(function* () {
    yield* (yield* ProviderSessionDirectory).upsert({
      threadId,
      provider,
      providerInstanceId,
      runtimeMode: "full-access",
      status: "running",
      resumeCursor: { threadId },
      runtimePayload: { activeTurnId: turnId },
    });
  });

/** Records one finished turn, as the live server does. */
const finishTurn = (fake: FakeProvider, threadId: ThreadId, id: string) =>
  Effect.gen(function* () {
    yield* send(threadId, id);
    yield* fake.reached("send", threadId);
    yield* (yield* ProviderCommandReactor).drain;
    yield* setSession(threadId, "running", `turn-of-${id}`);
    yield* setSession(threadId, "ready");
  });

/** An event of a release that does not know the table, so it leaves every row as it was. */
const olderRelease = (
  options: { readonly type?: string; readonly payload?: Record<string, unknown> } = {},
) =>
  change(
    (sql) => sql`
      INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version,
        event_type, occurred_at, command_id, actor_kind, payload_json, metadata_json)
      VALUES ('older', 'thread', ${WORKER}, 1000, ${options.type ?? "thread.meta-updated"},
        ${createdAt}, 'older', 'server',
        ${JSON.stringify({ threadId: WORKER, updatedAt: createdAt, ...options.payload })}, '{}')`,
  );

const waitingRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql<{ id: string }>`
    SELECT message_id AS id FROM waiting_turn_starts WHERE thread_id = ${WORKER}`).map(
    (row) => row.id,
  );
});

const outcome = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const failed = yield* sql<{ id: string }>`
      SELECT json_extract(payload_json, '$.requestId') AS id FROM projection_thread_activities
      WHERE thread_id = ${threadId} AND kind = 'provider.turn.start.failed' ORDER BY rowid`;
    const slots = yield* sql<{ id: string }>`
      SELECT pending_message_id AS id FROM projection_turns
      WHERE thread_id = ${threadId} AND turn_id IS NULL AND state = 'pending'`;
    const bubbles = yield* sql<{ id: string }>`
      SELECT message_id AS id FROM projection_thread_messages
      WHERE thread_id = ${threadId} AND role = 'user' ORDER BY rowid`;
    return {
      failed: failed.map((row) => row.id),
      slots: slots.map((row) => row.id),
      bubbles: bubbles.map((row) => row.id),
    };
  });

const notices = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql<{ id: string }>`
      SELECT json_extract(payload_json, '$.messageId') AS id FROM projection_thread_activities
      WHERE thread_id = ${threadId} AND kind = 'agent-send.dropped' ORDER BY rowid`).map(
      (row) => row.id,
    );
  });

const sentTo = (fake: FakeProvider, threadId: ThreadId) =>
  fake.sent.filter((turn) => turn.threadId === threadId).map((turn) => turn.text);

const ask = { kind: "agent" as const, threadId: COORDINATOR, replyTo: COORDINATOR };
const peer = { kind: "agent" as const, threadId: OTHER };
const peerId = agentPeerMessageId(WORKER, OTHER, "one");
const scheduleId = `${SCHEDULE_MESSAGE_PREFIX}project:nightly:slot`;

/** Every kind of message, started the way its sender starts it. */
const kinds: ReadonlyArray<{
  readonly name: string;
  readonly id: string;
  readonly source?: OrchestrationAgentMessageSource;
}> = [
  { name: "a user message", id: "user" },
  { name: "a coordinator instruction", id: `cp-send:${WORKER}:ask`, source: ask },
  { name: "a first message", id: "cp-agent-message:first", source: ask },
  { name: "a peer message", id: peerId, source: peer },
  { name: "a scheduled prompt", id: scheduleId, source: { kind: "agent", scheduleId: "nightly" } },
];

/** The one message was sent and nothing was reported. */
const expectSentOnce = (fake: FakeProvider, threadId: ThreadId, id: string) =>
  Effect.gen(function* () {
    yield* settle;
    const { failed, bubbles } = yield* outcome(threadId);
    assert.deepStrictEqual(
      { sent: sentTo(fake, threadId), failed, bubbles: bubbles.filter((bubble) => bubble === id) },
      { sent: [`text of ${id}`], failed: [], bubbles: [id] },
    );
  });

/** The one message was reported and never sent again. */
const expectReported = (fake: FakeProvider, threadId: ThreadId, id: string) =>
  Effect.gen(function* () {
    yield* settle;
    const { failed, slots } = yield* outcome(threadId);
    assert.deepStrictEqual(
      { sent: sentTo(fake, threadId), failed, slots },
      { sent: [], failed: [id], slots: [] },
    );
  });

/** The sender heard about the message once, as a result or as a notice. */
const expectSenderTold = (fake: FakeProvider, source?: OrchestrationAgentMessageSource) =>
  Effect.gen(function* () {
    if (!source || source.scheduleId) return;
    const told = [
      ...sentTo(fake, COORDINATOR).filter((text) => text.includes(`threadId ${WORKER}`)),
      ...(yield* notices(COORDINATOR)),
      ...(yield* notices(OTHER)),
    ];
    assert.lengthOf(told, 1);
  });

const CONTINUE = "Continue where you left off.";

describe("messages waiting when the server is killed", () => {
  for (const { name, id, source } of kinds) {
    it.live(`sends ${name} that nothing had picked up`, () =>
      killAndRestart({
        reactors: false,
        before: () => send(WORKER, id, undefined, source),
        after: (fake) => expectSentOnce(fake, WORKER, id),
      }),
    );

    it.live(`sends ${name} to an agent that was asleep`, () =>
      killAndRestart({
        reactors: false,
        before: () =>
          Effect.gen(function* () {
            yield* send(WORKER, "earlier");
            yield* began(WORKER, "earlier", "earlier-turn");
            yield* setSession(WORKER, "stopped");
            yield* send(WORKER, id, undefined, source);
          }),
        after: (fake) => expectSentOnce(fake, WORKER, id),
      }),
    );

    it.live(`sends ${name} whose session was starting`, () =>
      killAndRestart({
        hangAt: (step) => step === "start",
        before: (fake) =>
          send(WORKER, id, undefined, source).pipe(Effect.andThen(fake.reached("start", WORKER))),
        after: (fake) => expectSentOnce(fake, WORKER, id),
      }),
    );

    it.live(`sends ${name} waiting behind a compaction`, () =>
      killAndRestart({
        hangAt: (step) => step === "compact",
        before: (fake) =>
          Effect.gen(function* () {
            yield* finishTurn(fake, WORKER, "earlier");
            yield* send(WORKER, "compact", "/compact");
            yield* fake.reached("compact", WORKER);
            yield* send(WORKER, id, undefined, source);
          }),
        after: (fake) =>
          Effect.gen(function* () {
            yield* settle;
            const { failed } = yield* outcome(WORKER);
            assert.deepStrictEqual(
              { sent: sentTo(fake, WORKER), failed, compacted: fake.compacted },
              // The compaction may have run, so only its own failure is reported.
              { sent: [`text of ${id}`], failed: ["compact"], compacted: [] },
            );
          }),
      }),
    );

    it.live(`reports ${name} the provider may have received`, () =>
      killAndRestart({
        hangAt: (step) => step === "send",
        before: (fake) =>
          send(WORKER, id, undefined, source).pipe(Effect.andThen(fake.reached("send", WORKER))),
        after: (fake) =>
          Effect.gen(function* () {
            yield* expectReported(fake, WORKER, id);
            yield* expectSenderTold(fake, source);
          }),
      }),
    );

    it.live(`reports ${name} the provider took before its turn was recorded`, () =>
      killAndRestart({
        before: (fake) =>
          Effect.gen(function* () {
            yield* send(WORKER, id, undefined, source);
            yield* fake.reached("send", WORKER);
            yield* settle;
          }),
        after: (fake) =>
          Effect.gen(function* () {
            yield* expectReported(fake, WORKER, id);
            yield* expectSenderTold(fake, source);
          }),
      }),
    );

    it.live(`reports ${name} left behind by another release`, () =>
      killAndRestart({
        reactors: false,
        before: () => send(WORKER, id, undefined, source),
        whileDown: olderRelease(),
        after: (fake) =>
          Effect.gen(function* () {
            yield* expectReported(fake, WORKER, id);
            yield* expectSenderTold(fake, source);
          }),
      }),
    );
  }

  /** Stops the server in the normal way while the provider is at `step`. */
  const shutDownDuring = (
    step: Step,
    end: "release" | "exit",
    id: string,
    source?: Source,
    unanswered = false,
  ) =>
    ({
      hangAt: (at: Step) => at === step,
      before: (fake: FakeProvider, shutdown: { begun: boolean }) =>
        Effect.gen(function* () {
          yield* send(WORKER, id, undefined, source, { unanswered });
          yield* fake.reached(step, WORKER);
          shutdown.begun = true;
          yield* fake[end];
          yield* settle;
          assert.deepStrictEqual((yield* outcome(WORKER)).failed, []);
        }),
    }) as const;

  for (const { name, id, source } of kinds) {
    for (const end of ["release", "exit"] as const)
      it.live(`sends ${name} once when a shutdown came before the provider got it (${end})`, () =>
        killAndRestart({
          ...shutDownDuring("start", end, id, source),
          after: (fake, first) =>
            Effect.gen(function* () {
              assert.deepStrictEqual(sentTo(first, WORKER), []);
              yield* expectSentOnce(fake, WORKER, id);
            }),
        }),
      );

    it.live(`reports ${name} once when a shutdown took the provider that had it`, () =>
      killAndRestart({
        ...shutDownDuring("send", "exit", id, source),
        after: (fake) =>
          Effect.gen(function* () {
            yield* expectReported(fake, WORKER, id);
            yield* expectSenderTold(fake, source);
          }),
      }),
    );
  }

  // A home of an older release has said that these did not arrive, unless it got the answer.
  const linkedHome = ThreadId.make("coordinator-of-the-home");
  const linkedAsk = { kind: "agent" as const, threadId: linkedHome };
  for (const [form, id] of [
    ["direct", `cp-remote-send:${WORKER}:one`],
    ["queued", `cp-remote-send:${WORKER}:instruction-one`],
  ] as const) {
    for (const answer of ["never went out", "went out", "is looked up later"] as const)
      it.live(`handles a ${form} message of a linked home whose answer ${answer}`, () =>
        killAndRestart({
          reactors: false,
          before: () =>
            Effect.gen(function* () {
              yield* send(WORKER, id, undefined, linkedAsk, {
                unanswered: answer !== "is looked up later",
              });
              if (answer === "went out")
                yield* markAnswered(yield* SqlClient.SqlClient, WORKER, id);
            }),
          after: (fake) =>
            Effect.gen(function* () {
              if (answer !== "never went out") return yield* expectSentOnce(fake, WORKER, id);
              yield* expectReported(fake, WORKER, id);
              // A home that had it in its queue looks for a turn, and then at the session.
              const query = yield* ProjectionSnapshotQuery;
              const shell = Option.getOrThrow(yield* query.getThreadShellById(WORKER));
              assert.deepInclude(
                judgeRequest({ baselineTurnId: null, thread: shell, sentAgeMs: 0 }),
                { kind: "done", startFailure: true },
              );
              const detail = yield* query.getThreadDetailSnapshot(WORKER, {
                turnLimit: 16,
                agentTurns: true,
              });
              assert.deepStrictEqual(Option.getOrThrow(detail).page?.agentTurns, [
                {
                  requestId: MessageId.make(id),
                  turnId: TurnId.make(`cp-not-run:${id}`),
                  state: "error",
                },
              ]);
              // That home reports it. Nobody here does so as well.
              assert.deepStrictEqual(sentTo(fake, COORDINATOR), []);
              assert.deepStrictEqual(yield* notices(COORDINATOR), []);
            }),
        }),
      );

    it.live(
      `does not send an unanswered ${form} message of a linked home behind a turn that goes on`,
      () =>
        killAndRestart({
          reactors: false,
          before: () =>
            Effect.gen(function* () {
              yield* send(WORKER, "earlier");
              yield* began(WORKER, "earlier", "earlier-turn");
              yield* canContinue(WORKER, "earlier-turn");
              yield* send(WORKER, id, undefined, linkedAsk, { unanswered: true });
            }),
          after: (fake) =>
            Effect.gen(function* () {
              yield* fake.reached("send", WORKER);
              yield* setSession(WORKER, "ready");
              yield* setSession(WORKER, "running", "on again");
              yield* settle;
              assert.deepStrictEqual(sentTo(fake, WORKER), [CONTINUE]);
              assert.deepStrictEqual((yield* outcome(WORKER)).failed, [id]);
            }),
        }),
    );

    it.live(`shows the home of a ${form} message no failure while it is still to be sent`, () =>
      killAndRestart({
        reactors: false,
        before: () =>
          send(WORKER, id, undefined, linkedAsk).pipe(
            Effect.andThen(setSession(WORKER, "starting")),
          ),
        hangAfter: (step, threadId) => step === "start" && threadId === WORKER,
        after: (fake) =>
          Effect.gen(function* () {
            const query = yield* ProjectionSnapshotQuery;
            const judged = query.getThreadShellById(WORKER).pipe(
              Effect.map(Option.getOrThrow),
              Effect.map((thread) => judgeRequest({ baselineTurnId: null, thread, sentAgeMs: 0 })),
            );
            const first = yield* judged;
            yield* fake.reached("start", WORKER);
            assert.deepStrictEqual(
              [first, yield* judged],
              [{ kind: "waiting" }, { kind: "waiting" }],
            );
          }),
      }),
    );

    it.live(
      `does not send a ${form} message of a linked home that a shutdown left unanswered`,
      () =>
        killAndRestart({
          ...shutDownDuring("start", "exit", id, linkedAsk, true),
          after: (fake, first) =>
            Effect.gen(function* () {
              assert.deepStrictEqual(sentTo(first, WORKER), []);
              yield* expectReported(fake, WORKER, id);
            }),
        }),
    );
  }

  const HANDED_OVER = "it may have arrived";
  const handedOver = (id: string) =>
    change(
      (sql) =>
        sql`UPDATE waiting_turn_starts SET handed_over_at = ${createdAt} WHERE message_id = ${id}`,
    );
  /** The agent has run a turn before, so its session is ready. */
  const ranBefore = Effect.gen(function* () {
    yield* send(WORKER, "earlier");
    yield* began(WORKER, "earlier", "earlier-turn");
    yield* setSession(WORKER, "ready");
  });
  const session = Effect.gen(function* () {
    const shell = yield* (yield* ProjectionSnapshotQuery).getThreadShellById(WORKER);
    return Option.getOrThrow(shell).session;
  });

  for (const [form, id] of [
    ["direct", `cp-remote-send:${WORKER}:one`],
    ["queued", `cp-remote-send:${WORKER}:instruction-one`],
    ["first", `cp-agent-message:${linkedHome}:one`],
  ] as const)
    for (const needsModel of [true, false])
      for (const [cause, reason, left] of [
        ["another release ran", "it may or may not have been sent", olderRelease()],
        ["it was being handed over", HANDED_OVER, handedOver(id)],
        [
          "it waited too long",
          "It was not sent",
          change((sql) => sql`UPDATE waiting_turn_starts SET accepted_at = ${createdAt}`),
        ],
      ] as const)
        it.live(
          `tells a linked home that a ${form} message ${needsModel ? "to an agent with a required model " : ""}failed when ${cause}`,
          () => {
            let read: ShellRoute;
            const baselineTurnId = form === "first" ? null : "earlier-turn";
            return killAndRestart({
              reactors: false,
              route: (route) => void (read = route),
              before: () =>
                Effect.gen(function* () {
                  if (form !== "first") yield* ranBefore;
                  yield* send(WORKER, id, undefined, {
                    ...linkedAsk,
                    ...(needsModel ? { requiredModel: "gpt-5-codex" } : {}),
                  });
                  // The agent's latest message, as its home expects.
                  yield* change(
                    (sql) => sql`UPDATE projection_thread_messages
                      SET created_at = '2026-01-01T00:00:01.000Z' WHERE message_id = ${id}`,
                  );
                }),
              whileDown: left,
              after: (fake) =>
                Effect.gen(function* () {
                  yield* expectReported(fake, WORKER, id);
                  const thread = yield* read(WORKER);
                  assert.isDefined(thread);
                  const verdict = judgeRequest({ baselineTurnId, thread, sentAgeMs: 0 });
                  assert.deepInclude(verdict, { kind: "done", startFailure: true });
                  assert.nestedInclude(verdict, { "outcome.kind": "failed-to-start" });
                  const { thread: full } = yield* read.detail(WORKER);
                  const detail = remoteStartFailureDetail({
                    activities: full.activities,
                    requestMessageId: id,
                  });
                  const record = makeRecord({
                    requiredModel: "gpt-5-codex",
                    inFlight: {
                      messageId: id,
                      replyTo: linkedHome,
                      sentAt: createdAt,
                      baselineTurnId,
                      suppressed: false,
                    },
                  });
                  assert.strictEqual(
                    assignedStartRefusal(record, full),
                    needsModel ? detail : null,
                  );
                  assert.include(detail, reason);
                  assert.strictEqual(thread.session?.lastError, detail);
                  // The agent takes the next message as usual.
                  yield* send(WORKER, "next");
                  yield* settle;
                  assert.deepStrictEqual(sentTo(fake, WORKER), ["text of next"]);
                }),
            });
          },
        );

  const MOVED = ProjectId.make("moved");
  /** The thread that a coordinator leaves behind here when its Project moves to another machine. */
  const oldCopy = (state: "fenced" | "archived" | "open") =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      yield* engine.dispatch({
        type: "project.create",
        commandId: commandId("project"),
        projectId: MOVED,
        title: "Moved",
        workspaceRoot: "/synthetic/moved",
        createdAt,
      });
      yield* createThread(linkedHome, undefined, MOVED);
      if (state === "fenced")
        yield* change(
          (sql) =>
            sql`INSERT INTO project_move_fences (project_id, move_id) VALUES (${MOVED}, 'm')`,
        );
      if (state === "archived")
        yield* change(
          (sql) => sql`UPDATE projection_threads SET archived_at = ${createdAt}
            WHERE thread_id = ${linkedHome}`,
        );
    });
  const linkedSend = `cp-remote-send:${WORKER}`;

  for (const [who, sender, prepare] of [
    ["its home", linkedHome, Effect.void],
    ["a coordinator that moved away", linkedHome, oldCopy("fenced")],
    ["a coordinator that moved away and is archived here", linkedHome, oldCopy("archived")],
    ["a coordinator that moved away and is open here", linkedHome, oldCopy("open")],
    ["a linked agent on this machine", OTHER, Effect.void],
    ["a linked agent on another machine", ThreadId.make("elsewhere"), Effect.void],
  ] as const)
    for (const [form, id] of [
      ["direct", `${linkedSend}:one`],
      ["peer", `${linkedSend}:peer:one`],
      ["first", `cp-agent-message:${sender}:one`],
      ["one-way", `${linkedSend}:peer:${agentPeerMessageId(WORKER, sender, "one")}`],
    ] as const)
      for (const needsModel of [false, true])
        for (const [cause, lose] of [
          ["a restart", handedOver(id)],
          ["an update to a later release", handedOver(id)],
          ["going back and forward again", olderRelease()],
        ] as const)
          it.live(
            `reports a ${form} message of ${who} once after ${cause}${needsModel ? ", with a required model" : ""}`,
            () => {
              let read: ShellRoute;
              const baselineTurnId = form === "first" ? null : "earlier-turn";
              const oneWay = form === "one-way";
              return killAndRestart({
                reactors: false,
                route: (route) => void (read = route),
                before: () =>
                  Effect.gen(function* () {
                    yield* prepare;
                    if (form !== "first") yield* ranBefore;
                    yield* send(WORKER, id, undefined, {
                      kind: "agent",
                      threadId: sender,
                      ...(needsModel ? { requiredModel: "gpt-5-codex" } : {}),
                    });
                    // The agent's latest message, as its home expects.
                    yield* change(
                      (sql) => sql`UPDATE projection_thread_messages
                        SET created_at = '2026-01-01T00:00:01.000Z' WHERE message_id = ${id}`,
                    );
                  }),
                whileDown:
                  cause === "an update to a later release"
                    ? lose.pipe(
                        // A later release brings tables that this one does not know.
                        Effect.andThen(change((sql) => sql`CREATE TABLE later (id TEXT)`)),
                      )
                    : lose,
                // Nothing is told again when the server starts once more.
                killedAgain: () => settle,
                after: (fake, second) =>
                  Effect.gen(function* () {
                    yield* settle;
                    assert.deepStrictEqual(
                      [sentTo(second, WORKER), sentTo(fake, WORKER), yield* waitingRows],
                      [[], [], []],
                    );
                    assert.deepStrictEqual((yield* outcome(WORKER)).failed, [id]);
                    // The home stops waiting in every case, or its queue would be stuck.
                    const thread = (yield* read(WORKER))!;
                    assert.deepInclude(judgeRequest({ baselineTurnId, thread, sentAgeMs: 0 }), {
                      kind: "done",
                      startFailure: true,
                    });
                    const { thread: full } = yield* read.detail(WORKER);
                    const detail = remoteStartFailureDetail({
                      activities: full.activities,
                      requestMessageId: id,
                    });
                    assert.isNotNull(detail);
                    const inFlight = {
                      messageId: id,
                      replyTo: sender,
                      sentAt: createdAt,
                      baselineTurnId,
                      suppressed: false,
                      ...(oneWay ? { noResult: true as const } : {}),
                    };
                    const record = makeRecord({ requiredModel: "gpt-5-codex", inFlight });
                    assert.strictEqual(
                      assignedStartRefusal(record, full),
                      needsModel && !oneWay ? detail : null,
                    );
                    // The home tells who is owed a result. Otherwise the sender hears it here,
                    // or this machine's coordinator if the sender cannot be reached.
                    const listener = !oneWay
                      ? null
                      : who === "a linked agent on this machine" || who.endsWith("open here")
                        ? sender
                        : COORDINATOR;
                    for (const threadId of new Set([sender, OTHER, COORDINATOR]))
                      assert.deepStrictEqual(
                        [threadId, yield* notices(threadId)],
                        [threadId, threadId === listener ? [id] : []],
                      );
                    assert.deepStrictEqual(toldAboutWorker(fake), []);
                    assert.deepStrictEqual(toldAboutWorker(second), []);
                  }),
              });
            },
          );

  for (const [name, id, source, before, status] of [
    [
      "a message that still waits",
      `cp-remote-send:${WORKER}:one`,
      linkedAsk,
      (id: string) => handedOver(id).pipe(Effect.andThen(send(WORKER, "later"))),
      "sent",
    ],
    [
      "a later turn",
      `cp-remote-send:${WORKER}:one`,
      linkedAsk,
      (id: string) =>
        handedOver(id).pipe(
          Effect.andThen(send(WORKER, "later")),
          Effect.andThen(began(WORKER, "later", "later-turn")),
          Effect.andThen(setSession(WORKER, "ready")),
        ),
      "ready",
    ],
    [
      "a turn that is continued",
      `cp-remote-send:${WORKER}:one`,
      linkedAsk,
      (id: string) =>
        setSession(WORKER, "running", "earlier-turn").pipe(
          Effect.andThen(canContinue(WORKER, "earlier-turn")),
          Effect.andThen(handedOver(id)),
        ),
      "continued",
    ],
    ["an agent of this machine", "cp-agent-message:first", ask, handedOver, "ready"],
  ] as const)
    it.live(`leaves the session to ${name} when it reports an earlier one`, () =>
      killAndRestart({
        reactors: false,
        before: () =>
          Effect.gen(function* () {
            yield* ranBefore;
            yield* send(WORKER, id, undefined, source);
            yield* before(id);
          }),
        after: (fake) =>
          Effect.gen(function* () {
            yield* settle;
            assert.deepStrictEqual((yield* outcome(WORKER)).failed, [id]);
            assert.deepStrictEqual(
              sentTo(fake, WORKER),
              status === "sent" ? ["text of later"] : status === "continued" ? [CONTINUE] : [],
            );
            const now = yield* session;
            assert.notStrictEqual(now?.status, "error");
            assert.isNull(now?.lastError);
            if (source === ask) assert.lengthOf(toldAboutWorker(fake), 1);
          }),
      }),
    );

  for (const step of ["hangs", "has answered"] as const)
    it.live(`tells a linked home that a message failed whose provider ${step}`, () => {
      const id = `cp-remote-send:${WORKER}:one`;
      return killAndRestart({
        hangAt: (at) => step === "hangs" && at === "send",
        before: (fake) =>
          Effect.gen(function* () {
            yield* send(WORKER, id, undefined, linkedAsk);
            yield* fake.reached("send", WORKER);
            if (step === "has answered") yield* settle;
          }),
        after: (fake) =>
          Effect.gen(function* () {
            yield* expectReported(fake, WORKER, id);
            const query = yield* ProjectionSnapshotQuery;
            const thread = Option.getOrThrow(yield* query.getThreadShellById(WORKER));
            assert.deepInclude(judgeRequest({ baselineTurnId: null, thread, sentAgeMs: 0 }), {
              kind: "done",
              startFailure: true,
            });
          }),
      });
    });

  for (const [name, source] of [
    ["the user", undefined],
    ["an agent of this machine", ask],
    ["the home", linkedAsk],
  ] as const)
    for (const [cause, lose] of [
      ["may have arrived", handedOver],
      [
        "was not sent",
        (id: string) =>
          change(
            (sql) => sql`UPDATE waiting_turn_starts SET accepted_at = ${createdAt}
              WHERE message_id = ${id}`,
          ),
      ],
    ] as const)
      for (const killed of [false, true])
        it.live(
          `tells a linked home that a message ${cause} when a later one of ${name} is held back${killed ? " and the server is killed in between" : ""}`,
          () => {
            const id = `cp-remote-send:${WORKER}:one`;
            const later = source === linkedAsk ? `cp-remote-send:${WORKER}:two` : "later";
            return killAndRestart({
              reactors: false,
              before: () =>
                Effect.gen(function* () {
                  yield* ranBefore;
                  yield* send(WORKER, id, undefined, linkedAsk);
                  yield* send(WORKER, later, undefined, source);
                  yield* lose(id);
                  yield* change(
                    (sql) => sql`UPDATE waiting_turn_starts SET accepted_at = ${createdAt}
                      WHERE message_id = ${later}`,
                  );
                  if (killed)
                    yield* change(
                      (sql) => sql`CREATE TRIGGER killed BEFORE INSERT ON orchestration_events
                        WHEN NEW.command_id GLOB 'cp-waiting-failed:*'
                          AND json_extract(NEW.payload_json, '$.activity.payload.requestId')
                            <> 'cp-remote-send:worker:one'
                        BEGIN SELECT RAISE(ABORT, 'killed'); END`,
                    );
                }),
              ...(killed
                ? {
                    killedAgain: () =>
                      Effect.gen(function* () {
                        assert.deepStrictEqual(yield* waitingRows, [later]);
                        yield* change((sql) => sql`DROP TRIGGER killed`);
                      }),
                  }
                : {}),
              after: (fake) =>
                Effect.gen(function* () {
                  yield* settle;
                  assert.deepStrictEqual(sentTo(fake, WORKER), []);
                  assert.deepStrictEqual((yield* outcome(WORKER)).failed, [id, later]);
                  const query = yield* ProjectionSnapshotQuery;
                  const thread = Option.getOrThrow(yield* query.getThreadShellById(WORKER));
                  assert.deepInclude(
                    judgeRequest({ baselineTurnId: "earlier-turn", thread, sentAgeMs: 0 }),
                    { kind: "done", startFailure: true },
                  );
                  // It says what became of the message that its home waits for.
                  if (source !== linkedAsk)
                    assert.include(
                      thread.session?.lastError,
                      cause === "may have arrived" ? HANDED_OVER : "It was not sent",
                    );
                  if (source === ask) assert.lengthOf(toldAboutWorker(fake), 1);
                }),
            });
          },
        );

  it.live("leaves the session alone when a message is held back long after a home was told", () => {
    const id = `cp-remote-send:${WORKER}:one`;
    return killAndRestart({
      reactors: false,
      before: () =>
        Effect.gen(function* () {
          yield* ranBefore;
          yield* send(WORKER, id, undefined, linkedAsk);
          yield* handedOver(id);
        }),
      killedAgain: () =>
        Effect.gen(function* () {
          yield* send(WORKER, "next");
          yield* began(WORKER, "next", "next-turn");
          yield* setSession(WORKER, "ready");
          yield* send(WORKER, "later");
          yield* change((sql) => sql`UPDATE waiting_turn_starts SET accepted_at = ${createdAt}`);
        }).pipe(Effect.orDie),
      after: () =>
        Effect.gen(function* () {
          yield* settle;
          assert.deepStrictEqual((yield* outcome(WORKER)).failed, [id, "later"]);
          assert.strictEqual((yield* session)?.status, "ready");
        }),
    });
  });

  it.live("reports a message of a linked home once when it is killed during the report", () => {
    const id = `cp-remote-send:${WORKER}:one`;
    return killAndRestart({
      reactors: false,
      before: () =>
        Effect.gen(function* () {
          yield* ranBefore;
          yield* send(WORKER, id, undefined, linkedAsk);
          yield* handedOver(id);
          yield* change(
            (sql) => sql`CREATE TRIGGER killed BEFORE INSERT ON orchestration_events
              WHEN NEW.command_id GLOB 'cp-waiting-failed:*'
              BEGIN SELECT RAISE(ABORT, 'killed'); END`,
          );
        }),
      killedAgain: () =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* waitingRows, [id]);
          yield* change((sql) => sql`DROP TRIGGER killed`);
        }),
      after: (fake) =>
        Effect.gen(function* () {
          yield* expectReported(fake, WORKER, id);
          assert.deepStrictEqual(yield* waitingRows, []);
          assert.include((yield* session)?.lastError, HANDED_OVER);
          const sql = yield* SqlClient.SqlClient;
          const set = yield* sql`SELECT 1 FROM orchestration_events
            WHERE command_id GLOB 'cp-waiting-session:*'`;
          assert.lengthOf(set, 1);
          // Its home tells the sender, so nobody here does as well.
          assert.deepStrictEqual(yield* notices(COORDINATOR), []);
        }),
    });
  });

  for (const session of ["ready", "stopped", "running"] as const)
    it.live(`runs a compaction that a linked home asked for (session ${session})`, () =>
      killAndRestart({
        reactors: false,
        before: () =>
          Effect.gen(function* () {
            yield* send(WORKER, "earlier");
            yield* began(WORKER, "earlier", "earlier-turn");
            if (session !== "running") yield* setSession(WORKER, session);
            yield* send(WORKER, `cp-remote-send:${WORKER}:one`, "/compact", linkedAsk);
          }),
        hangAfter: (step) => step === "compact",
        after: (fake) =>
          Effect.gen(function* () {
            const query = yield* ProjectionSnapshotQuery;
            const judged = query.getThreadShellById(WORKER).pipe(
              Effect.map(Option.getOrThrow),
              Effect.map((thread) =>
                judgeRequest({ baselineTurnId: "earlier-turn", thread, sentAgeMs: 60_000 }),
              ),
            );
            const first = yield* judged;
            yield* fake.reached("compact", WORKER);
            // Its home sees no failure, before and while it runs.
            assert.deepStrictEqual(
              [first, yield* judged],
              [{ kind: "waiting" }, { kind: "waiting" }],
            );
            yield* fake.release;
            yield* settle;
            assert.deepStrictEqual(fake.compacted, [WORKER]);
            assert.deepStrictEqual((yield* outcome(WORKER)).failed, []);
          }),
      }),
    );

  it.live("delivers a result whose manager was starting", () =>
    killAndRestart({
      hangAt: (step, threadId) => step === "start" && threadId === COORDINATOR,
      before: (fake) =>
        Effect.gen(function* () {
          yield* send(WORKER, "ask", undefined, ask);
          yield* fake.reached("send", WORKER);
          yield* (yield* ProviderCommandReactor).drain;
          yield* setSession(WORKER, "running", "asked");
          yield* setSession(WORKER, "ready");
          yield* fake.reached("start", COORDINATOR);
        }),
      after: (fake) =>
        Effect.gen(function* () {
          yield* settle;
          assert.lengthOf(sentTo(fake, COORDINATOR), 1);
          assert.deepStrictEqual(sentTo(fake, WORKER), []);
        }),
    }),
  );

  for (const accepted of [false, true])
    it.live(`never repeats a result its manager ${accepted ? "took" : "may have received"}`, () =>
      killAndRestart({
        hangAt: (step, threadId) => !accepted && step === "send" && threadId === COORDINATOR,
        before: (fake) =>
          Effect.gen(function* () {
            yield* send(WORKER, "ask", undefined, ask);
            yield* fake.reached("send", WORKER);
            yield* (yield* ProviderCommandReactor).drain;
            yield* setSession(WORKER, "running", "asked");
            yield* setSession(WORKER, "ready");
            yield* fake.reached("send", COORDINATOR);
            if (accepted) yield* settle;
          }),
        after: (fake) =>
          expectReported(fake, COORDINATOR, agentPushId(WORKER, MessageId.make("ask"))),
      }),
    );

  it.live("sends messages that waited behind each other in order", () =>
    killAndRestart({
      hangAt: (step) => step === "start",
      before: (fake) =>
        Effect.gen(function* () {
          yield* send(WORKER, "one");
          yield* fake.reached("start", WORKER);
          yield* send(WORKER, "two", undefined, ask);
          yield* send(WORKER, "three");
        }),
      after: (fake) =>
        Effect.gen(function* () {
          yield* settle;
          assert.deepStrictEqual(sentTo(fake, WORKER), [
            "text of one",
            "text of two",
            "text of three",
          ]);
          assert.deepStrictEqual((yield* outcome(WORKER)).failed, []);
          assert.deepStrictEqual(sentTo(fake, COORDINATOR), []);
        }),
    }),
  );

  it.live("sends a message that waited while a turn was running", () =>
    killAndRestart({
      reactors: false,
      before: () =>
        Effect.gen(function* () {
          yield* send(WORKER, "earlier");
          yield* began(WORKER, "earlier", "earlier-turn");
          yield* send(WORKER, "later");
        }),
      after: (fake) => expectSentOnce(fake, WORKER, "later"),
    }),
  );

  it.live("sends a message that waited for its session to be replaced", () => {
    let starts = 0;
    const replacing = Deferred.makeUnsafe<void>();
    return killAndRestart({
      hangAt: (step) => {
        if (step !== "start" || ++starts < 2) return false;
        Deferred.doneUnsafe(replacing, Effect.void);
        return true;
      },
      before: (fake) =>
        Effect.gen(function* () {
          yield* finishTurn(fake, WORKER, "earlier");
          const engine = yield* OrchestrationEngineService;
          yield* engine.dispatch({
            type: "thread.runtime-mode.set",
            commandId: commandId("mode"),
            threadId: WORKER,
            runtimeMode: "approval-required",
            createdAt,
          });
          yield* send(WORKER, "later", undefined, undefined, { runtimeMode: "approval-required" });
          yield* Deferred.await(replacing);
        }),
      after: (fake) => expectSentOnce(fake, WORKER, "later"),
    });
  });

  it.live("keeps the attachments of a message it sends", () => {
    const attachments: ReadonlyArray<ChatAttachment> = [
      { type: "image", id: "picture", name: "one.png", mimeType: "image/png", sizeBytes: 1 },
    ];
    return killAndRestart({
      reactors: false,
      before: () => send(WORKER, "user", undefined, undefined, { attachments }),
      after: () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const [message] = yield* sql<{ attachments: string }>`
            SELECT json_extract(attachments_json, '$[0].id') AS attachments
            FROM projection_thread_messages WHERE message_id = 'user'`;
          assert.strictEqual(message?.attachments, "picture");
        }),
    });
  });

  it.live("still sends each message once, in order, when the next server is killed too", () =>
    killAndRestart({
      reactors: false,
      before: () => send(WORKER, "one").pipe(Effect.andThen(send(WORKER, "two", undefined, ask))),
      hangAfter: (step) => step === "start",
      killedAgain: (fake) => fake.reached("start", WORKER),
      after: (fake) =>
        Effect.gen(function* () {
          yield* settle;
          assert.deepStrictEqual(sentTo(fake, WORKER), ["text of one", "text of two"]);
          assert.deepStrictEqual((yield* outcome(WORKER)).failed, []);
        }),
    }),
  );

  it.live("reports a message once when the next server is killed after the report", () =>
    killAndRestart({
      hangAt: (step) => step === "send",
      before: (fake) =>
        send(WORKER, peerId, undefined, peer).pipe(Effect.andThen(fake.reached("send", WORKER))),
      killedAgain: () => Effect.void,
      after: (fake) =>
        Effect.gen(function* () {
          yield* expectReported(fake, WORKER, peerId);
          assert.deepStrictEqual(yield* notices(OTHER), [peerId]);
        }),
    }),
  );

  const stopThread = (threadId: ThreadId) =>
    Effect.gen(function* () {
      yield* (yield* OrchestrationEngineService).dispatch({
        type: "thread.session.stop",
        commandId: commandId("stop"),
        threadId,
        createdAt,
      });
    });
  const stop = stopThread(WORKER);

  const stopByManager = Effect.gen(function* () {
    yield* (yield* OrchestrationEngineService).dispatch({
      type: "thread.session.stop",
      commandId: CommandId.make("mcp-agent-session-stop:worker:one"),
      threadId: WORKER,
      createdAt,
    });
  });

  it.live("shows each message that waited when the user stopped the agent", () =>
    killAndRestart({
      reactors: false,
      before: () =>
        send(WORKER, "one").pipe(Effect.andThen(send(WORKER, "two")), Effect.andThen(stop)),
      after: (fake) =>
        Effect.gen(function* () {
          yield* settle;
          assert.deepStrictEqual(sentTo(fake, WORKER), []);
          assert.deepStrictEqual((yield* outcome(WORKER)).failed, ["one", "two"]);
        }),
    }),
  );

  it.live("shows the user that a manager stopped the agent before their message", () =>
    killAndRestart({
      reactors: false,
      before: () => send(WORKER, "user").pipe(Effect.andThen(stopByManager)),
      after: (fake) => expectReported(fake, WORKER, "user"),
    }),
  );

  for (const [name, closed] of [
    ["archived", "archived_at"],
    ["settled", "settled_at"],
    ["deleted", "deleted_at"],
  ] as const)
    it.live(`tells the sender once that an agent was ${name} before its request`, () =>
      killAndRestart({
        reactors: false,
        before: () => send(WORKER, `cp-send:${WORKER}:ask`, undefined, ask),
        whileDown: change(
          (sql) =>
            sql`UPDATE projection_threads SET ${sql(closed)} = ${createdAt} WHERE thread_id = ${WORKER}`,
        ),
        after: (fake) =>
          Effect.gen(function* () {
            yield* settle;
            assert.deepStrictEqual(sentTo(fake, WORKER), []);
            assert.deepStrictEqual(yield* waitingRows, []);
            yield* expectSenderTold(fake, ask);
            if (name !== "archived") return;
            yield* change(
              (sql) =>
                sql`UPDATE projection_threads SET archived_at = NULL WHERE thread_id = ${WORKER}`,
            );
            yield* (yield* AgentCompletionReactor.AgentCompletionReactor).enqueueProject(PROJECT);
            yield* settle;
            yield* expectSenderTold(fake, ask);
          }),
      }),
    );

  it.live("shows the user that a manager stopped the agent while the server runs", () =>
    killAndRestart({
      hangAt: (step) => step === "start",
      before: (fake) =>
        Effect.gen(function* () {
          yield* send(WORKER, "user");
          yield* fake.reached("start", WORKER);
          yield* stopByManager;
          yield* expectReported(fake, WORKER, "user");
        }),
      after: () => Effect.void,
    }),
  );

  for (const again of [false, true])
    it.live(
      `continues the interrupted turn and reports a message that may have reached it${again ? " once, over two restarts" : ""}`,
      () => {
        let sends = 0;
        const steering = Deferred.makeUnsafe<void>();
        return killAndRestart({
          hangAt: (step) => {
            if (step !== "send" || ++sends < 2) return false;
            Deferred.doneUnsafe(steering, Effect.void);
            return true;
          },
          before: (fake) =>
            Effect.gen(function* () {
              yield* send(WORKER, "earlier", undefined, ask);
              yield* fake.reached("send", WORKER);
              yield* (yield* ProviderCommandReactor).drain;
              yield* began(WORKER, "earlier", "earlier-turn");
              yield* canContinue(WORKER, "earlier-turn");
              yield* send(WORKER, "steer");
              yield* Deferred.await(steering);
            }),
          ...(again ? { killedAgain: (fake: FakeProvider) => fake.reached("send", WORKER) } : {}),
          after: (fake) =>
            Effect.gen(function* () {
              if (!again) {
                yield* fake.reached("send", WORKER);
                yield* setSession(WORKER, "running", "resumed");
              }
              yield* settle;
              assert.deepStrictEqual(sentTo(fake, WORKER), again ? [] : [CONTINUE]);
              assert.deepStrictEqual((yield* outcome(WORKER)).failed, ["steer"]);
              if (!again) assert.deepStrictEqual(sentTo(fake, COORDINATOR), []);
            }),
        });
      },
    );

  it.live("reports what waited for a running turn that has an open question", () =>
    killAndRestart({
      reactors: false,
      before: () => steerARunningTurn.pipe(Effect.andThen(askTheUser)),
      after: (fake) =>
        Effect.gen(function* () {
          yield* settle;
          assert.deepStrictEqual(sentTo(fake, WORKER), []);
          assert.deepStrictEqual((yield* outcome(WORKER)).failed, ["steer", "second"]);
          // Nothing can take the answer any more, so the turn is over for whoever asked.
          assert.lengthOf(sentTo(fake, COORDINATOR), 1);
        }),
    }),
  );

  const askTheUser = Effect.gen(function* () {
    yield* (yield* OrchestrationEngineService).dispatch({
      type: "thread.activity.append",
      commandId: commandId("question"),
      threadId: WORKER,
      createdAt,
      activity: {
        id: EventId.make("question"),
        kind: "user-input.requested",
        tone: "info",
        summary: "User input requested",
        createdAt,
        turnId: TurnId.make("earlier-turn"),
        payload: { requestId: "question", questions: [] },
      },
    });
  });

  /** A user's message waits while a turn that was asked for by the coordinator runs. */
  const steerARunningTurn = Effect.gen(function* () {
    yield* send(WORKER, "earlier", undefined, ask);
    yield* began(WORKER, "earlier", "earlier-turn");
    yield* canContinue(WORKER, "earlier-turn");
    yield* send(WORKER, "steer");
    yield* send(WORKER, "second");
  });

  for (const [end, status] of [
    ["runs again", "running"],
    ["cannot be continued", "error"],
  ] as const)
    it.live(`sends what waited for a running turn once that turn ${end}`, () =>
      killAndRestart({
        reactors: false,
        before: () => steerARunningTurn,
        after: (fake) =>
          Effect.gen(function* () {
            yield* fake.reached("send", WORKER);
            // A provider can be ready before it takes the turn.
            if (status === "error") yield* setSession(WORKER, "ready");
            yield* settle;
            assert.deepStrictEqual(sentTo(fake, WORKER), [CONTINUE]);
            yield* setSession(WORKER, status, status === "running" ? "resumed" : null);
            yield* settle;
            assert.deepStrictEqual(sentTo(fake, WORKER), [
              CONTINUE,
              "text of steer",
              "text of second",
            ]);
            assert.deepStrictEqual((yield* outcome(WORKER)).failed, []);
            if (status === "running") assert.deepStrictEqual(sentTo(fake, COORDINATOR), []);
          }),
      }),
    );

  it.live("sends what waited for a turn when the server is killed while continuing it", () =>
    killAndRestart({
      reactors: false,
      before: () => steerARunningTurn,
      hangAfter: (step) => step === "send",
      killedAgain: (fake) => fake.reached("send", WORKER),
      after: (fake) =>
        Effect.gen(function* () {
          yield* settle;
          // The turn may be running at the provider, so it is not continued twice.
          assert.deepStrictEqual(sentTo(fake, WORKER), ["text of steer", "text of second"]);
          assert.deepStrictEqual((yield* outcome(WORKER)).failed, []);
        }),
    }),
  );

  describe("a continued turn that never starts", () => {
    const LIMIT = "10 minutes";
    const nextSession = (status: OrchestrationSessionStatus) =>
      Effect.gen(function* () {
        const events = yield* (yield* OrchestrationEngineService).subscribeDomainEvents;
        return events.pipe(
          Stream.filter(
            (event) =>
              event.type === "thread.session-set" &&
              event.payload.threadId === WORKER &&
              event.payload.session.status === status,
          ),
          Stream.runHead,
        );
      });

    for (const [name, hangs, status] of [
      ["the provider does not answer", true, null],
      ["the provider takes it and starts nothing", false, null],
      ["the provider only reports ready", false, "ready"],
    ] as const)
      it.effect(`is ended and lets the next message go when ${name}`, () => {
        let sends = 0;
        return killAndRestart({
          reactors: false,
          before: () => steerARunningTurn,
          hangAfter: (step, threadId) =>
            hangs && step === "send" && threadId === WORKER && ++sends === 1,
          after: (fake) =>
            Effect.gen(function* () {
              yield* fake.reached("send", WORKER);
              if (status) yield* setSession(WORKER, status);
              yield* settle;
              assert.deepStrictEqual(sentTo(fake, WORKER), [CONTINUE]);
              const ended = yield* nextSession("error");
              yield* TestClock.adjust(LIMIT);
              yield* ended;
              yield* settle;
              assert.deepStrictEqual(sentTo(fake, WORKER), [
                CONTINUE,
                "text of steer",
                "text of second",
              ]);
              assert.deepStrictEqual((yield* outcome(WORKER)).failed, []);
              assert.lengthOf(sentTo(fake, COORDINATOR), 1);
            }),
        });
      });

    const askThatCanContinue = Effect.gen(function* () {
      yield* send(WORKER, "earlier", undefined, ask);
      yield* began(WORKER, "earlier", "earlier-turn");
      yield* canContinue(WORKER, "earlier-turn");
    });
    const session = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql`SELECT status, active_turn_id AS turn, last_error AS error
        FROM projection_thread_sessions WHERE thread_id = ${WORKER}`;
    });

    // Some providers answer a send at once, others only when the turn ends.
    for (const [name, open] of [
      ["at once", false],
      ["when the turn ends", true],
    ] as const)
      it.effect(`is left alone once it runs when the provider answers ${name}`, () =>
        killAndRestart({
          reactors: false,
          before: () => askThatCanContinue,
          hangAfter: (step, threadId) => open && step === "send" && threadId === WORKER,
          after: (fake) =>
            Effect.gen(function* () {
              yield* fake.reached("send", WORKER);
              yield* setSession(WORKER, "running", "resumed");
              yield* TestClock.adjust(LIMIT);
              yield* settle;
              assert.deepStrictEqual(fake.interrupted, []);
              assert.deepStrictEqual(yield* session, [
                { status: "running", turn: "resumed", error: null },
              ]);
              assert.deepStrictEqual(sentTo(fake, COORDINATOR), []);
              yield* setSession(WORKER, "ready");
              yield* settle;
              assert.lengthOf(sentTo(fake, COORDINATOR), 1);
            }),
        }),
      );

    it.effect("is left alone when the user rewinds it after it finished", () =>
      killAndRestart({
        reactors: false,
        before: () => askThatCanContinue,
        after: (fake) =>
          Effect.gen(function* () {
            yield* fake.reached("send", WORKER);
            yield* setSession(WORKER, "running", "resumed");
            yield* setSession(WORKER, "ready");
            yield* (yield* OrchestrationEngineService).dispatch({
              type: "thread.revert.complete",
              commandId: commandId("rewind"),
              threadId: WORKER,
              turnCount: 0,
              createdAt,
            });
            yield* settle;
            yield* TestClock.adjust(LIMIT);
            yield* settle;
            assert.deepStrictEqual(yield* session, [{ status: "ready", turn: null, error: null }]);
          }),
      }),
    );

    /**
     * What each adapter reports for a turn, and whether its send stays open until
     * the turn ends. The adapters' own tests cover that they report it.
     */
    for (const [driver, open, reportsState] of [
      ["codex", false, false],
      ["claudeAgent", false, false],
      ["opencode", false, false],
      ["muse", false, true],
      ["cursor", true, false],
      ["grok", true, false],
      ["antigravity", true, false],
    ] as const)
      it.effect(`lets a long turn of ${driver} finish`, () =>
        killAndRestart({
          reactors: false,
          before: () => askThatCanContinue,
          hangAfter: (step, threadId) => open && step === "send" && threadId === WORKER,
          after: (fake) =>
            Effect.gen(function* () {
              const ingestion = yield* ProviderRuntimeIngestionService;
              yield* ingestion.start();
              const report = (event: Pick<ProviderRuntimeEvent, "type" | "payload">) =>
                fake.emit({
                  eventId: EventId.make(commandId("event")),
                  provider: ProviderDriverKind.make(driver),
                  threadId: WORKER,
                  createdAt,
                  turnId: TurnId.make("resumed"),
                  ...event,
                } as ProviderRuntimeEvent);
              yield* fake.reached("send", WORKER);
              const runs = yield* nextSession("running");
              if (reportsState)
                yield* report({ type: "session.state.changed", payload: { state: "running" } });
              yield* report({ type: "turn.started", payload: {} });
              yield* runs;
              yield* ingestion.drain;
              for (let hour = 0; hour < 3; hour++) yield* TestClock.adjust("1 hour");
              yield* settle;
              assert.deepStrictEqual(yield* session, [
                { status: "running", turn: "resumed", error: null },
              ]);
              assert.deepStrictEqual(sentTo(fake, COORDINATOR), []);

              const ready = yield* nextSession("ready");
              yield* report({ type: "turn.completed", payload: { state: "completed" } });
              yield* fake.release;
              yield* ready;
              yield* ingestion.drain;
              yield* settle;
              yield* TestClock.adjust(LIMIT);
              yield* settle;
              assert.deepStrictEqual(yield* session, [
                { status: "ready", turn: null, error: null },
              ]);
              assert.lengthOf(sentTo(fake, COORDINATOR), 1);
              assert.deepStrictEqual(
                { interrupted: fake.interrupted, stopped: fake.stopped },
                { interrupted: [], stopped: [] },
              );
            }).pipe(
              Effect.provide(
                ProviderRuntimeIngestionLive.pipe(
                  Layer.provide(ThreadPlanProgress.layer),
                  Layer.provide(
                    Layer.mock(CheckpointStore.CheckpointStore)({
                      isGitRepository: () => Effect.succeed(false),
                    }),
                  ),
                ),
              ),
            ),
        }),
      );

    const activity = (kind: string, turnId: string | null, payload = {}) =>
      Effect.gen(function* () {
        const id = commandId("activity");
        yield* (yield* OrchestrationEngineService).dispatch({
          type: "thread.activity.append",
          commandId: id,
          threadId: WORKER,
          activity: {
            id: EventId.make(id),
            turnId: turnId === null ? null : TurnId.make(turnId),
            createdAt,
            tone: "info",
            kind,
            summary: kind,
            payload,
          },
          createdAt,
        });
      });

    for (const [name, sign] of [
      [
        "an open approval",
        activity("approval.requested", null, { requestId: "one", requestKind: "command" }),
      ],
      ["an open question", activity("user-input.requested", null, { requestId: "one" })],
      ["a tool step", activity("tool.completed", "resumed")],
    ] as const)
      it.effect(`is left alone with ${name} and no recorded turn`, () =>
        killAndRestart({
          reactors: false,
          before: () => askThatCanContinue,
          hangAfter: (step, threadId) => step === "send" && threadId === WORKER,
          after: (fake) =>
            Effect.gen(function* () {
              yield* fake.reached("send", WORKER);
              yield* sign;
              yield* TestClock.adjust("1 hour");
              yield* settle;
              assert.deepStrictEqual(yield* session, [
                { status: "starting", turn: null, error: null },
              ]);
              assert.deepStrictEqual(
                { interrupted: fake.interrupted, stopped: fake.stopped },
                { interrupted: [], stopped: [] },
              );
            }),
        }),
      );

    const rewind = Effect.gen(function* () {
      yield* (yield* OrchestrationEngineService).dispatch({
        type: "thread.revert.complete",
        commandId: commandId("rewind"),
        threadId: WORKER,
        turnCount: 0,
        createdAt,
      });
    });
    const settleThread = Effect.gen(function* () {
      yield* (yield* OrchestrationEngineService).dispatch({
        type: "thread.settle",
        commandId: commandId("settle"),
        threadId: WORKER,
      });
    });

    for (const [name, act] of [
      ["a rewind", rewind],
      ["a Stop", stop],
      ["settling", settleThread],
    ] as const)
      // A thread that is starting cannot be settled.
      for (const finished of act === settleThread ? [true] : [true, false])
        it.effect(
          `adds no error after ${name} ${finished ? "once it finished" : "before it"}`,
          () =>
            killAndRestart({
              reactors: false,
              before: () => askThatCanContinue,
              hangAfter: (step, threadId) => !finished && step === "send" && threadId === WORKER,
              after: (fake) =>
                Effect.gen(function* () {
                  yield* fake.reached("send", WORKER);
                  if (finished) {
                    yield* setSession(WORKER, "running", "resumed");
                    yield* setSession(WORKER, "ready");
                    yield* settle;
                  }
                  yield* act;
                  yield* settle;
                  const before = yield* session;
                  const stopped = [...fake.stopped];
                  yield* TestClock.adjust("1 hour");
                  yield* settle;
                  assert.deepStrictEqual(yield* session, before);
                  assert.strictEqual(before[0]?.error, null);
                  assert.deepStrictEqual(fake.stopped, stopped);
                }),
            }),
        );

    it.effect("does not send what a rewind took out of the chat", () =>
      killAndRestart({
        reactors: false,
        before: () => steerARunningTurn,
        after: (fake) =>
          Effect.gen(function* () {
            yield* fake.reached("send", WORKER);
            yield* rewind;
            yield* settle;
            assert.deepStrictEqual((yield* outcome(WORKER)).bubbles, []);
            assert.deepStrictEqual(yield* waitingRows, []);
            assert.deepStrictEqual(sentTo(fake, WORKER), [CONTINUE]);
          }),
      }),
    );

    it.effect("gives a session with another permission mode its own time", () => {
      let sends = 0;
      return killAndRestart({
        reactors: false,
        before: () => steerARunningTurn,
        hangAfter: (step, threadId) => step === "send" && threadId === WORKER && ++sends === 1,
        after: (fake) =>
          Effect.gen(function* () {
            yield* fake.reached("send", WORKER);
            yield* TestClock.adjust("9 minutes");
            yield* (yield* OrchestrationEngineService).dispatch({
              type: "thread.runtime-mode.set",
              commandId: commandId("mode"),
              threadId: WORKER,
              runtimeMode: "approval-required",
              createdAt,
            });
            yield* settle;
            yield* TestClock.adjust("9 minutes");
            yield* settle;
            assert.strictEqual((yield* session)[0]?.error, null);
            const ended = yield* nextSession("error");
            yield* TestClock.adjust("2 minutes");
            yield* ended;
            yield* settle;
            assert.deepStrictEqual(sentTo(fake, WORKER), [
              CONTINUE,
              "text of steer",
              "text of second",
            ]);
          }),
      });
    });

    it.effect("shows the older messages of the user when a newer one hangs and is stopped", () =>
      killAndRestart({
        reactors: false,
        before: () => steerARunningTurn,
        hangAfter: (step, threadId) => step === "send" && threadId === WORKER,
        after: (fake) =>
          Effect.gen(function* () {
            yield* fake.reached("send", WORKER);
            yield* send(WORKER, "newer");
            yield* settle;
            yield* TestClock.adjust(LIMIT);
            yield* stop;
            yield* settle;
            const { failed } = yield* outcome(WORKER);
            assert.includeMembers(failed, ["steer", "second"]);
            assert.lengthOf(new Set(failed), failed.length);
            assert.deepStrictEqual(sentTo(fake, WORKER), [CONTINUE, "text of newer"]);
          }),
      }),
    );

    it.effect("does not take a newer message of the user with it", () => {
      let sends = 0;
      return killAndRestart({
        reactors: false,
        before: () => steerARunningTurn,
        hangAfter: (step, threadId) => step === "send" && threadId === WORKER && ++sends === 1,
        after: (fake) =>
          Effect.gen(function* () {
            yield* fake.reached("send", WORKER);
            yield* send(WORKER, "newer");
            yield* settle;
            yield* TestClock.adjust(LIMIT);
            yield* setSession(WORKER, "running", "newer-turn");
            yield* settle;
            assert.deepStrictEqual(sentTo(fake, WORKER), [CONTINUE, "text of newer"]);
            // The older ones were overtaken, which the user is told.
            assert.deepStrictEqual((yield* outcome(WORKER)).failed, ["steer", "second"]);
            assert.strictEqual(
              yield* change(
                (sql) => sql`SELECT 1 FROM projection_thread_sessions
                  WHERE thread_id = ${WORKER} AND status = 'error'`,
              ).pipe(Effect.map((rows) => (rows as ReadonlyArray<unknown>).length)),
              0,
            );
          }),
      });
    });
  });

  it.live("does not send into a continued turn after the user stopped it", () =>
    killAndRestart({
      reactors: false,
      before: () => steerARunningTurn,
      after: (fake) =>
        Effect.gen(function* () {
          yield* fake.reached("send", WORKER);
          yield* stop;
          yield* settle;
          assert.deepStrictEqual(sentTo(fake, WORKER), [CONTINUE]);
          assert.deepStrictEqual(yield* waitingRows, []);
          assert.deepStrictEqual((yield* outcome(WORKER)).failed, ["steer", "second"]);
        }),
    }),
  );

  it.live("forgets a message once its turn or its receipt is recorded", () =>
    killAndRestart({
      before: (fake) =>
        Effect.gen(function* () {
          yield* send(WORKER, "ask", undefined, ask);
          yield* fake.reached("send", WORKER);
          yield* settle;
          assert.deepStrictEqual(yield* waitingRows, ["ask"]);
          // The fake provider names a turn after the number of sends, so each of
          // the next two joins the turn that is running.
          yield* setSession(WORKER, "running", "turn-worker-1");
          assert.deepStrictEqual(yield* waitingRows, []);
          yield* send(WORKER, peerId, undefined, peer);
          yield* settle;
          yield* setSession(WORKER, "running", "turn-worker-2");
          const events = yield* (yield* OrchestrationEngineService).subscribeDomainEvents;
          yield* send(WORKER, "steer");
          yield* events.pipe(
            Stream.filter(
              (event) =>
                event.type === "thread.activity-appended" &&
                event.payload.activity.kind === "provider.user-steer.accepted",
            ),
            Stream.runHead,
          );
          assert.deepStrictEqual(yield* waitingRows, []);
          assert.lengthOf(sentTo(fake, WORKER), 3);
        }),
      after: () => Effect.void,
    }),
  );

  it.live("sends a message that was accepted before one requested again after a compaction", () =>
    killAndRestart({
      reactors: false,
      before: () =>
        Effect.gen(function* () {
          yield* send(WORKER, "first");
          yield* send(WORKER, "second");
          yield* send(WORKER, "first");
          yield* began(WORKER, "first", "first-turn");
          yield* setSession(WORKER, "ready");
        }),
      after: (fake) => expectSentOnce(fake, WORKER, "second"),
    }),
  );

  it.live("leaves a message it sends where it is in the conversation", () => {
    const id = `${NUDGE_MESSAGE_PREFIX}one`;
    const stored = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ events: number }>`
        SELECT created_at, updated_at, source_json, (
          SELECT COUNT(*) FROM orchestration_events WHERE event_type = 'thread.message-sent'
        ) AS events FROM projection_thread_messages WHERE message_id = ${id}`;
    });
    let before: unknown;
    return killAndRestart({
      reactors: false,
      before: () =>
        Effect.gen(function* () {
          const source = { kind: "agent" as const, hidden: true as const };
          yield* (yield* OrchestrationEngineService).dispatch({
            type: "thread.message.user.append",
            commandId: CommandId.make(id),
            threadId: WORKER,
            message: {
              messageId: MessageId.make(id),
              text: `text of ${id}`,
              attachments: [],
              source,
            },
            createdAt,
          });
          yield* send(WORKER, id, undefined, source);
          before = yield* stored;
        }),
      after: (fake) =>
        Effect.gen(function* () {
          yield* expectSentOnce(fake, WORKER, id);
          assert.deepStrictEqual(yield* stored, before);
        }),
    });
  });

  it.live("sends only what came after a Stop", () =>
    killAndRestart({
      reactors: false,
      before: () =>
        send(WORKER, "user").pipe(Effect.andThen(stop), Effect.andThen(send(WORKER, "next"))),
      after: (fake) =>
        settle.pipe(
          Effect.andThen(
            Effect.sync(() => assert.deepStrictEqual(sentTo(fake, WORKER), ["text of next"])),
          ),
        ),
    }),
  );

  /** What must hold an agent's message back, although it was never sent. */
  const holds: ReadonlyArray<{
    readonly name: string;
    readonly whileDown: Effect.Effect<unknown, SqlError, SqlClient.SqlClient>;
  }> = [
    {
      name: "the agent waits for an approval",
      whileDown: change(
        (sql) =>
          sql`UPDATE projection_threads SET pending_approval_count = 1 WHERE thread_id = ${WORKER}`,
      ),
    },
    {
      name: "the agent was settled",
      whileDown: change(
        (sql) =>
          sql`UPDATE projection_threads SET settled_at = ${createdAt} WHERE thread_id = ${WORKER}`,
      ),
    },
    {
      name: "the agent was archived",
      whileDown: change(
        (sql) =>
          sql`UPDATE projection_threads SET archived_at = ${createdAt} WHERE thread_id = ${WORKER}`,
      ),
    },
    {
      name: "it was tried too often",
      whileDown: change((sql) => sql`UPDATE waiting_turn_starts SET attempts = 3`),
    },
    {
      name: "it waited for days",
      whileDown: change((sql) => sql`UPDATE waiting_turn_starts SET accepted_at = ${createdAt}`),
    },
  ];
  it.live("shows the user that their message waited for days", () =>
    killAndRestart({
      reactors: false,
      before: () => send(WORKER, "user"),
      whileDown: change((sql) => sql`UPDATE waiting_turn_starts SET accepted_at = ${createdAt}`),
      after: (fake) => expectReported(fake, WORKER, "user"),
    }),
  );

  for (const { name, whileDown } of holds)
    it.live(`reports a peer message to its sender when ${name}`, () =>
      killAndRestart({
        reactors: false,
        before: () => send(WORKER, peerId, undefined, peer),
        whileDown,
        after: (fake) =>
          Effect.gen(function* () {
            yield* expectReported(fake, WORKER, peerId);
            assert.deepStrictEqual(yield* notices(OTHER), [peerId]);
          }),
      }),
    );

  it.live("reports an agent's message that was stopped", () =>
    killAndRestart({
      reactors: false,
      before: () => send(WORKER, peerId, undefined, peer).pipe(Effect.andThen(stop)),
      after: (fake) =>
        Effect.gen(function* () {
          yield* expectReported(fake, WORKER, peerId);
          assert.deepStrictEqual(yield* notices(OTHER), [peerId]);
        }),
    }),
  );

  // Sent at once, or queued while the agent was busy. Only the second has an id of its own kind.
  for (const [form, prefix] of [
    ["direct", "mcp-agent-message:"],
    ["queued", "cp-send:reportee:"],
  ] as const) {
    const reportee = ThreadId.make("reportee");
    const id = `${prefix}ask`;
    const fromManager = { kind: "agent" as const, threadId: OTHER, replyTo: OTHER };

    it.live(`reports a ${form} instruction from a manager that is gone`, () =>
      killAndRestart({
        reactors: false,
        before: () =>
          createThread(reportee, OTHER).pipe(
            Effect.andThen(send(reportee, id, undefined, fromManager)),
          ),
        whileDown: change(
          (sql) =>
            sql`UPDATE projection_threads SET archived_at = ${createdAt} WHERE thread_id = ${OTHER}`,
        ),
        after: (fake) => expectReported(fake, reportee, id),
      }),
    );
  }

  describe("a request from a manager on another machine", () => {
    const REMOTE = ThreadId.make("remote-manager");
    const reportee = ThreadId.make("reportee");
    const source = {
      kind: "agent" as const,
      threadId: REMOTE,
      threadTitle: "Placed manager",
      replyTo: REMOTE,
    };
    const manager = makeRecord({
      threadId: REMOTE,
      homeProjectId: PROJECT,
      creatorThreadId: COORDINATOR,
      manager: true,
    });
    const before = (id: string) => () =>
      Effect.gen(function* () {
        // The engine takes both from the other machine only, so they are written here.
        yield* createThread(reportee, COORDINATOR);
        yield* send(reportee, id, undefined, { ...source, ...ask });
        yield* change(
          (sql) => sql`UPDATE projection_thread_messages SET source_json = ${JSON.stringify(source)}
            WHERE message_id = ${id}`,
        );
        yield* change(
          (sql) => sql`UPDATE orchestration_events
            SET payload_json = json_set(payload_json, '$.createdByThreadId', ${REMOTE})
            WHERE stream_id = ${reportee} AND event_type = 'thread.created'`,
        );
      });

    for (const [form, id] of [
      ["direct", "agent-message:reportee:one"],
      ["queued", "cp-send:reportee:one"],
      ["first", "cp-agent-message:remote-manager:one"],
    ] as const) {
      it.live(`sends a ${form} one while the manager is there`, () =>
        killAndRestart({
          reactors: false,
          before: before(id),
          remoteAgents: [manager],
          after: (fake) => expectSentOnce(fake, reportee, id),
        }),
      );

      for (const [state, remoteAgents] of [
        ["ended", [{ ...manager, state: "settled" as const }]],
        ["is being stopped", [{ ...manager, stoppingAt: createdAt }]],
        ["is not known any more", []],
      ] as const)
        it.live(`reports a ${form} one when the manager ${state}`, () =>
          killAndRestart({
            reactors: false,
            before: before(id),
            remoteAgents,
            after: (fake) => expectReported(fake, reportee, id),
          }),
        );

      for (const [name, closed] of [
        ["archived", "archived_at"],
        ["deleted", "deleted_at"],
      ] as const)
        for (const reachable of [true, false])
          it.live(
            `tells ${reachable ? "the manager" : "the coordinator when the manager is gone"} once about a ${form} one to an agent that was ${name}`,
            () =>
              killAndRestart({
                reactors: false,
                before: before(id),
                remoteAgents: reachable ? [manager] : [],
                whileDown: change(
                  (sql) =>
                    sql`UPDATE projection_threads SET ${sql(closed)} = ${createdAt}
                      WHERE thread_id = ${reportee}`,
                ),
                after: (fake) =>
                  Effect.gen(function* () {
                    const store = yield* RemoteAgentStore;
                    const queued = store.get(REMOTE).pipe(
                      Effect.map((record) =>
                        Option.match(record, {
                          onNone: () => [],
                          onSome: ({ queuedSends }) => queuedSends.map((queue) => queue.text),
                        }),
                      ),
                    );
                    const check = Effect.gen(function* () {
                      yield* settle;
                      assert.deepStrictEqual(sentTo(fake, reportee), []);
                      assert.deepStrictEqual(yield* notices(COORDINATOR), reachable ? [] : [id]);
                      assert.deepStrictEqual(sentTo(fake, COORDINATOR), []);
                      const texts = yield* queued;
                      assert.lengthOf(texts, reachable ? 1 : 0);
                      if (reachable) assert.include(texts[0], `text of ${id}`);
                    });
                    yield* check;
                    if (name !== "archived") return;
                    // Nothing is told again once the agent is back.
                    yield* change(
                      (sql) => sql`UPDATE projection_threads SET archived_at = NULL
                        WHERE thread_id = ${reportee}`,
                    );
                    const completion = yield* AgentCompletionReactor.AgentCompletionReactor;
                    yield* completion.enqueueProject(PROJECT);
                    yield* check;
                  }),
              }),
          );
    }
  });

  // Neither owes the manager a result, so nothing else would tell it.
  for (const to of [COORDINATOR, WORKER])
    for (const known of [true, false])
      it.live(
        `tells ${known ? "a manager on another machine" : "only this machine when the manager is gone"} once that its message to the ${to} may have arrived`,
        () => {
          const manager = makeRecord({
            threadId: ThreadId.make("remote-manager"),
            homeProjectId: PROJECT,
            creatorThreadId: COORDINATOR,
            manager: true,
          });
          const from = ThreadId.make(manager.threadId);
          const id = agentPeerMessageId(to, from, "one");
          return killAndRestart({
            hangAt: (step) => step === "send",
            before: (fake) =>
              send(to, id, undefined, {
                kind: "agent",
                threadId: from,
                threadTitle: "Placed manager",
              }).pipe(Effect.andThen(fake.reached("send", to))),
            remoteAgents: known ? [manager] : [],
            after: (fake) =>
              Effect.gen(function* () {
                yield* expectReported(fake, to, id);
                assert.deepStrictEqual(
                  yield* notices(COORDINATOR),
                  known || to === COORDINATOR ? [] : [id],
                );
                const record = Option.getOrUndefined(yield* (yield* RemoteAgentStore).get(from));
                const told = record?.queuedSends.map(({ text }) => text) ?? [];
                assert.lengthOf(told, known ? 1 : 0);
                if (!known) return;
                assert.include(told[0], "it may have arrived");
                assert.include(told[0], `text of ${id}`);
              }),
          });
        },
      );

  it.live("sends the first message of an agent that another machine started here", () => {
    const placed = ThreadId.make("placed");
    const id = "cp-agent-message:their-coordinator:one";
    const source = { kind: "agent", threadId: "their-coordinator", replyTo: "their-coordinator" };
    return killAndRestart({
      reactors: false,
      before: () =>
        Effect.gen(function* () {
          // Its creator is known on the other machine only, so none is recorded here.
          yield* createThread(placed);
          yield* send(placed, id, undefined, ask);
          yield* change(
            (sql) =>
              sql`UPDATE projection_thread_messages SET source_json = ${JSON.stringify(source)}
                WHERE message_id = ${id}`,
          );
        }),
      after: (fake) => expectSentOnce(fake, placed, id),
    });
  });

  it.live("sends a direct instruction from an agent to the agent it created", () => {
    const reportee = ThreadId.make("reportee");
    return killAndRestart({
      reactors: false,
      before: () =>
        createThread(reportee, OTHER).pipe(
          Effect.andThen(
            send(reportee, "direct", undefined, {
              kind: "agent",
              threadId: OTHER,
              replyTo: OTHER,
            }),
          ),
        ),
      after: (fake) => expectSentOnce(fake, reportee, "direct"),
    });
  });

  type Form = "direct" | "queued";
  const INSTRUCTION = "cp-managed-send:instruction-claim";
  const instructionId = (form: Form) =>
    form === "direct" ? "mcp-agent-message:ask" : `cp-send:${WORKER}:managed-v2:${INSTRUCTION}`;

  /** The coordinator's running turn has sent this, and nothing has picked it up. */
  const instruct = (form: Form, running?: FakeProvider) =>
    Effect.gen(function* () {
      const id = instructionId(form);
      yield* send(COORDINATOR, "work");
      if (running) {
        yield* running.reached("send", COORDINATOR);
        yield* (yield* ProviderCommandReactor).drain;
      }
      yield* began(COORDINATOR, "work", "sending");
      yield* (yield* OrchestrationEngineService).dispatch({
        type: "thread.activity.append",
        commandId: commandId("claim"),
        threadId: COORDINATOR,
        activity: {
          id: EventId.make("claim"),
          kind: "agent-instruction.claim",
          tone: "info",
          summary: "Reserved a coordinator instruction",
          payload: { target: WORKER },
          turnId: TurnId.make("sending"),
          createdAt,
        },
        createdAt,
      });
      if (form === "queued") {
        yield* (yield* OrchestrationEngineService).dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make(INSTRUCTION),
          threadId: WORKER,
          message: {
            messageId: MessageId.make(id),
            text: `text of ${id}`,
            attachments: [],
            source: ask,
          },
          createdAt,
        });
      }
      yield* send(WORKER, id, undefined, ask, {
        commandId: form === "queued" ? `cp-start:${id}` : INSTRUCTION,
      });
    });

  const toldAboutWorker = (fake: FakeProvider) =>
    sentTo(fake, COORDINATOR).filter((text) => text.includes(`threadId ${WORKER}`));

  for (const form of ["direct", "queued"] as const)
    for (const turn of ["cut off by the crash", "finished before it"] as const)
      it.live(`handles a ${form} instruction whose sending turn was ${turn}`, () => {
        const id = instructionId(form);
        return killAndRestart({
          reactors: false,
          before: () =>
            Effect.gen(function* () {
              yield* instruct(form);
              if (turn === "finished before it") yield* setSession(COORDINATOR, "ready");
            }),
          after: (fake) =>
            Effect.gen(function* () {
              if (turn === "finished before it") return yield* expectSentOnce(fake, WORKER, id);
              yield* expectReported(fake, WORKER, id);
              assert.lengthOf(toldAboutWorker(fake), 1);
            }),
        });
      });

  /** The provider reports ready before it runs the continued turn. */
  const readyToContinue = (fake: FakeProvider, threadId: ThreadId) =>
    fake.reached("send", threadId).pipe(Effect.andThen(setSession(threadId, "ready")));

  const say = (threadId: ThreadId, turnId: string, text: string) =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const reply = {
        threadId,
        messageId: MessageId.make(`said-${turnId}`),
        turnId: TurnId.make(turnId),
        createdAt,
      };
      yield* engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: commandId("delta"),
        ...reply,
        delta: text,
      });
      yield* engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: commandId("complete"),
        ...reply,
      });
    });

  const putAway = (threadId: ThreadId, how: "settle" | "archive") =>
    Effect.gen(function* () {
      yield* (yield* OrchestrationEngineService).dispatch({
        type: `thread.${how}`,
        commandId: commandId(how),
        threadId,
      });
    });

  for (const asker of ["its coordinator", "another server"] as const)
    for (const wrote of [true, false])
      for (const end of [
        "runs",
        "fails",
        "fails after it was ready",
        "is stopped",
        "is settled",
        "never starts",
        "is cut off again",
        "is cut off again once ready",
      ] as const) {
        // A coordinator does not settle.
        if (asker === "another server" && end === "is settled") continue;
        it.effect(
          `gives ${asker} one result of a turn cut off ${wrote ? "after" : "before"} it wrote something, when its continuation ${end}`,
          () => {
            const local = asker === "its coordinator";
            const agent = local ? WORKER : COORDINATOR;
            const id = local ? "mcp-agent-message:ask" : `cp-send:${COORDINATOR}:reach:one`;
            const results = (fake: FakeProvider) =>
              Effect.gen(function* () {
                if (local) return toldAboutWorker(fake);
                const sql = yield* SqlClient.SqlClient;
                const rows = yield* sql<{ text: string }>`
                  SELECT payload_json AS text FROM projection_thread_activities
                  WHERE thread_id = ${COORDINATOR} AND kind = ${REACH_RESULT_ACTIVITY_KIND}`;
                return rows.map((row) => row.text);
              });
            return killAndRestart({
              reactors: false,
              before: () =>
                Effect.gen(function* () {
                  yield* send(
                    agent,
                    id,
                    undefined,
                    local ? ask : { kind: "agent", threadId: linkedHome, replyTo: linkedHome },
                  );
                  yield* began(agent, id, "cut-off");
                  if (wrote) yield* say(agent, "cut-off", "Let me look.");
                  yield* canContinue(agent, "cut-off");
                }),
              ...(end.startsWith("is cut off again")
                ? {
                    killedAgain: (fake: FakeProvider) =>
                      end === "is cut off again"
                        ? fake.reached("send", agent)
                        : readyToContinue(fake, agent).pipe(Effect.orDie),
                  }
                : {}),
              after: (fake) =>
                Effect.gen(function* () {
                  if (!end.startsWith("is cut off again")) {
                    yield* end === "fails"
                      ? fake.reached("send", agent)
                      : readyToContinue(fake, agent);
                    yield* settle;
                    // The continued turn still answers.
                    assert.deepStrictEqual(yield* results(fake), []);
                  }
                  if (end.startsWith("fails")) yield* setSession(agent, "error");
                  if (end === "is stopped") yield* stopThread(agent);
                  if (end === "is settled") yield* putAway(agent, "settle");
                  if (end === "never starts") yield* TestClock.adjust("11 minutes");
                  if (end === "runs") {
                    yield* setSession(agent, "running", "resumed");
                    yield* say(agent, "resumed", "The whole answer.");
                    yield* setSession(agent, "ready");
                  }
                  yield* settle;
                  const told = yield* results(fake);
                  assert.lengthOf(told, 1);
                  if (end === "runs") assert.include(told[0], "The whole answer.");
                  // Half an answer never passes for a finished one.
                  assert.strictEqual(told[0]!.includes("): finished"), end === "runs");
                  if (wrote && end !== "runs") assert.include(told[0], "Let me look.");
                  // Nothing follows later either.
                  yield* TestClock.adjust("11 minutes");
                  yield* settle;
                  assert.lengthOf(yield* results(fake), 1);
                }),
            });
          },
        );
      }

  it.effect("does not call a turn finished that went on and was then cut off as well", () =>
    killAndRestart({
      reactors: false,
      before: () =>
        Effect.gen(function* () {
          yield* send(WORKER, "mcp-agent-message:ask", undefined, ask);
          yield* began(WORKER, "mcp-agent-message:ask", "cut-off");
          yield* say(WORKER, "cut-off", "Let me look.");
          yield* canContinue(WORKER, "cut-off");
        }),
      killedAgain: (fake: FakeProvider) =>
        Effect.gen(function* () {
          yield* readyToContinue(fake, WORKER);
          yield* setSession(WORKER, "running", "resumed");
          yield* say(WORKER, "resumed", "And then this.");
          yield* canContinue(WORKER, "resumed");
        }).pipe(Effect.orDie),
      after: (fake) =>
        Effect.gen(function* () {
          yield* readyToContinue(fake, WORKER);
          yield* TestClock.adjust("11 minutes");
          yield* settle;
          const told = toldAboutWorker(fake);
          assert.lengthOf(told, 1);
          assert.include(told[0], "And then this.");
          assert.include(told[0], CUT_OFF_BY_RESTART);
          assert.notInclude(told[0], "): finished");
        }),
    }),
  );

  // What a home reads decides when it takes the worker's answer.
  for (const request of ["a request", "an answer sent again"] as const)
    for (const end of [
      "runs",
      "fails",
      "is stopped",
      "is settled",
      "is archived",
      "never starts",
      "is overtaken by the user",
      "is cut off again",
      "is cut off after it went on",
    ] as const)
      it.effect(`keeps a linked home waiting on ${request} until the continued turn ${end}`, () => {
        const again = request === "an answer sent again";
        const id = `cp-remote-send:${WORKER}:one`;
        const answer = `cp-remote-send:${WORKER}:reply:two`;
        let read: ShellRoute;
        const verdict = Effect.gen(function* () {
          const thread = yield* read(WORKER);
          return thread
            ? judgeRequest({
                baselineTurnId: again ? "cut-off" : null,
                thread,
                sentAgeMs: 5 * 60_000,
                repeated: again,
              })
            : null;
        });
        return killAndRestart({
          reactors: false,
          route: (route) => void (read = route),
          before: () =>
            Effect.gen(function* () {
              yield* send(WORKER, id, undefined, linkedAsk);
              yield* began(WORKER, id, "cut-off");
              yield* say(WORKER, "cut-off", "Let me look.");
              yield* canContinue(WORKER, "cut-off");
              if (again) yield* send(WORKER, answer, undefined, linkedAsk);
            }),
          ...(end.startsWith("is cut off")
            ? {
                killedAgain: (fake: FakeProvider) =>
                  readyToContinue(fake, WORKER).pipe(
                    Effect.andThen(
                      end === "is cut off again"
                        ? Effect.void
                        : setSession(WORKER, "running", "resumed").pipe(
                            Effect.andThen(say(WORKER, "resumed", "And then this.")),
                          ),
                    ),
                    Effect.orDie,
                  ),
              }
            : {}),
          after: (fake) =>
            Effect.gen(function* () {
              /** What the home puts together from both reads once the shell says that it is over. */
              const told = Effect.gen(function* () {
                const thread = yield* read(WORKER);
                const { thread: full, page } = yield* read.detail(WORKER);
                const own = page?.agentTurns?.find((turn) => turn.requestId === id);
                // The home believes neither of the two if they differ.
                assert.strictEqual(full.latestTurn?.state, thread?.latestTurn?.state);
                if (own?.turnId === thread?.latestTurn?.turnId)
                  assert.strictEqual(own?.state, thread?.latestTurn?.state);
                return {
                  state: own?.state,
                  text: remoteResultText({
                    messages: full.messages,
                    requestMessageId: id,
                    latestTurn: thread?.latestTurn ?? null,
                    requestTurnId: own?.turnId,
                  }),
                };
              });
              const halfAnswer = Effect.gen(function* () {
                assert.deepStrictEqual((yield* verdict)?.kind === "done" && (yield* verdict), {
                  kind: "done",
                  outcome: { kind: "failed", lastError: CUT_OFF_BY_RESTART },
                  startFailure: false,
                });
                assert.deepStrictEqual(yield* told, { state: "error", text: "Let me look." });
                // Everything else still reads what is stored.
                const plain = yield* read.detail(WORKER, "client");
                assert.strictEqual(plain.thread.latestTurn?.state, "completed");
                assert.strictEqual(plain.page?.agentTurns?.[0]?.state, "completed");
              });
              if (end === "is cut off after it went on") {
                yield* settle;
                const { page } = yield* read.detail(WORKER);
                const own = page?.agentTurns?.find((turn) => turn.requestId === id);
                assert.strictEqual(own?.state, "completed");
                return;
              }
              if (end === "is cut off again") {
                yield* settle;
                // Nothing resumes it any more. An answer behind it runs now.
                if (again) assert.strictEqual((yield* verdict)?.kind, "waiting");
                else yield* halfAnswer;
                return;
              }
              yield* readyToContinue(fake, WORKER);
              yield* settle;
              assert.strictEqual((yield* verdict)?.kind, "waiting");
              assert.deepInclude((yield* read(WORKER))?.latestTurn, {
                state: "running",
                completedAt: null,
              });
              // Everything else sees the thread as it is.
              assert.strictEqual((yield* read(WORKER, "client"))?.latestTurn?.state, "completed");
              if (end === "fails") yield* setSession(WORKER, "error");
              if (end === "is stopped") yield* stopThread(WORKER);
              if (end === "is settled") yield* putAway(WORKER, "settle");
              if (end === "is archived") yield* putAway(WORKER, "archive");
              if (end === "never starts") yield* TestClock.adjust("11 minutes");
              if (end === "is overtaken by the user") {
                yield* send(WORKER, "user-again");
                yield* settle;
                yield* began(WORKER, "user-again", "other");
                yield* setSession(WORKER, "ready");
              }
              if (end === "runs") {
                yield* setSession(WORKER, "running", "resumed");
                assert.strictEqual((yield* verdict)?.kind, "waiting");
                yield* setSession(WORKER, "ready");
              }
              yield* settle;
              // Past this the thread's own state counts again.
              if (again) {
                if (end === "runs")
                  assert.deepStrictEqual(sentTo(fake, WORKER), [CONTINUE, `text of ${answer}`]);
                return;
              }
              assert.notStrictEqual((yield* read(WORKER))?.latestTurn?.state, "running");
              if (end === "is archived") return assert.isNull(yield* verdict);
              if (end === "runs" || end === "is overtaken by the user")
                assert.nestedPropertyVal(yield* verdict, "outcome.kind", "finished");
              else if (end === "fails")
                assert.nestedPropertyVal(yield* verdict, "outcome.kind", "failed");
              else yield* halfAnswer;
              // The turn that went on keeps its first half as it was, so the home can join them.
              if (end === "runs") assert.strictEqual((yield* told).state, "completed");
              if (end === "is overtaken by the user")
                assert.deepStrictEqual(yield* told, { state: "error", text: "Let me look." });
            }),
        });
      });

  // A resume that ended stays ended, also when its session gets ready again without a turn.
  for (const end of ["fails", "is stopped", "never starts"] as const) {
    const readyAgain = (fake: FakeProvider, threadId: ThreadId) =>
      Effect.gen(function* () {
        yield* readyToContinue(fake, threadId);
        yield* settle;
        if (end === "fails") yield* setSession(threadId, "error");
        if (end === "is stopped") yield* stopThread(threadId);
        if (end === "never starts") yield* TestClock.adjust("11 minutes");
        yield* settle;
        yield* send(threadId, `compact-${threadId}`, "/compact");
        yield* fake.reached("compact", threadId);
        // The provider reports no turn for it.
        yield* setSession(threadId, "ready");
        yield* settle;
      });

    it.effect(`holds nothing for a continued turn that ${end}, once its session is ready`, () =>
      killAndRestart({
        reactors: false,
        before: () =>
          Effect.gen(function* () {
            yield* send(COORDINATOR, "plan");
            yield* began(COORDINATOR, "plan", "cut-off");
            yield* canContinue(COORDINATOR, "cut-off");
          }),
        after: (fake) =>
          Effect.gen(function* () {
            yield* readyAgain(fake, COORDINATOR);
            yield* send(WORKER, "mcp-agent-message:late", undefined, ask);
            yield* began(WORKER, "mcp-agent-message:late", "late");
            yield* say(WORKER, "late", "The late result.");
            yield* setSession(WORKER, "ready");
            yield* settle;
            assert.lengthOf(
              sentTo(fake, COORDINATOR).filter((text) => text.includes("The late result.")),
              1,
            );
          }),
      }),
    );

    it.effect(`gives the half result of a continued turn that ${end}, once it is ready`, () =>
      killAndRestart({
        reactors: false,
        before: () =>
          Effect.gen(function* () {
            yield* send(WORKER, "mcp-agent-message:one", undefined, ask);
            yield* began(WORKER, "mcp-agent-message:one", "cut-off");
            yield* say(WORKER, "cut-off", "Let me look.");
            yield* canContinue(WORKER, "cut-off");
          }),
        after: (fake) =>
          Effect.gen(function* () {
            yield* readyAgain(fake, WORKER);
            const told = sentTo(fake, COORDINATOR);
            assert.lengthOf(told, 1);
            assert.include(told[0], "Let me look.");
            assert.notInclude(told[0], "): finished");
          }),
      }),
    );

    it.effect(`shows a linked home a continued turn that ${end} as over, once it is ready`, () => {
      const id = `cp-remote-send:${WORKER}:one`;
      let read: ShellRoute;
      return killAndRestart({
        reactors: false,
        route: (route) => void (read = route),
        before: () =>
          Effect.gen(function* () {
            yield* send(WORKER, id, undefined, linkedAsk);
            yield* began(WORKER, id, "cut-off");
            yield* say(WORKER, "cut-off", "Let me look.");
            yield* canContinue(WORKER, "cut-off");
          }),
        after: (fake) =>
          Effect.gen(function* () {
            yield* readyAgain(fake, WORKER);
            const thread = yield* read(WORKER);
            assert.strictEqual(thread?.session?.status, "ready");
            assert.strictEqual(thread?.latestTurn?.state, "error");
            assert.strictEqual(thread?.session?.lastError, CUT_OFF_BY_RESTART);
            const { page } = yield* read.detail(WORKER);
            assert.strictEqual(page?.agentTurns?.[0]?.state, "error");
          }),
      });
    });
  }

  for (const form of ["direct", "queued"] as const)
    for (const agent of ["idle", "continued first", "continued last"] as const)
      for (const [end, sent] of [
        ["runs", true],
        // Ready ended the cut-off turn as completed, so what it sent still counts.
        ["fails after it was ready", true],
        ["fails", false],
        ["is stopped", false],
      ] as const)
        it.live(
          `decides on a ${form} instruction once its continued turn ${end}, with the agent ${agent}`,
          () => {
            const id = instructionId(form);
            return killAndRestart({
              reactors: false,
              before: () =>
                Effect.gen(function* () {
                  if (agent !== "idle") {
                    yield* send(WORKER, "earlier");
                    yield* began(WORKER, "earlier", "earlier-turn");
                    yield* canContinue(WORKER, "earlier-turn");
                  }
                  yield* instruct(form);
                  yield* canContinue(COORDINATOR, "sending");
                }),
              after: (fake) =>
                Effect.gen(function* () {
                  const own = agent === "idle" ? [] : [CONTINUE];
                  if (end === "fails") yield* fake.reached("send", COORDINATOR);
                  else yield* readyToContinue(fake, COORDINATOR);
                  if (agent !== "idle") yield* readyToContinue(fake, WORKER);
                  const steps = [
                    end === "runs"
                      ? setSession(COORDINATOR, "running", "resumed")
                      : end === "is stopped"
                        ? stopThread(COORDINATOR)
                        : setSession(COORDINATOR, "error"),
                    ...(agent === "idle" ? [] : [setSession(WORKER, "running", "on again")]),
                  ];
                  if (agent === "continued first") steps.reverse();
                  for (const step of steps) {
                    yield* settle;
                    assert.deepStrictEqual(sentTo(fake, WORKER), own);
                    assert.deepStrictEqual((yield* outcome(WORKER)).failed, []);
                    assert.deepStrictEqual(sentTo(fake, COORDINATOR), [CONTINUE]);
                    yield* step;
                  }
                  yield* settle;
                  assert.deepStrictEqual(
                    sentTo(fake, WORKER),
                    sent ? [...own, `text of ${id}`] : own,
                  );
                  assert.deepStrictEqual((yield* outcome(WORKER)).failed, sent ? [] : [id]);
                  if (sent) return assert.deepStrictEqual(toldAboutWorker(fake), []);
                  if (agent !== "idle") yield* setSession(WORKER, "ready");
                  yield* settle;
                  assert.lengthOf(toldAboutWorker(fake), 1);
                }),
            });
          },
        );

  for (const form of ["direct", "queued"] as const)
    for (const exit of ["kill", "shutdown"] as const)
      for (const [end, runs] of [
        ["runs", true],
        ["never starts", true],
        ["fails", false],
        ["is stopped", false],
        ["is cut off again", false],
      ] as const)
        it.effect(
          `gives one result for a ${form} instruction to an agent that was starting at the ${exit}, once the sender's turn ${end}`,
          () => {
            const id = instructionId(form);
            return killAndRestart({
              ...(exit === "kill"
                ? { reactors: false as const }
                : {
                    hangAt: (step: Step, threadId: string) =>
                      step === "start" && threadId === WORKER,
                  }),
              before: (fake, shutdown) =>
                Effect.gen(function* () {
                  yield* instruct(form, exit === "shutdown" ? fake : undefined);
                  if (exit === "shutdown") {
                    yield* fake.reached("start", WORKER);
                    shutdown.begun = true;
                    yield* fake.exit;
                    yield* settle;
                  }
                  yield* setSession(WORKER, "starting");
                  yield* canContinue(COORDINATOR, "sending");
                }),
              ...(end === "is cut off again"
                ? { killedAgain: (fake: FakeProvider) => fake.reached("send", COORDINATOR) }
                : {}),
              after: (fake) =>
                Effect.gen(function* () {
                  if (end !== "is cut off again") {
                    yield* end === "fails"
                      ? fake.reached("send", COORDINATOR)
                      : readyToContinue(fake, COORDINATOR);
                    yield* settle;
                    // It can still run, so nothing is said about it.
                    assert.deepStrictEqual(sentTo(fake, WORKER), []);
                    assert.deepStrictEqual(toldAboutWorker(fake), []);
                    assert.deepStrictEqual((yield* outcome(WORKER)).failed, []);
                  }
                  if (end === "runs") yield* setSession(COORDINATOR, "running", "resumed");
                  if (end === "fails") yield* setSession(COORDINATOR, "error");
                  if (end === "is stopped") yield* stopThread(COORDINATOR);
                  if (end === "never starts") yield* TestClock.adjust("11 minutes");
                  yield* settle;
                  assert.deepStrictEqual(sentTo(fake, WORKER), runs ? [`text of ${id}`] : []);
                  if (runs) {
                    yield* began(WORKER, id, "worker-turn");
                    yield* setSession(WORKER, "ready");
                    if (end === "runs") yield* setSession(COORDINATOR, "ready");
                    yield* settle;
                  }
                  const told = toldAboutWorker(fake);
                  assert.lengthOf(told, 1);
                  assert.strictEqual(told[0]?.includes("failed to start"), !runs);
                  // Nothing follows later either.
                  yield* setSession(COORDINATOR, "running", "next");
                  yield* setSession(COORDINATOR, "ready");
                  yield* TestClock.adjust("11 minutes");
                  yield* settle;
                  assert.lengthOf(toldAboutWorker(fake), 1);
                  assert.lengthOf(sentTo(fake, WORKER), runs ? 1 : 0);
                }),
            });
          },
        );

  /** The results the coordinator got, whether or not it has read them. */
  const results = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql<{ text: string }>`SELECT text FROM projection_thread_messages
      WHERE thread_id = ${COORDINATOR} AND message_id GLOB 'cp-push:*' ORDER BY rowid`).map(
      (row) => row.text,
    );
  });

  /** The agent answers the request, and that is the one result its sender gets. */
  const expectRealAnswer = (fake: FakeProvider, id: string) =>
    Effect.gen(function* () {
      yield* settle;
      assert.lengthOf(
        sentTo(fake, WORKER).filter((text) => text === `text of ${id}`),
        1,
      );
      assert.deepStrictEqual(yield* results, []);
      // The turn this provider answered with.
      const turn = `turn-${WORKER}-${fake.sent.findIndex(({ text }) => text === `text of ${id}`)}`;
      yield* setSession(WORKER, "running", turn);
      yield* say(WORKER, turn, "the real answer");
      yield* setSession(WORKER, "ready");
      yield* settle;
      const told = yield* results;
      assert.lengthOf(told, 1);
      assert.include(told[0], "the real answer");
    });

  /** Settling and moving an agent stop its session. Neither is a Stop. */
  const stopFor = (name: "settles" | "moves") =>
    Effect.gen(function* () {
      yield* (yield* OrchestrationEngineService).dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make(
          name === "settles" ? "session-stop-for-settle:one" : "cp-handoff-stop:one",
        ),
        threadId: WORKER,
        createdAt,
      });
    });

  for (const name of ["settles", "moves"] as const)
    it.effect(`owes no result yet for a request that waits when a stop ${name} its agent`, () => {
      const id = instructionId("direct");
      return killAndRestart({
        reactors: false,
        before: () =>
          Effect.gen(function* () {
            yield* send(WORKER, "earlier");
            yield* began(WORKER, "earlier", "earlier-turn");
            yield* instruct("direct");
            yield* stopFor(name);
            yield* canContinue(COORDINATOR, "sending");
          }),
        after: (fake) =>
          Effect.gen(function* () {
            yield* readyToContinue(fake, COORDINATOR);
            yield* settle;
            assert.deepStrictEqual(yield* results, []);
            yield* setSession(COORDINATOR, "running", "resumed");
            yield* expectRealAnswer(fake, id);
          }),
      });
    });

  for (const name of ["settles", "moves"] as const)
    it.effect(
      `tells the sender once of a request sent again and still being prepared when a stop ${name} its agent`,
      () => {
        const id = "mcp-agent-message:ask";
        let resumed = false;
        const preparing = Deferred.makeUnsafe<void>();
        return killAndRestart({
          reactors: false,
          before: () =>
            Effect.gen(function* () {
              yield* send(WORKER, "earlier");
              yield* began(WORKER, "earlier", "earlier-turn");
              yield* canContinue(WORKER, "earlier-turn");
              // Another permission mode, so it needs a session of its own.
              yield* send(WORKER, id, undefined, ask, { runtimeMode: "approval-required" });
            }),
          hangAfter: (step, threadId) => {
            if (step !== "start" || threadId !== WORKER || !resumed) return false;
            Deferred.doneUnsafe(preparing, Effect.void);
            return true;
          },
          after: (fake) =>
            Effect.gen(function* () {
              yield* readyToContinue(fake, WORKER);
              yield* settle;
              resumed = true;
              yield* setSession(WORKER, "running", "resumed");
              yield* Deferred.await(preparing);
              yield* stopFor(name);
              yield* setSession(WORKER, "interrupted");
              yield* (yield* AgentCompletionReactor.AgentCompletionReactor).drain;
              // These end a start in this server, so it is never sent.
              yield* settle;
              yield* fake.release;
              yield* settle;
              assert.deepStrictEqual(sentTo(fake, WORKER), [CONTINUE]);
              assert.lengthOf(yield* results, 1);
            }),
        });
      },
    );

  for (const gone of ["archived", "deleted"] as const)
    it.live(`gives up an instruction once its former coordinator is ${gone}`, () => {
      const id = instructionId("direct");
      return killAndRestart({
        reactors: false,
        before: () =>
          Effect.gen(function* () {
            yield* instruct("direct");
            yield* setSession(WORKER, "starting");
            yield* canContinue(COORDINATOR, "sending");
          }),
        after: (fake) =>
          Effect.gen(function* () {
            const { dispatch } = yield* OrchestrationEngineService;
            yield* readyToContinue(fake, COORDINATOR);
            yield* settle;
            assert.deepStrictEqual((yield* outcome(WORKER)).failed, []);
            yield* dispatch({
              type: "project.meta.update",
              commandId: commandId("coordinator"),
              projectId: PROJECT,
              assistant: { coordinatorThreadId: OTHER },
            });
            yield* dispatch({
              type: gone === "archived" ? "thread.archive" : "thread.delete",
              commandId: commandId(gone),
              threadId: COORDINATOR,
            });
            yield* settle;
            assert.deepStrictEqual(sentTo(fake, WORKER), []);
            assert.deepStrictEqual((yield* outcome(WORKER)).failed, [id]);
          }),
      });
    });

  it.live("keeps what agents sent to one agent in order, and never holds up the user", () => {
    const id = instructionId("direct");
    return killAndRestart({
      reactors: false,
      before: () =>
        Effect.gen(function* () {
          yield* instruct("direct");
          yield* canContinue(COORDINATOR, "sending");
          yield* send(WORKER, peerId, undefined, peer);
          yield* send(OTHER, "user");
        }),
      after: (fake) =>
        Effect.gen(function* () {
          yield* readyToContinue(fake, COORDINATOR);
          yield* settle;
          assert.deepStrictEqual(sentTo(fake, OTHER), ["text of user"]);
          assert.deepStrictEqual(sentTo(fake, WORKER), []);
          yield* setSession(COORDINATOR, "running", "resumed");
          yield* settle;
          assert.deepStrictEqual(sentTo(fake, WORKER), [`text of ${id}`, `text of ${peerId}`]);
        }),
    });
  });

  for (const [name, status, turn] of [
    ["runs", "running", "resumed"],
    ["runs under its old name", "running", "sending"],
    ["fails", "error", null],
  ] as const)
    it.live(`holds a result until the turn its manager continues ${name}`, () =>
      killAndRestart({
        reactors: false,
        before: () =>
          Effect.gen(function* () {
            yield* send(COORDINATOR, "work");
            yield* began(COORDINATOR, "work", "sending");
            yield* canContinue(COORDINATOR, "sending");
            yield* send(WORKER, "ask", undefined, ask);
            yield* began(WORKER, "ask", "asked");
            yield* setSession(WORKER, "ready");
          }),
        after: (fake) =>
          Effect.gen(function* () {
            yield* readyToContinue(fake, COORDINATOR);
            yield* settle;
            assert.deepStrictEqual(sentTo(fake, COORDINATOR), [CONTINUE]);
            yield* setSession(COORDINATOR, status, turn);
            if (turn) {
              yield* settle;
              assert.deepStrictEqual(sentTo(fake, COORDINATOR), [CONTINUE]);
              yield* setSession(COORDINATOR, "ready");
            }
            yield* settle;
            assert.lengthOf(sentTo(fake, COORDINATOR), 2);
            assert.lengthOf(toldAboutWorker(fake), 1);
          }),
      }),
    );

  for (const form of ["direct", "queued"] as const)
    for (const undone of [true, false])
      it.live(
        `${undone ? "never sends" : "sends"} a manager's ${form} instruction whose turn was ${undone ? "undone" : "kept"}`,
        () => {
          const command = "cp-managed-send:answer-claim";
          const id =
            form === "direct" ? "mcp-agent-message:ask" : `cp-send:${WORKER}:managed-v2:${command}`;
          return killAndRestart({
            reactors: false,
            before: () =>
              Effect.gen(function* () {
                const { dispatch } = yield* OrchestrationEngineService;
                yield* send(COORDINATOR, "work");
                yield* began(COORDINATOR, "work", "sending");
                yield* dispatch({
                  type: "thread.activity.append",
                  commandId: commandId("claim"),
                  threadId: COORDINATOR,
                  activity: {
                    id: EventId.make("claim"),
                    kind: "agent-instruction.claim",
                    tone: "info",
                    summary: "Reserved a manager instruction",
                    payload: { target: WORKER, manager: true },
                    turnId: TurnId.make("sending"),
                    createdAt,
                  },
                  createdAt,
                });
                if (form === "queued")
                  yield* dispatch({
                    type: "thread.message.user.append",
                    commandId: CommandId.make(command),
                    threadId: WORKER,
                    message: {
                      messageId: MessageId.make(id),
                      text: `text of ${id}`,
                      attachments: [],
                      source: ask,
                    },
                    createdAt,
                  });
                yield* send(
                  WORKER,
                  id,
                  undefined,
                  ask,
                  form === "direct" ? { commandId: command } : undefined,
                );
                yield* setSession(COORDINATOR, "ready");
                if (undone)
                  yield* dispatch({
                    type: "thread.revert.complete",
                    commandId: commandId("rewind"),
                    threadId: COORDINATOR,
                    turnCount: 0,
                    createdAt,
                  });
              }),
            after: (fake) =>
              Effect.gen(function* () {
                if (!undone) return yield* expectSentOnce(fake, WORKER, id);
                yield* expectReported(fake, WORKER, id);
                const told = sentTo(fake, COORDINATOR).filter((text) =>
                  text.includes(`threadId ${WORKER}`),
                );
                assert.lengthOf(told, 1);
                assert.include(told[0], "was undone");
              }),
          });
        },
      );

  // The report on queued instructions and the report on accepted ones must not overlap.
  for (const accepted of ["never sent", "may have arrived"] as const)
    for (const end of ["cut off by the crash", "failed", "stopped by the user"] as const)
      it.live(
        `reports each instruction once when the first ${accepted} and ${end === "stopped by the user" ? "the agent was" : "the sending turn"} ${end}`,
        () => {
          const claims = ["one", "two", "three"];
          const idOf = (claim: string) =>
            `cp-send:${WORKER}:managed-v2:cp-managed-send:instruction-${claim}`;
          return killAndRestart({
            reactors: false,
            before: () =>
              Effect.gen(function* () {
                const { dispatch } = yield* OrchestrationEngineService;
                // A Stop from long ago is not reported any more.
                const now = DateTime.formatIso(yield* DateTime.now);
                yield* send(COORDINATOR, "work");
                yield* began(COORDINATOR, "work", "sending");
                for (const claim of claims) {
                  yield* dispatch({
                    type: "thread.activity.append",
                    commandId: commandId("claim"),
                    threadId: COORDINATOR,
                    activity: {
                      id: EventId.make(claim),
                      kind: "agent-instruction.claim",
                      tone: "info",
                      summary: "Reserved a coordinator instruction",
                      payload: { target: WORKER },
                      turnId: TurnId.make("sending"),
                      createdAt,
                    },
                    createdAt,
                  });
                  yield* dispatch({
                    type: "thread.message.user.append",
                    commandId: CommandId.make(`cp-managed-send:instruction-${claim}`),
                    threadId: WORKER,
                    message: {
                      messageId: MessageId.make(idOf(claim)),
                      text: `text of ${idOf(claim)}`,
                      attachments: [],
                      source: ask,
                    },
                    createdAt: now,
                  });
                }
                yield* send(WORKER, idOf("one"), undefined, ask, {
                  commandId: agentDeliveryStartId(MessageId.make(idOf("one"))),
                });
                if (accepted === "may have arrived")
                  yield* change(
                    (sql) => sql`UPDATE waiting_turn_starts SET handed_over_at = ${createdAt}
                      WHERE message_id = ${idOf("one")}`,
                  );
                if (end === "failed") yield* setSession(COORDINATOR, "error");
                if (end === "stopped by the user") {
                  yield* setSession(COORDINATOR, "ready");
                  yield* dispatch({
                    type: "thread.session.stop",
                    commandId: commandId("user-stop"),
                    threadId: WORKER,
                    createdAt,
                  });
                }
              }),
            after: (fake) =>
              Effect.gen(function* () {
                yield* settle;
                // A new turn of the coordinator makes a cut off one final.
                yield* setSession(COORDINATOR, "ready");
                yield* send(COORDINATOR, "again");
                yield* settle;
                yield* setSession(COORDINATOR, "running", "again");
                yield* setSession(COORDINATOR, "ready");
                const completion = yield* AgentCompletionReactor.AgentCompletionReactor;
                for (let pass = 0; pass < 2; pass++) {
                  yield* completion.enqueueProject(PROJECT);
                  yield* settle;
                }
                assert.deepStrictEqual(sentTo(fake, WORKER), []);
                const sql = yield* SqlClient.SqlClient;
                const told = yield* sql<{ text: string }>`
                  SELECT text FROM projection_thread_messages
                  WHERE thread_id = ${COORDINATOR} AND role = 'user'
                  UNION ALL
                  SELECT payload_json FROM projection_thread_activities
                  WHERE thread_id = ${COORDINATOR} AND kind = 'agent-send.dropped'`;
                const reports = told.filter(({ text }) => text.includes(`threadId ${WORKER}`));
                assert.lengthOf(reports, 2);
                const accepts = reports.find(({ text }) => text.includes("failed to start"));
                const queued = reports.find((report) => report !== accepts);
                assert.include(
                  accepts?.text,
                  accepted === "never sent" ? "It was not sent." : "it may have arrived",
                );
                assert.notInclude(queued?.text, idOf("one"));
                for (const claim of ["two", "three"])
                  assert.lengthOf(queued!.text.split(`text of ${idOf(claim)}\n`), 2);
                assert.deepStrictEqual((yield* outcome(WORKER)).failed, [idOf("one")]);
                assert.sameMembers(yield* notices(WORKER), [idOf("two"), idOf("three")]);
              }),
          });
        },
      );

  it.live("keeps a message of a Project that is being moved until the move is over", () =>
    killAndRestart({
      reactors: false,
      before: () => send(WORKER, "user"),
      whileDown: change(
        (sql) =>
          sql`INSERT INTO project_move_fences (project_id, move_id) VALUES (${PROJECT}, 'move')`,
      ),
      killedAgain: (fake) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(fake.sent, []);
          assert.deepStrictEqual((yield* outcome(WORKER)).failed, []);
          yield* change((sql) => sql`DELETE FROM project_move_fences`);
        }),
      after: (fake) => expectSentOnce(fake, WORKER, "user"),
    }),
  );

  it.live("leaves out a message another release ran in between", () =>
    killAndRestart({
      reactors: false,
      before: () => send(WORKER, "one").pipe(Effect.andThen(send(WORKER, "two"))),
      whileDown: olderRelease().pipe(
        Effect.andThen(
          change(
            (sql) => sql`UPDATE projection_turns SET turn_id = 'ran', state = 'completed'
              WHERE thread_id = ${WORKER} AND pending_message_id = 'two'`,
          ),
        ),
      ),
      after: (fake) => expectReported(fake, WORKER, "one"),
    }),
  );

  it.live("reports a message whose slot an earlier turn took, once another release ran", () =>
    killAndRestart({
      reactors: false,
      before: () =>
        Effect.gen(function* () {
          yield* send(WORKER, "one");
          yield* send(WORKER, "two");
          // Records "two" as the message of the turn that "one" started.
          yield* began(WORKER, "one", "first-turn");
        }),
      whileDown: olderRelease(),
      after: (fake) =>
        Effect.gen(function* () {
          yield* settle;
          assert.deepStrictEqual(sentTo(fake, WORKER), []);
          assert.include((yield* outcome(WORKER)).failed, "two");
        }),
    }),
  );

  it.live("does not repeat what another release reported", () =>
    killAndRestart({
      reactors: false,
      before: () => send(WORKER, "user"),
      whileDown: olderRelease({
        type: "thread.activity-appended",
        payload: {
          activity: {
            id: "older",
            tone: "error",
            kind: "provider.turn.start.failed",
            summary: "Message interrupted by restart",
            payload: { requestId: "user" },
            turnId: null,
            createdAt,
          },
        },
      }),
      after: (fake) =>
        Effect.gen(function* () {
          yield* settle;
          assert.deepStrictEqual(sentTo(fake, WORKER), []);
          assert.deepStrictEqual(yield* waitingRows, []);
          const sql = yield* SqlClient.SqlClient;
          const ours = yield* sql`SELECT 1 FROM orchestration_events
            WHERE command_id GLOB 'cp-waiting-*'`;
          assert.lengthOf(ours, 0);
        }),
    }),
  );

  it.live("still knows on a later start that another release ran", () =>
    killAndRestart({
      reactors: false,
      before: () => send(WORKER, "user"),
      whileDown: olderRelease().pipe(
        Effect.andThen(
          change(
            (sql) =>
              sql`INSERT INTO project_move_fences (project_id, move_id) VALUES (${PROJECT}, 'move')`,
          ),
        ),
      ),
      killedAgain: () =>
        Effect.gen(function* () {
          yield* change((sql) => sql`DELETE FROM project_move_fences`);
          yield* setSession(OTHER, "ready").pipe(Effect.orDie);
        }),
      after: (fake) => expectReported(fake, WORKER, "user"),
    }),
  );

  it.live("leaves an agent alone whose session is already running here", () =>
    killAndRestart({
      reactors: false,
      before: () => send(WORKER, "user"),
      live: new Set([WORKER]),
      after: (fake) =>
        Effect.gen(function* () {
          yield* settle;
          assert.deepStrictEqual(sentTo(fake, WORKER), []);
          assert.deepStrictEqual((yield* outcome(WORKER)).failed, []);
        }),
    }),
  );
});

/** How far a server gets with continuing a turn before it is killed. */
const RESUME_STEPS = [
  "before it is asked for",
  "while the provider starts",
  "after the provider is ready",
  "while it runs unconfirmed",
  "after it finished unconfirmed",
  "after the provider took it",
  "while it runs",
  "after it finished",
] as const;
type ResumeStep = (typeof RESUME_STEPS)[number];

describe("a turn that is continued when the server is killed again", () => {
  const askers = [
    { name: "the coordinator", id: COORDINATOR },
    { name: "a manager", id: OTHER },
  ];

  const workerSession = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ status: string; turn: string | null }>`
      SELECT status, active_turn_id AS turn FROM projection_thread_sessions
      WHERE thread_id = ${WORKER}`;
    return row!;
  });

  /** Whether this server continues the turn: it prepared that, and none tried it before. */
  const continues = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`
      SELECT 1 FROM projection_thread_sessions s JOIN provider_session_runtime r USING (thread_id)
      WHERE thread_id = ${WORKER} AND s.status = 'starting' AND NOT EXISTS (
        SELECT 1 FROM provider_restart_attempts a WHERE a.thread_id = s.thread_id
          AND a.previous_turn = json_extract(r.runtime_payload_json, '$.continueAfterServerUpdate'))`;
    return rows.length > 0;
  });

  /** Leaves the thread as the provider and `ProviderService` do at `step`. */
  const reach = (step: ResumeStep, turn: string) =>
    Effect.gen(function* () {
      if (step === "while the provider starts") return;
      if (step === "after the provider is ready") return yield* setSession(WORKER, "ready");
      // The provider's events can arrive before it answers the request itself.
      if (step.endsWith("unconfirmed")) {
        yield* setSession(WORKER, "running", turn);
        if (step === "after it finished unconfirmed") yield* setSession(WORKER, "ready");
        return;
      }
      const sql = yield* SqlClient.SqlClient;
      yield* (yield* ProviderSessionDirectory).upsert({
        threadId: WORKER,
        provider,
        providerInstanceId,
        status: "running",
        runtimePayload: {
          activeTurnId: turn,
          continueAfterServerUpdate: null,
          continueAfterServerUpdatePrepared: null,
        },
      });
      yield* sql`INSERT INTO provider_restart_lineage
        SELECT a.* , ${turn} FROM provider_restart_attempts a
        WHERE NOT EXISTS (SELECT 1 FROM provider_restart_lineage l
          WHERE l.previous_turn = a.previous_turn)`;
      if (step === "after the provider took it") return;
      yield* setSession(WORKER, "running", turn);
      if (step === "after it finished") yield* setSession(WORKER, "ready");
    });

  /**
   * Boots one server per entry on what the last one left behind and kills each
   * at its step. The last server is not killed. Returns what every server sent.
   */
  const survive = (asker: ThreadId, steps: ReadonlyArray<ResumeStep>) =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const told: string[] = [];
      const continued: string[] = [];
      let last = { status: "", turn: null as string | null };
      const copy = (index: number) => change((sql) => sql`VACUUM INTO ${`${dir}/${index}.sqlite`}`);
      const active = Deferred.makeUnsafe<void>();
      Deferred.doneUnsafe(active, Effect.void);
      yield* Effect.gen(function* () {
        yield* seedFor(asker);
        // A manager is a standing agent.
        yield* change(
          (sql) =>
            sql`UPDATE projection_threads SET pinned_at = ${createdAt} WHERE thread_id = ${OTHER}`,
        );
        yield* send(WORKER, "work", undefined, { ...ask, threadId: asker, replyTo: asker });
        yield* began(WORKER, "work", "turn-0");
        yield* canContinue(WORKER, "turn-0");
        yield* copy(0);
      }).pipe(
        Effect.scoped,
        Effect.provide(server(`${dir}/first.sqlite`, makeProvider(), Deferred.await(active))),
      );
      for (const [index, step] of [...steps, null].entries()) {
        const activation = Deferred.makeUnsafe<void>();
        const fake = makeProvider((at, threadId) => at === "send" && threadId === WORKER);
        yield* Effect.gen(function* () {
          yield* boot();
          const resuming = yield* continues;
          if (step !== RESUME_STEPS[0]) {
            yield* Deferred.succeed(activation, undefined);
            if (resuming) {
              yield* fake.reached("send", WORKER);
              // The server that survives finishes the turn it continued.
              yield* reach(step ?? "after it finished", `turn-${index + 1}`);
            }
            yield* settle;
            // The asker works on what it was told, so nothing is delivered again.
            for (const { id } of askers)
              if (sentTo(fake, id).length > 0) {
                yield* setSession(id, "running", `told-${index}`);
                yield* setSession(id, "ready");
              }
            yield* settle;
          }
          told.push(...sentTo(fake, asker));
          continued.push(...sentTo(fake, WORKER));
          last = yield* workerSession;
          yield* copy(index + 1);
        }).pipe(
          Effect.scoped,
          Effect.provide(server(`${dir}/${index}.sqlite`, fake, Deferred.await(activation))),
        );
      }
      return { told, continued, last };
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

  const once = RESUME_STEPS.map((step) => [step]);
  const twice = RESUME_STEPS.flatMap((one) => RESUME_STEPS.map((two) => [one, two]));
  for (const asker of askers)
    for (const steps of asker.id === COORDINATOR ? [...once, ...twice] : once)
      it.live(`tells ${asker.name} once when killed ${steps.join(", then ")}`, () =>
        Effect.gen(function* () {
          const { told, continued, last } = yield* survive(asker.id, steps);
          assert.notInclude(["starting", "running"], last.status);
          assert.isNull(last.turn);
          assert.lengthOf(told, 1);
          // One attempt for each turn that was seen running.
          const ran = steps.filter(
            (step) => step === "while it runs" || step === "while it runs unconfirmed",
          ).length;
          assert.isAtMost(continued.length, ran + 1);
        }),
      );
});
