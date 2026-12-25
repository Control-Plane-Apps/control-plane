import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SCHEDULE_MESSAGE_PREFIX,
  ThreadId,
  TurnId,
  type ChatAttachment,
  type OrchestrationAgentMessageSource,
  type OrchestrationSessionStatus,
  type ProviderSession,
} from "@cp/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";

import { ServerConfig } from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { makeSqlitePersistenceLive } from "../persistence/Layers/Sqlite.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { ProviderSessionDirectoryLive } from "../provider/Layers/ProviderSessionDirectory.ts";
import { ProviderAuthService } from "../provider/Services/ProviderAuthService.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { makeProviderRegistryLayer } from "../provider/testUtils/providerRegistryMock.ts";
import { ServerActivation } from "../serverActivation.ts";
import { reconcileProviderSessions } from "../serverRuntimeStartup.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import * as AgentCompletionReactor from "./AgentCompletionReactor.ts";
import { agentPeerMessageId, agentPushId } from "./agentProtocol.ts";
import { OrchestrationEngineLive } from "./Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import { ProviderCommandReactorLive } from "./Layers/ProviderCommandReactor.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProviderCommandReactor } from "./Services/ProviderCommandReactor.ts";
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
const makeProvider = (hangAt: (step: Step, threadId: string) => boolean = () => false) => {
  const sent: Array<{ readonly threadId: string; readonly text: string }> = [];
  const compacted: string[] = [];
  const sessions = new Map<string, ProviderSession>();
  const reached = new Map<string, Deferred.Deferred<void>>();
  const signal = (key: string) => {
    const deferred = reached.get(key) ?? Deferred.makeUnsafe<void>();
    reached.set(key, deferred);
    return deferred;
  };
  const step = (name: Step, threadId: string) =>
    Deferred.succeed(signal(`${name} ${threadId}`), undefined).pipe(
      Effect.andThen(hangAt(name, threadId) ? Effect.never : Effect.void),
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
    stopSession: ({ threadId }) => Effect.sync(() => void sessions.delete(threadId)),
  });
  return {
    sent,
    compacted,
    layer,
    reached: (name: Step, threadId: string) => Deferred.await(signal(`${name} ${threadId}`)),
  };
};
type FakeProvider = ReturnType<typeof makeProvider>;

const server = (dbPath: string, fake: FakeProvider, activation: Effect.Effect<void>) =>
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

const settle = Effect.gen(function* () {
  const commands = yield* ProviderCommandReactor;
  const completion = yield* AgentCompletionReactor.AgentCompletionReactor;
  // A reported failure becomes a result, which starts the agent that asked.
  for (let pass = 0; pass < 3; pass++) {
    yield* commands.drain;
    yield* completion.drain;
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
  readonly before: (fake: FakeProvider) => Effect.Effect<A, E, R>;
  readonly whileDown?: Effect.Effect<unknown, SqlError, SqlClient.SqlClient>;
  /** Kills the second server as well, once this is done. `after` then runs on a third. */
  readonly killedAgain?: (
    fake: FakeProvider,
  ) => Effect.Effect<unknown, SqlError, SqlClient.SqlClient>;
  /** Threads that already have a provider session when the server recovers. */
  readonly live?: ReadonlySet<ThreadId>;
  readonly hangAfter?: (step: Step, threadId: string) => boolean;
  readonly after: (fake: FakeProvider, first: FakeProvider) => Effect.Effect<B, E2, R2>;
}) =>
  Effect.gen(function* () {
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const first = makeProvider(options.hangAt);
    const activated = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(activated, Effect.void);
    yield* Effect.gen(function* () {
      if (options.reactors !== false) yield* boot();
      yield* seed;
      yield* options.before(first);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`VACUUM INTO ${`${dir}/after.sqlite`}`;
    }).pipe(
      Effect.scoped,
      Effect.provide(server(`${dir}/before.sqlite`, first, Deferred.await(activated))),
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
          yield* boot(options.live);
          yield* Deferred.succeed(activation, undefined);
          return yield* use;
        }).pipe(
          Effect.scoped,
          Effect.provide(server(`${dir}/${file}`, fake, Deferred.await(activation))),
        );
      });
    const second = makeProvider(options.hangAfter);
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

const createThread = (threadId: ThreadId, createdByThreadId?: ThreadId) =>
  Effect.gen(function* () {
    yield* (yield* OrchestrationEngineService).dispatch({
      type: "thread.create",
      commandId: commandId("create"),
      threadId,
      projectId: PROJECT,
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

const seed = Effect.gen(function* () {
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
  yield* createThread(WORKER, COORDINATOR);
  yield* createThread(OTHER, COORDINATOR);
});

const send = (
  threadId: ThreadId,
  id: string,
  text = `text of ${id}`,
  source?: OrchestrationAgentMessageSource,
  options: {
    readonly attachments?: ReadonlyArray<ChatAttachment>;
    readonly runtimeMode?: "full-access" | "approval-required";
    readonly commandId?: string;
  } = {},
) =>
  Effect.gen(function* () {
    yield* (yield* OrchestrationEngineService).dispatch({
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
    });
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

/** Records one finished turn, as the live server does. */
const finishTurn = (fake: FakeProvider, threadId: ThreadId, id: string) =>
  Effect.gen(function* () {
    yield* send(threadId, id);
    yield* fake.reached("send", threadId);
    yield* (yield* ProviderCommandReactor).drain;
    yield* setSession(threadId, "running", `turn-of-${id}`);
    yield* setSession(threadId, "ready");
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

describe("messages waiting when the server is killed", () => {
  for (const { name, id, source } of kinds) {
    const reportsTo =
      source?.kind !== "agent" || source.scheduleId
        ? null
        : { owner: source.threadId ?? COORDINATOR, asked: source.replyTo !== undefined };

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
            yield* setSession(WORKER, "running", "earlier-turn");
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
            if (!reportsTo) return;
            const told = reportsTo.asked
              ? sentTo(fake, COORDINATOR).filter((text) => text.includes(`threadId ${WORKER}`))
              : yield* notices(reportsTo.owner);
            assert.lengthOf(told, 1);
          }),
      }),
    );
  }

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

  it.live("never repeats a result its manager may have received", () =>
    killAndRestart({
      hangAt: (step, threadId) => step === "send" && threadId === COORDINATOR,
      before: (fake) =>
        Effect.gen(function* () {
          yield* send(WORKER, "ask", undefined, ask);
          yield* fake.reached("send", WORKER);
          yield* (yield* ProviderCommandReactor).drain;
          yield* setSession(WORKER, "running", "asked");
          yield* setSession(WORKER, "ready");
          yield* fake.reached("send", COORDINATOR);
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
        }),
    }),
  );

  it.live("sends a message that waited while a turn was running", () =>
    killAndRestart({
      reactors: false,
      before: () =>
        Effect.gen(function* () {
          yield* send(WORKER, "earlier");
          yield* setSession(WORKER, "running", "earlier-turn");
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

  const stop = Effect.gen(function* () {
    yield* (yield* OrchestrationEngineService).dispatch({
      type: "thread.session.stop",
      commandId: commandId("stop"),
      threadId: WORKER,
      createdAt,
    });
  });

  it.live("drops a user's message the user stopped", () =>
    killAndRestart({
      reactors: false,
      before: () => send(WORKER, "user").pipe(Effect.andThen(stop)),
      after: (fake) =>
        Effect.gen(function* () {
          yield* settle;
          assert.deepStrictEqual(sentTo(fake, WORKER), []);
          assert.deepStrictEqual((yield* outcome(WORKER)).failed, []);
        }),
    }),
  );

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

  const change = (statement: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError>) =>
    Effect.flatMap(SqlClient.SqlClient, statement);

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
  ];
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

  for (const form of ["direct", "queued"] as const)
    for (const turn of ["cut off by the crash", "finished before it"] as const)
      it.live(`handles a ${form} instruction whose sending turn was ${turn}`, () => {
        const command = "cp-managed-send:instruction-claim";
        const id =
          form === "direct" ? "mcp-agent-message:ask" : `cp-send:${WORKER}:managed-v2:${command}`;
        return killAndRestart({
          reactors: false,
          before: () =>
            Effect.gen(function* () {
              yield* send(COORDINATOR, "work");
              yield* setSession(COORDINATOR, "running", "sending");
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
                yield* send(WORKER, id, undefined, ask);
              } else yield* send(WORKER, id, undefined, ask, { commandId: command });
              if (turn === "finished before it") yield* setSession(COORDINATOR, "ready");
            }),
          after: (fake) =>
            Effect.gen(function* () {
              if (turn === "finished before it") return yield* expectSentOnce(fake, WORKER, id);
              yield* expectReported(fake, WORKER, id);
              const told = sentTo(fake, COORDINATOR).filter((text) =>
                text.includes(`threadId ${WORKER}`),
              );
              assert.lengthOf(told, 1);
            }),
        });
      });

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

  it.live("leaves out a message an older release ran in between", () =>
    killAndRestart({
      reactors: false,
      before: () => send(WORKER, "one").pipe(Effect.andThen(send(WORKER, "two"))),
      // That release does not know the record, so both rows stay behind.
      whileDown: change(
        (sql) => sql`UPDATE projection_turns SET turn_id = 'ran', state = 'completed'
          WHERE thread_id = ${WORKER} AND pending_message_id = 'two'`,
      ),
      after: (fake) => expectReported(fake, WORKER, "one"),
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
