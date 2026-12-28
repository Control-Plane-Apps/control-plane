import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationAgentMessageSource,
  type ProviderRuntimeEvent,
  type ProviderSession,
} from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { makeMemoryRemoteAgentStore } from "../agentMachines/testFixtures.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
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
import { ServerSettingsService } from "../serverSettings.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import * as AgentCompletionReactor from "./AgentCompletionReactor.ts";
import type { OrchestrationDispatchError } from "./Errors.ts";
import { OrchestrationEngineLive } from "./Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import { ProviderCommandReactorLive } from "./Layers/ProviderCommandReactor.ts";
import { ProviderRuntimeIngestionLive } from "./Layers/ProviderRuntimeIngestion.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProviderCommandReactor } from "./Services/ProviderCommandReactor.ts";
import { ProviderRuntimeIngestionService } from "./Services/ProviderRuntimeIngestion.ts";
import * as ThreadBackgroundLiveness from "./ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "./ThreadPlanProgress.ts";
import { markAccepted } from "./waitingStarts.ts";

const provider = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");
const PROJECT = ProjectId.make("project");
const COORDINATOR = ThreadId.make("coordinator");
const WORKER = ThreadId.make("worker");
const HANDOFF = "cp-status:handoff:one";

let ids = 0;
const nextId = (label: string) => `${label}-${++ids}`;
const now = Effect.map(DateTime.now, DateTime.formatIso);

/**
 * Joins turns like Codex: a message that arrives during a turn goes into it, and the turn
 * starts and completes once.
 */
const makeProvider = Effect.gen(function* () {
  const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
  const sessions = new Map<string, ProviderSession>();
  const open = new Map<string, TurnId>();
  const sent: Array<{ threadId: string; text: string; turnId: string }> = [];
  const hooks: {
    preparing?: Effect.Effect<void>;
    /** Runs once, after a pass decided to start a result and before the engine gets it. */
    startingResult?: Effect.Effect<void, OrchestrationDispatchError, OrchestrationEngineService>;
  } = {};
  const report = (threadId: ThreadId, turnId: TurnId, type: string, payload: object) =>
    Effect.flatMap(now, (createdAt) =>
      Queue.offer(events, {
        eventId: EventId.make(nextId("event")),
        provider,
        providerInstanceId,
        threadId,
        turnId,
        createdAt,
        type,
        payload,
      } as ProviderRuntimeEvent),
    );
  const layer = Layer.mock(ProviderService)({
    getInstanceInfo: (instanceId) =>
      Effect.suspend(() => {
        const { preparing } = hooks;
        delete hooks.preparing;
        return preparing ?? Effect.void;
      }).pipe(
        Effect.as({
          instanceId,
          driverKind: provider,
          enabled: true,
          displayName: undefined,
          continuationIdentity: { driverKind: provider, continuationKey: "codex:synthetic" },
        }),
      ),
    getCapabilities: () => Effect.succeed({ sessionModelSwitch: "in-session" as const }),
    listSessions: () => Effect.sync(() => [...sessions.values()]),
    isSessionBusy: (threadId) => Effect.sync(() => open.has(threadId)),
    startSession: (threadId, input) =>
      Effect.gen(function* () {
        const createdAt = yield* now;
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
      Effect.sync(() => {
        const turnId = open.get(threadId) ?? TurnId.make(nextId("turn"));
        open.set(threadId, turnId);
        sent.push({ threadId, text: input ?? "", turnId });
        return { threadId, turnId };
      }),
    interruptTurn: () => Effect.void,
    stopSession: ({ threadId }) => Effect.sync(() => void sessions.delete(threadId)),
    streamEvents: Stream.fromQueue(events),
  });
  return {
    layer,
    hooks,
    sentTo: (threadId: ThreadId) => sent.filter((turn) => turn.threadId === threadId),
    /** As if what was sent to this thread never reached the provider. */
    forget: (threadId: ThreadId) => {
      open.delete(threadId);
      sent.splice(0, sent.length, ...sent.filter((turn) => turn.threadId !== threadId));
    },
    started: (threadId: ThreadId) =>
      report(threadId, open.get(threadId)!, "turn.started", {}).pipe(Effect.asVoid),
    finish: (threadId: ThreadId, text?: string) =>
      Effect.gen(function* () {
        const turnId = open.get(threadId)!;
        open.delete(threadId);
        if (text)
          yield* report(threadId, turnId, "item.completed", {
            itemType: "assistant_message",
            detail: text,
          });
        yield* report(threadId, turnId, "turn.completed", { state: "completed" });
      }),
  };
});
type FakeProvider = Effect.Success<typeof makeProvider>;

const engineWith = (hooks: FakeProvider["hooks"]) =>
  Layer.effect(
    OrchestrationEngineService,
    Effect.map(OrchestrationEngineService, (engine) => {
      const dispatch: typeof engine.dispatch = (command, options) => {
        const { startingResult } = hooks;
        if (
          !startingResult ||
          command.type !== "thread.turn.start" ||
          !command.message.messageId.startsWith("cp-push:")
        )
          return engine.dispatch(command, options);
        delete hooks.startingResult;
        return startingResult.pipe(
          Effect.provideService(OrchestrationEngineService, engine),
          Effect.orDie,
          Effect.andThen(engine.dispatch(command, options)),
        );
      };
      return Object.assign(Object.create(engine) as typeof engine, { dispatch });
    }),
  ).pipe(Layer.provide(OrchestrationEngineLive));

const server = (fake: FakeProvider, database = ":memory:") =>
  Layer.mergeAll(AgentCompletionReactor.layer, ProviderRuntimeIngestionLive).pipe(
    Layer.provide(
      Layer.mock(CheckpointStore.CheckpointStore)({ isGitRepository: () => Effect.succeed(false) }),
    ),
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
    Layer.provideMerge(Layer.effect(RemoteAgentStore, makeMemoryRemoteAgentStore)),
    Layer.provideMerge(ServerSettingsService.layerTest({})),
    Layer.provideMerge(engineWith(fake.hooks)),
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
    Layer.provideMerge(makeSqlitePersistenceLive(database)),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-held-results-" })),
    Layer.provideMerge(Layer.succeed(ServerActivation, Effect.void)),
    Layer.provideMerge(NodeServices.layer),
  );

const send = (threadId: ThreadId, id: string, source?: OrchestrationAgentMessageSource) =>
  Effect.gen(function* () {
    yield* (yield* OrchestrationEngineService).dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make(nextId("send")),
      threadId,
      message: {
        messageId: MessageId.make(id),
        role: "user",
        text: `text of ${id}`,
        attachments: [],
        ...(source ? { source } : {}),
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: yield* now,
    });
  });

const settle = Effect.gen(function* () {
  const commands = yield* ProviderCommandReactor;
  const completion = yield* AgentCompletionReactor.AgentCompletionReactor;
  const ingestion = yield* ProviderRuntimeIngestionService;
  for (let pass = 0; pass < 6; pass++) {
    for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
    yield* ingestion.drain;
    yield* commands.drain;
    yield* completion.drain;
  }
});

const wait = (seconds: number) =>
  Effect.gen(function* () {
    for (let past = 0; past < seconds; past += 5) {
      yield* TestClock.adjust("5 seconds");
      yield* settle;
    }
  });

const waitingStart = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ id: string }>`SELECT pending_message_id AS id FROM projection_turns
    WHERE thread_id = ${COORDINATOR} AND turn_id IS NULL AND state = 'pending'`;
});
const session = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ status: string; turn: string | null }>`
    SELECT status, active_turn_id AS turn FROM projection_thread_sessions
    WHERE thread_id = ${COORDINATOR}`;
  return row;
});

const ask = { kind: "agent" as const, threadId: COORDINATOR, replyTo: COORDINATOR };

const startServer = Effect.gen(function* () {
  yield* (yield* ProviderCommandReactor).start();
  yield* (yield* ProviderRuntimeIngestionService).start();
  yield* (yield* AgentCompletionReactor.AgentCompletionReactor).start();
});

/** A coordinator that has run one turn, and a worker that is busy with its request. */
const withTeam = <E, R>(
  use: (fake: FakeProvider) => Effect.Effect<void, E, R>,
  database?: string,
) =>
  Effect.gen(function* () {
    const fake = yield* makeProvider;
    yield* Effect.gen(function* () {
      yield* startServer;
      const engine = yield* OrchestrationEngineService;
      const createdAt = yield* now;
      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make(nextId("project")),
        projectId: PROJECT,
        title: "Project",
        workspaceRoot: "/synthetic/project",
        createdAt,
      });
      for (const threadId of [COORDINATOR, WORKER]) {
        yield* engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make(nextId("create")),
          threadId,
          projectId: PROJECT,
          title: threadId,
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt,
          ...(threadId === WORKER ? { createdByThreadId: COORDINATOR } : {}),
        });
        if (threadId === COORDINATOR)
          yield* engine.dispatch({
            type: "project.meta.update",
            commandId: CommandId.make(nextId("coordinator")),
            projectId: PROJECT,
            assistant: { coordinatorThreadId: COORDINATOR },
          });
      }
      yield* send(COORDINATOR, "plan");
      yield* settle;
      yield* fake.started(COORDINATOR);
      yield* settle;
      yield* send(WORKER, "mcp-agent-message:ask", ask);
      yield* settle;
      yield* fake.started(WORKER);
      yield* settle;
      yield* use(fake);
    }).pipe(Effect.scoped, Effect.provide(server(fake, database)));
  });

const results = (fake: FakeProvider) =>
  fake.sentTo(COORDINATOR).filter(({ text }) => text.includes("The work is done."));

describe("a second message for a turn that is about to run", () => {
  for (const source of ["the user", "an agent"] as const)
    it.effect(`leaves the turn running and holds nothing up (from ${source})`, () =>
      withTeam((fake) =>
        Effect.gen(function* () {
          yield* fake.finish(COORDINATOR, "Planned.");
          yield* settle;
          yield* send(COORDINATOR, "first");
          yield* settle;
          assert.deepInclude(yield* session, { status: "starting", turn: null });
          // The first turn starts to run after the second message has read the thread.
          fake.hooks.preparing = fake.started(COORDINATOR).pipe(
            Effect.andThen(
              Effect.forEach(Array.from({ length: 400 }), () => Effect.yieldNow, {
                discard: true,
              }),
            ),
          );
          yield* send(
            COORDINATOR,
            source === "the user" ? "second" : HANDOFF,
            source === "the user" ? undefined : { kind: "agent", threadId: WORKER },
          );
          yield* settle;
          const [first, second] = fake.sentTo(COORDINATOR).slice(-2);
          assert.strictEqual(first?.turnId, second?.turnId);
          assert.deepInclude(yield* session, { status: "running", turn: first!.turnId });
          assert.deepStrictEqual(yield* waitingStart, []);
          yield* fake.finish(COORDINATOR, "Both read.");
          yield* settle;
          assert.deepInclude(yield* session, { status: "ready", turn: null });
          const sql = yield* SqlClient.SqlClient;
          assert.deepStrictEqual(
            yield* sql`SELECT message_id FROM waiting_turn_starts
            WHERE thread_id = ${COORDINATOR}`,
            [],
          );
          yield* fake.finish(WORKER, "The work is done.");
          yield* settle;
          assert.lengthOf(results(fake), 1);
        }),
      ),
    );
});

const PEER = ThreadId.make("peer");
const createPeer = Effect.gen(function* () {
  yield* (yield* OrchestrationEngineService).dispatch({
    type: "thread.create",
    commandId: CommandId.make(nextId("create")),
    threadId: PEER,
    projectId: PROJECT,
    title: PEER,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: yield* now,
    createdByThreadId: COORDINATOR,
  });
});

describe("a worker's result in a quiet Project", () => {
  it.effect("starts by itself, once, after a message joined the turn before it", () =>
    withTeam((fake) =>
      Effect.gen(function* () {
        yield* send(COORDINATOR, HANDOFF, { kind: "agent", threadId: WORKER });
        yield* settle;
        yield* fake.finish(COORDINATOR, "Planned.");
        yield* settle;
        assert.deepInclude(yield* session, { status: "ready", turn: null });
        yield* fake.finish(WORKER, "The work is done.");
        yield* settle;
        assert.lengthOf(results(fake), 1);
        yield* fake.started(COORDINATOR);
        yield* fake.finish(COORDINATOR, "Read.");
        yield* settle;
        yield* wait(300);
        assert.lengthOf(results(fake), 1);
      }),
    ),
  );

  const leaveStart = (id: string, accepted: string | null | undefined) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const at = yield* now;
      yield* sql`INSERT INTO projection_turns
          (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
        VALUES (${COORDINATOR}, NULL, ${id}, 'pending', ${at}, '[]')`;
      if (accepted === undefined) return;
      yield* sql`INSERT INTO waiting_turn_starts
          (thread_id, message_id, sequence, position, last_sequence, accepted_at, accepted_turn)
        VALUES (${COORDINATOR}, ${id}, 1, 1, 1, ${at}, ${accepted})`;
    });

  for (const [what, id, accepted, starts] of [
    ["an ordinary message left its start behind", "left", undefined, true],
    ["another result left its start behind", "cp-push:other:one", undefined, true],
    ["the provider took another result and ran nothing", "cp-push:other:one", "gone", true],
    ["another result is still on its way to the provider", "cp-push:other:one", null, false],
  ] as const)
    it.effect(`${starts ? "starts by itself, once," : "waits"} when ${what}`, () =>
      withTeam((fake) =>
        Effect.gen(function* () {
          yield* fake.finish(COORDINATOR, "Planned.");
          yield* settle;
          yield* leaveStart(id, accepted);
          yield* fake.finish(WORKER, "The work is done.");
          yield* settle;
          yield* wait(60);
          assert.lengthOf(results(fake), 0);
          yield* wait(90);
          assert.lengthOf(results(fake), starts ? 1 : 0);
          if (!starts) {
            yield* wait(600);
            assert.lengthOf(results(fake), 0);
            assert.deepStrictEqual(yield* waitingStart, [{ id }]);
            return;
          }
          yield* fake.started(COORDINATOR);
          yield* fake.finish(COORDINATOR, "Read.");
          yield* settle;
          yield* wait(300);
          assert.lengthOf(results(fake), 1);
        }),
      ),
    );

  it.effect("keeps the start of a message that was requested again since", () =>
    withTeam((fake) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* leaveStart("again", null);
        const { turnId } = fake.sentTo(COORDINATOR)[0]!;
        const accepted = (sequence: number) =>
          markAccepted(sql, { threadId: COORDINATOR, messageId: "again", sequence }, turnId, true);
        yield* accepted(0);
        assert.deepStrictEqual(yield* waitingStart, [{ id: "again" }]);
        yield* accepted(1);
        assert.deepStrictEqual(yield* waitingStart, []);
      }),
    ),
  );

  it.effect("says once in the log that it waits", () => {
    const lines: string[] = [];
    return withTeam((fake) =>
      Effect.gen(function* () {
        yield* fake.finish(COORDINATOR, "Planned.");
        yield* settle;
        yield* leaveStart("left", undefined);
        yield* fake.finish(WORKER, "The work is done.");
        yield* settle;
        yield* wait(150);
        assert.lengthOf(results(fake), 1);
        assert.lengthOf(
          lines.filter((line) => line.includes("agent delivery waits behind another start")),
          1,
        );
      }),
    ).pipe(
      Effect.provide(
        Logger.layer([Logger.make(({ message }) => void lines.push(String(message)))]),
      ),
    );
  });

  it.effect("forgets a result that no longer waits", () => {
    const lines: string[] = [];
    return withTeam((fake) =>
      Effect.gen(function* () {
        yield* fake.finish(COORDINATOR, "Planned.");
        yield* settle;
        yield* leaveStart("left", undefined);
        yield* fake.finish(WORKER, "The work is done.");
        yield* settle;
        // Taken out of the list and put back, it counts as newly held.
        const sql = yield* SqlClient.SqlClient;
        const setStart = (id: string, to: string) =>
          sql`UPDATE projection_thread_messages SET message_id = ${to} WHERE message_id = ${id}`;
        const push = "cp-push:worker:mcp-agent-message:ask";
        yield* setStart(push, "elsewhere");
        yield* wait(10);
        yield* setStart("elsewhere", push);
        yield* send(WORKER, "mcp-agent-message:next", ask);
        yield* settle;
        yield* fake.started(WORKER);
        yield* fake.finish(WORKER, "More is done.");
        yield* settle;
        assert.lengthOf(
          lines.filter(
            (line) => line.includes("waits behind another start") && line.includes(`"${push}"`),
          ),
          2,
        );
      }),
    ).pipe(
      Effect.provide(
        Logger.layer([Logger.make(({ message }) => void lines.push(JSON.stringify(message)))]),
      ),
    );
  });

  it.effect("starts by itself, once, after the server restarted while it waited", () =>
    Effect.gen(function* () {
      const database = yield* (yield* FileSystem.FileSystem).makeTempFileScoped({
        prefix: "cp-held-results-",
        suffix: ".sqlite",
      });
      yield* withTeam(
        (fake) =>
          Effect.gen(function* () {
            yield* fake.finish(COORDINATOR, "Planned.");
            yield* settle;
            yield* leaveStart("left", undefined);
            yield* fake.finish(WORKER, "The work is done.");
            yield* settle;
            yield* wait(30);
            assert.lengthOf(results(fake), 0);
          }),
        database,
      );
      const fake = yield* makeProvider;
      yield* Effect.gen(function* () {
        yield* startServer;
        yield* settle;
        yield* wait(150);
        assert.lengthOf(results(fake), 1);
        yield* fake.started(COORDINATOR);
        yield* fake.finish(COORDINATOR, "Read.");
        yield* settle;
        yield* wait(300);
        assert.lengthOf(results(fake), 1);
      }).pipe(Effect.scoped, Effect.provide(server(fake, database)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("does not lose a result whose start an older release left without a record", () =>
    withTeam((fake) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* fake.finish(COORDINATOR, "Planned.");
        yield* settle;
        yield* fake.finish(WORKER, "The work is done.");
        yield* settle;
        // Another agent has an unfinished request too. Only the next start may judge that one.
        yield* createPeer;
        yield* send(PEER, "mcp-agent-message:unrelated", ask);
        yield* settle;
        // The older release ended before its provider took the result.
        for (const threadId of [COORDINATOR, PEER]) fake.forget(threadId);
        yield* sql`DELETE FROM waiting_turn_starts`;
        yield* sql`UPDATE projection_thread_sessions SET status = 'ready', active_turn_id = NULL
          WHERE thread_id IN (${COORDINATOR}, ${PEER})`;
        yield* send(WORKER, "mcp-agent-message:next", ask);
        yield* settle;
        yield* fake.started(WORKER);
        yield* fake.finish(WORKER, "More is done.");
        yield* settle;
        yield* wait(60);
        assert.lengthOf(results(fake), 0);
        yield* wait(90);
        assert.lengthOf(results(fake), 1);
        yield* fake.started(COORDINATOR);
        yield* fake.finish(COORDINATOR, "Read.");
        yield* settle;
        yield* wait(150);
        assert.lengthOf(results(fake), 1);
        const more = fake.sentTo(COORDINATOR).filter(({ text }) => text.includes("More is done."));
        assert.lengthOf(more, 1);
        assert.deepStrictEqual(
          yield* sql`SELECT kind FROM projection_thread_activities
            WHERE thread_id = ${PEER} AND kind = 'provider.turn.start.failed'`,
          [],
        );
      }),
    ),
  );

  it.effect("reports a result that its provider took without a turn before another passes it", () =>
    Effect.gen(function* () {
      const database = yield* (yield* FileSystem.FileSystem).makeTempFileScoped({
        prefix: "cp-held-results-",
        suffix: ".sqlite",
      });
      const reports = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql`SELECT json_extract(payload_json, '$.requestId') AS request,
            json_extract(payload_json, '$.resultDelivery') AS delivery
          FROM projection_thread_activities
          WHERE thread_id = ${COORDINATOR} AND kind = 'provider.turn.start.failed'`;
      });
      const once = [{ request: "cp-push:worker:mcp-agent-message:ask", delivery: "uncertain" }];
      yield* withTeam(
        (fake) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* fake.finish(COORDINATOR, "Planned.");
            yield* settle;
            yield* fake.finish(WORKER, "The work is done.");
            yield* settle;
            assert.lengthOf(results(fake), 1);
            fake.forget(COORDINATOR);
            yield* sql`UPDATE projection_thread_sessions SET status = 'ready', active_turn_id = NULL
              WHERE thread_id = ${COORDINATOR}`;
            yield* send(WORKER, "mcp-agent-message:next", ask);
            yield* settle;
            yield* fake.started(WORKER);
            yield* fake.finish(WORKER, "More is done.");
            yield* settle;
            yield* wait(60);
            assert.deepStrictEqual(yield* reports, []);
            assert.lengthOf(fake.sentTo(COORDINATOR), 0);
            yield* wait(90);
            assert.deepStrictEqual(yield* reports, once);
            // Only the other result goes out. The first may have arrived.
            const sent = fake.sentTo(COORDINATOR);
            assert.lengthOf(sent, 1);
            assert.include(sent[0]!.text, "More is done.");
            yield* fake.started(COORDINATOR);
            yield* fake.finish(COORDINATOR, "Read.");
            yield* settle;
          }),
        database,
      );
      const fake = yield* makeProvider;
      yield* Effect.gen(function* () {
        yield* AgentCompletionReactor.recoverUnadoptedAsks(new Set());
        yield* startServer;
        yield* settle;
        yield* wait(150);
        assert.deepStrictEqual(yield* reports, once);
        assert.lengthOf(fake.sentTo(COORDINATOR), 0);
      }).pipe(Effect.scoped, Effect.provide(server(fake, database)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("lets a message go first that the user writes just before it starts", () =>
    withTeam((fake) =>
      Effect.gen(function* () {
        yield* fake.finish(COORDINATOR, "Planned.");
        yield* settle;
        fake.hooks.startingResult = send(COORDINATOR, "from the user");
        yield* fake.finish(WORKER, "The work is done.");
        yield* settle;
        assert.isUndefined(fake.hooks.startingResult);
        assert.deepStrictEqual(
          fake.sentTo(COORDINATOR).map(({ text }) => text),
          ["text of plan", "text of from the user"],
        );
        yield* fake.started(COORDINATOR);
        yield* fake.finish(COORDINATOR, "Answered.");
        yield* settle;
        yield* wait(10);
        assert.lengthOf(results(fake), 1);
        const sql = yield* SqlClient.SqlClient;
        yield* fake.started(COORDINATOR);
        yield* settle;
        assert.deepStrictEqual(
          yield* sql`SELECT pending_message_id AS id FROM projection_turns
            WHERE thread_id = ${COORDINATOR} ORDER BY row_id`,
          ["plan", "from the user", "cp-push:worker:mcp-agent-message:ask"].map((id) => ({ id })),
        );
      }),
    ),
  );

  it.effect("leaves a message the user stopped alone, and starts once after it", () =>
    withTeam((fake) =>
      Effect.gen(function* () {
        yield* send(COORDINATOR, HANDOFF, { kind: "agent", threadId: WORKER });
        yield* settle;
        yield* (yield* OrchestrationEngineService).dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make(nextId("stop")),
          threadId: COORDINATOR,
          createdAt: yield* now,
        });
        yield* settle;
        yield* fake.finish(COORDINATOR);
        yield* settle;
        const before = fake.sentTo(COORDINATOR).length;
        yield* fake.finish(WORKER, "The work is done.");
        yield* settle;
        yield* wait(300);
        assert.lengthOf(results(fake), 1);
        assert.strictEqual(fake.sentTo(COORDINATOR).length - before, 1);
      }),
    ),
  );
});

describe("a request that joins the running turn of its agent", () => {
  const told = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: string; threadId: string; text: string }>`
      SELECT message_id AS id, thread_id AS "threadId", text FROM projection_thread_messages
      WHERE message_id GLOB 'cp-push:worker:*' ORDER BY rowid`;
    return rows.map(({ id, threadId, text }) => ({
      to: threadId,
      request: id.slice("cp-push:worker:".length),
      done: text.includes("): finished") && text.includes("The work is done."),
    }));
  });
  const temporaryDatabase = Effect.flatMap(FileSystem.FileSystem, (files) =>
    files.makeTempFileScoped({ prefix: "cp-held-results-", suffix: ".sqlite" }),
  );
  /** The next start of the server, with what it does about unfinished requests. */
  const afterRestart = <E, R>(database: string, use: Effect.Effect<void, E, R>) =>
    Effect.gen(function* () {
      const fake = yield* makeProvider;
      yield* Effect.gen(function* () {
        yield* AgentCompletionReactor.recoverUnadoptedAsks(new Set());
        yield* startServer;
        yield* settle;
        yield* wait(150);
        yield* use;
      }).pipe(Effect.scoped, Effect.provide(server(fake, database)));
    });
  const own = { to: COORDINATOR, request: "mcp-agent-message:ask", done: true };

  it.effect(
    "shares one result with the first request of the same sender, also after a restart",
    () =>
      Effect.gen(function* () {
        const database = yield* temporaryDatabase;
        yield* withTeam(
          (fake) =>
            Effect.gen(function* () {
              yield* fake.finish(COORDINATOR, "Planned.");
              yield* send(WORKER, "mcp-agent-message:second", ask);
              yield* settle;
              yield* fake.finish(WORKER, "The work is done.");
              yield* settle;
              assert.deepStrictEqual(yield* told, [own]);
            }),
          database,
        );
        yield* afterRestart(
          database,
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* told, [own]);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("owes another sender a result of its own, once", () =>
    Effect.gen(function* () {
      const database = yield* temporaryDatabase;
      // It goes to the coordinator, because the other sender does not manage this agent.
      const both = [own, { to: COORDINATOR, request: "mcp-agent-message:second", done: true }];
      yield* withTeam(
        (fake) =>
          Effect.gen(function* () {
            yield* createPeer;
            yield* fake.finish(COORDINATOR, "Planned.");
            yield* send(WORKER, "mcp-agent-message:second", {
              kind: "agent",
              threadId: PEER,
              replyTo: PEER,
            });
            yield* settle;
            yield* fake.finish(WORKER, "The work is done.");
            yield* settle;
            assert.sameDeepMembers(yield* told, both);
          }),
        database,
      );
      yield* afterRestart(
        database,
        Effect.gen(function* () {
          assert.sameDeepMembers(yield* told, both);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  for (const sender of [COORDINATOR, PEER])
    it.effect(
      `is not called failed to start when a restart cuts off the turn (from ${sender})`,
      () =>
        Effect.gen(function* () {
          const database = yield* temporaryDatabase;
          yield* withTeam(
            () =>
              Effect.gen(function* () {
                if (sender === PEER) yield* createPeer;
                yield* send(WORKER, "mcp-agent-message:second", {
                  ...ask,
                  threadId: sender,
                  replyTo: sender,
                });
                yield* settle;
                const createdAt = yield* now;
                yield* (yield* OrchestrationEngineService).dispatch({
                  type: "thread.session.set",
                  commandId: CommandId.make(nextId("cut-off")),
                  threadId: WORKER,
                  session: {
                    threadId: WORKER,
                    status: "ready",
                    providerName: provider,
                    providerInstanceId,
                    runtimeMode: "full-access",
                    activeTurnId: null,
                    lastError: null,
                    updatedAt: createdAt,
                  },
                  createdAt,
                });
              }),
            database,
          );
          yield* afterRestart(
            database,
            Effect.gen(function* () {
              const cutOff = { ...own, done: false };
              assert.deepStrictEqual(
                yield* told,
                sender === COORDINATOR
                  ? [cutOff]
                  : [cutOff, { ...cutOff, request: "mcp-agent-message:second" }],
              );
              const sql = yield* SqlClient.SqlClient;
              assert.lengthOf(
                yield* sql`SELECT 1 FROM projection_thread_activities
              WHERE kind = 'provider.turn.start.failed'`,
                0,
              );
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
});
