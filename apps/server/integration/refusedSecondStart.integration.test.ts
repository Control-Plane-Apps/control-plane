// @effect-diagnostics nodeBuiltinImport:off
import * as NodeSqlite from "node:sqlite";

import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@cp/contracts";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { agentStopId } from "../src/orchestration/agentProtocol.ts";
import { makeAgentPushQueries } from "../src/orchestration/agentPushes.ts";
import { OrchestrationEngineLive } from "../src/orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../src/orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../src/orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../src/orchestration/Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "../src/orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../src/orchestration/ThreadPlanProgress.ts";
import { recoverWaitingStarts } from "../src/orchestration/waitingStarts.ts";
import { ServerConfig } from "../src/config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../src/persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../src/persistence/Layers/OrchestrationEventStore.ts";
import { ProjectionThreadMessageRepositoryLive } from "../src/persistence/Layers/ProjectionThreadMessages.ts";
import { makeSqlitePersistenceLive } from "../src/persistence/Layers/Sqlite.ts";
import { ProjectionThreadMessageRepository } from "../src/persistence/Services/ProjectionThreadMessages.ts";
import * as RepositoryIdentityResolver from "../src/project/RepositoryIdentityResolver.ts";
import type { ClaudeAdapterLiveOptions } from "../src/provider/Layers/ClaudeAdapter.ts";
import { SYNTHETIC_CLAUDE_STANDARD_MODEL } from "../src/provider/ClaudeModelCatalog.testFixtures.ts";
import {
  makeOrchestrationIntegrationHarness,
  type OrchestrationIntegrationHarness,
} from "./OrchestrationEngineHarness.integration.ts";

/**
 * Starts for one Claude thread, close together, through the real reactor,
 * ProviderService and Claude adapter. Only the SDK is a stand-in.
 *
 * A message whose turn or session changed before it was sent reaches Claude
 * once, in the order the messages came.
 */
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const SENDER_ID = ThreadId.make("sender");
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const MODEL = SYNTHETIC_CLAUDE_STANDARD_MODEL;
const selection: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: MODEL,
};
const AT = "2026-05-01T00:00:00.000Z";
type CreateQuery = NonNullable<ClaudeAdapterLiveOptions["createQuery"]>;

/** One Claude process. `gate` holds the next permission-mode request a send makes. */
class StandIn {
  readonly prompts: Array<SDKUserMessage> = [];
  readonly sessionId: string;
  readonly output: Array<SDKMessage> = [];
  wake: (() => void) | undefined;
  closed = false;
  modeCalls = 0;
  static newGate: Promise<void> | undefined;
  gate = StandIn.newGate;
  /** Closing the SDK's query rejects the requests that are still open. */
  private readonly closing = Promise.withResolvers<never>();

  constructor(input: Parameters<CreateQuery>[0]) {
    this.sessionId = (input.options.resume ?? input.options.sessionId)!;
    void (async () => {
      for await (const prompt of input.prompt) this.prompts.push(prompt);
    })();
  }

  hold() {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.gate = promise;
    return () => {
      this.gate = undefined;
      resolve();
    };
  }

  emit(message: Record<string, unknown>) {
    this.output.push({ session_id: this.sessionId, ...message } as unknown as SDKMessage);
    this.wake?.();
  }

  end(turnId: string, text = "ok") {
    this.emit({
      type: "assistant",
      uuid: `answer-${turnId}`,
      parent_tool_use_id: null,
      message: { id: `answer-${turnId}`, model: MODEL, content: [{ type: "text", text }] },
    });
    this.emit({
      type: "result",
      subtype: "success",
      is_error: false,
      errors: [],
      uuid: `result-${turnId}`,
      user_message_uuids: [turnId],
    });
  }

  texts() {
    return this.prompts.map((prompt) => {
      const [content] = prompt.message.content as Array<{ text: string }>;
      return content!.text;
    });
  }

  get query(): ReturnType<CreateQuery> {
    // oxlint-disable-next-line typescript/no-this-alias
    const self = this;
    return {
      initializationResult: async () => ({ account: { apiProvider: "firstParty" } }),
      getContextUsage: async () => {
        return { model: MODEL };
      },
      setModel: async () => {},
      setPermissionMode: async () => {
        self.modeCalls++;
        await Promise.race([self.gate, self.closing.promise]);
      },
      setMaxThinkingTokens: async () => {},
      close: () => {
        self.closed = true;
        self.closing.promise.catch(() => {});
        self.closing.reject(new Error("Query closed before response received"));
        self.wake?.();
      },
      async *[Symbol.asyncIterator]() {
        while (!self.closed) {
          const next = self.output.shift();
          if (next) yield next;
          else await new Promise<void>((resolve) => (self.wake = resolve));
        }
      },
    } as unknown as ReturnType<CreateQuery>;
  }
}

const until = (what: string, done: () => boolean) =>
  Effect.gen(function* () {
    for (let left = 500; left > 0; left--) {
      if (done()) return;
      yield* Effect.sleep(10);
    }
    return yield* Effect.die(new Error(`Timed out waiting for ${what}`));
  });

/** "owed" is an agent request whose sender waits for the result. */
type Kind = "user" | "agent" | "assigned" | "mismatched" | "owed";

const scenario = <A, E>(
  use: (world: {
    readonly harness: OrchestrationIntegrationHarness;
    readonly processes: Array<StandIn>;
    readonly send: (id: string, kind: Kind) => Effect.Effect<void>;
    /** Every row of the turn table, oldest first. */
    readonly turns: () => Array<{ message: string | null; turn: string | null; state: string }>;
    /** `flagged` is the refusedBeforeSend mark, the only sign that a resend is safe. */
    readonly failures: () => Array<{ message: string; detail: string; flagged: boolean }>;
    readonly session: () => { status: string; activeTurn: string | null };
  }) => Effect.Effect<A, E>,
  managed = false,
) => {
  const processes: Array<StandIn> = [];
  return Effect.acquireUseRelease(
    makeOrchestrationIntegrationHarness({
      provider: CLAUDE,
      claudeQuery: (input) => {
        const process = new StandIn(input);
        processes.push(process);
        return process.query;
      },
    }),
    (harness) =>
      Effect.gen(function* () {
        yield* harness.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("project"),
          projectId: PROJECT_ID,
          title: "Project",
          workspaceRoot: harness.workspaceDir,
          defaultModelSelection: selection,
          createdAt: AT,
        });
        const createThread = (threadId: ThreadId, createdByThreadId?: ThreadId) =>
          harness.engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create-${threadId}`),
            threadId,
            projectId: PROJECT_ID,
            title: "Thread",
            modelSelection: selection,
            interactionMode: "default",
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: AT,
            ...(createdByThreadId ? { createdByThreadId } : {}),
          });
        if (managed) {
          yield* createThread(SENDER_ID);
          yield* harness.engine.dispatch({
            type: "project.meta.update",
            commandId: CommandId.make("coordinator"),
            projectId: PROJECT_ID,
            assistant: { coordinatorThreadId: SENDER_ID },
          });
        }
        yield* createThread(THREAD_ID, managed ? SENDER_ID : undefined);
        const read = <T>(query: string) => {
          const db = new NodeSqlite.DatabaseSync(harness.dbPath, { readOnly: true });
          try {
            return db.prepare(query).all() as unknown as Array<T>;
          } finally {
            db.close();
          }
        };
        return yield* use({
          harness,
          processes,
          send: (id, kind) =>
            harness.engine
              .dispatch({
                type: "thread.turn.start",
                commandId: CommandId.make(`start-${id}`),
                threadId: THREAD_ID,
                message: {
                  messageId: MessageId.make(id),
                  role: "user",
                  text: id,
                  attachments: [],
                  ...(kind === "user"
                    ? {}
                    : {
                        source: {
                          kind: "agent" as const,
                          threadId: SENDER_ID,
                          threadTitle: "Sender",
                          ...(kind === "owed" ? { replyTo: SENDER_ID } : {}),
                          ...(kind === "assigned" ? { requiredModel: MODEL } : {}),
                          ...(kind === "mismatched" ? { requiredModel: "claude-other" } : {}),
                        },
                      }),
                },
                // Clients name the model with every message, agents do not.
                ...(kind === "user" ? { modelSelection: selection } : {}),
                interactionMode: "default",
                runtimeMode: "full-access",
                createdAt: AT,
              })
              .pipe(Effect.asVoid, Effect.orDie),
          turns: () =>
            read(
              "SELECT pending_message_id AS message, turn_id AS turn, state FROM projection_turns ORDER BY rowid",
            ),
          failures: () =>
            read<{ message: string; detail: string; flagged: number | null }>(
              `SELECT json_extract(payload_json,'$.requestId') AS message,
              json_extract(payload_json,'$.detail') AS detail,
              json_extract(payload_json,'$.refusedBeforeSend') AS flagged
              FROM projection_thread_activities WHERE kind='provider.turn.start.failed' ORDER BY rowid`,
            ).map((row) => ({ ...row, flagged: row.flagged === 1 })),
          session: () =>
            read<{ status: string; activeTurn: string | null }>(
              "SELECT status, active_turn_id AS activeTurn FROM projection_thread_sessions WHERE thread_id = 'thread-1'",
            )[0]!,
        });
      }),
    (harness) => harness.dispose,
  ).pipe(Effect.provide(NodeServices.layer));
};

type World = Parameters<Parameters<typeof scenario>[0]>[0];

/** Runs one quiet turn, so the thread has a live session and a known model. */
const warmUp = (world: World) =>
  Effect.gen(function* () {
    yield* world.send("warm-up", "user");
    yield* until("the first prompt", () => world.processes.at(-1)?.prompts.length === 1);
    const process = world.processes.at(-1)!;
    process.end(String(process.prompts[0]!.uuid));
    yield* until("the first turn to end", () => world.session().status === "ready");
    return process;
  });

const KINDS = ["user", "agent", "assigned"] as const;

/** What Claude reports before each API request of a running turn. */
const requestStatus = (claude: StandIn) =>
  claude.emit({ type: "system", subtype: "status", status: null, uuid: "status" });

/** A thread with one running turn, and a second message held while it prepares. */
const holdSecond = (world: World, kind: Kind, reported = false) =>
  Effect.gen(function* () {
    yield* warmUp(world);
    yield* world.send("first", "user");
    // A managed thread gets a new process with its second message.
    yield* until("the first message", () => world.processes.at(-1)!.texts().includes("first"));
    const claude = world.processes.at(-1)!;
    const prompt = claude.prompts.at(-1)!;
    yield* until("the turn to run", () => world.session().status === "running");
    if (reported) {
      // Claude reports its status before each request, never between two of them.
      requestStatus(claude);
      yield* Effect.sleep(200);
    }
    const { modeCalls } = claude;
    const release = claude.hold();
    yield* world.send("second", kind);
    yield* until("the second send", () => claude.modeCalls > modeCalls);
    return { claude, release, endFirst: () => claude.end(String(prompt.uuid)) };
  });

for (const first of KINDS)
  for (const second of KINDS)
    it.live(`first turn starting: ${first}, then ${second}`, () =>
      scenario((world) =>
        Effect.gen(function* () {
          const claude = yield* warmUp(world);
          const release = claude.hold();
          yield* world.send("first", first);
          yield* until("the first send", () => claude.modeCalls === 2);
          yield* world.send("second", second);
          yield* Effect.sleep(300);
          release();
          yield* until("the second prompt", () => claude.texts().includes("second"));
          yield* Effect.sleep(200);
          assert.deepEqual(claude.texts(), ["warm-up", "first", "second"]);
          assert.deepEqual(world.failures(), []);
          assert.equal(world.processes.length, 1);
        }),
      ),
    );

for (const second of KINDS) {
  it.live(`first turn running: a later ${second} message joins it`, () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { claude, release } = yield* holdSecond(world, second);
        release();
        yield* until("the second prompt", () => claude.prompts.length === 3);
        assert.deepEqual(world.failures(), []);
      }),
    ),
  );

  it.live(`first turn ending while a ${second} message prepares: sent once`, () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { claude, release, endFirst } = yield* holdSecond(world, second);
        endFirst();
        yield* until("the turn to end", () => world.session().status === "ready");
        release();
        yield* until("the second prompt", () => claude.prompts.length === 3);
        yield* until("its turn", () => world.session().status === "running");
        yield* Effect.sleep(300);
        assert.deepEqual(claude.texts(), ["warm-up", "first", "second"]);
        assert.deepEqual(world.failures(), []);
        // It has a turn of its own, not the one that ended.
        assert.equal(world.session().activeTurn, String(claude.prompts[2]!.uuid));
      }),
    ),
  );
}

// Here the refusal can come before the end of the first turn is recorded.
for (const ticks of [0, 4, 16, 64])
  it.live(`first turn just ending, ${ticks} steps in: sent once`, () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { claude, release, endFirst } = yield* holdSecond(world, "user");
        endFirst();
        yield* Effect.promise(async () => {
          for (let step = 0; step < ticks; step++) await Promise.resolve();
        });
        release();
        yield* until("the second prompt", () => claude.prompts.length === 3);
        yield* Effect.sleep(300);
        assert.deepEqual(claude.texts(), ["warm-up", "first", "second"]);
        assert.deepEqual(world.failures(), []);
      }),
    ),
  );

it.live("five messages close together while a turn ends: all sent once, in order", () =>
  scenario((world) =>
    Effect.gen(function* () {
      const { claude, release, endFirst } = yield* holdSecond(world, "user");
      const more = ["third", "fourth", "fifth"];
      for (const [index, id] of more.entries()) yield* world.send(id, KINDS[index]!);
      yield* Effect.sleep(200);
      endFirst();
      yield* until("the turn to end", () => world.session().status === "ready");
      release();
      yield* until("the last prompt", () => claude.texts().includes("fifth"));
      yield* Effect.sleep(300);
      assert.deepEqual(claude.texts(), ["warm-up", "first", "second", ...more]);
      assert.deepEqual(world.failures(), []);
    }),
  ),
);

// Both messages join a turn that is just ending. The first is in time and
// Claude answers it next, in a turn of its own.
it.live("two messages join an ending turn: both are sent", () =>
  scenario((world) =>
    Effect.gen(function* () {
      const claude = yield* warmUp(world);
      yield* world.send("earlier", "user");
      yield* until("the earlier prompt", () => claude.prompts.length === 2);
      yield* until("the turn to run", () => world.session().status === "running");
      yield* world.send("first", "user");
      yield* until("the first prompt", () => claude.prompts.length === 3);
      const release = claude.hold();
      yield* world.send("second", "user");
      yield* until("the second send", () => claude.modeCalls === 4);
      claude.end(String(claude.prompts[1]!.uuid));
      yield* until("the turn to end", () => world.session().status === "ready");
      claude.emit({
        type: "assistant",
        uuid: "answer-first",
        parent_tool_use_id: null,
        message: { id: "answer-first", model: MODEL, content: [{ type: "text", text: "ok" }] },
      });
      yield* until("the next turn", () => world.session().status === "running");
      release();
      yield* until("the second prompt", () => claude.prompts.length === 4);
      yield* Effect.sleep(300);
      assert.deepEqual(claude.texts(), ["warm-up", "earlier", "first", "second"]);
      assert.deepEqual(world.failures(), []);
      assert.equal(world.session().status, "running");
    }),
  ),
);

it.live("a message for another model fails once and leaves the running turn alone", () =>
  scenario((world) =>
    Effect.gen(function* () {
      const claude = yield* warmUp(world);
      yield* world.send("first", "user");
      yield* until("the first prompt", () => claude.prompts.length === 2);
      yield* until("the turn to run", () => world.session().status === "running");
      const running = world.session();
      yield* world.send("second", "mismatched");
      yield* until("the failure", () => world.failures().length === 1);
      yield* Effect.sleep(300);
      assert.deepEqual(world.session(), running);
      assert.include(world.failures()[0], { message: "second", flagged: true });
      assert.equal(world.failures().length, 1);
      assert.deepEqual(claude.texts(), ["warm-up", "first"]);
      claude.end(String(claude.prompts[1]!.uuid));
      yield* until("the turn to end", () => world.session().status === "ready");
      // No waiting row is left behind for the message that failed.
      assert.deepEqual(
        world.turns().map((turn) => turn.state),
        ["completed", "completed"],
      );
    }),
  ),
);

const failureOf = (world: World, id: string) =>
  world.harness.waitForDomainEvent(
    (event) =>
      event.type === "thread.activity-appended" &&
      event.payload.activity.kind === "provider.turn.start.failed" &&
      (event.payload.activity.payload as { requestId?: string }).requestId === id,
    5_000,
  );

/** What the Stop button sends: an interrupt that names the turn on screen. */
const pressStop = (world: World, turn: string) =>
  world.harness.engine
    .dispatch({
      type: "thread.turn.interrupt",
      commandId: CommandId.make("stop"),
      threadId: THREAD_ID,
      turnId: TurnId.make(turn),
      createdAt: AT,
    })
    .pipe(Effect.orDie);

for (const moment of ["while the turn runs", "just after the turn ended"] as const)
  it.live(`the Stop button ${moment} ends every message on its way, not a later one`, () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { claude, release, endFirst } = yield* holdSecond(world, "user");
        yield* world.send("third", "agent");
        const turn = world.session().activeTurn!;
        if (moment === "just after the turn ended") {
          endFirst();
          yield* until("the turn to end", () => world.session().status === "ready");
          release();
        }
        yield* pressStop(world, turn);
        yield* world.send("fourth", "user");
        yield* until("the new session", () => world.processes[1]?.prompts.length === 1);
        if (moment === "while the turn runs") {
          yield* failureOf(world, "second");
          yield* failureOf(world, "third");
          assert.deepEqual(claude.texts(), ["warm-up", "first"]);
          for (const failure of world.failures())
            assert.include(failure.detail, "The agent was stopped before it started");
        }
        // Claude may have taken one just before the Stop, but none moves on or counts twice.
        assert.deepEqual(world.processes[1]!.texts(), ["fourth"]);
        const outcomes = [...claude.texts(), ...world.failures().map(({ message }) => message)];
        assert.equal(new Set(outcomes).size, outcomes.length);
      }),
    ),
  );

it.live("messages waiting while a turn hits the usage limit are each handed over once", () =>
  scenario((world) =>
    Effect.gen(function* () {
      const { claude, release } = yield* holdSecond(world, "user");
      yield* world.send("third", "agent");
      yield* world.send("fourth", "user");
      const limit = "Claude usage limit reached.";
      const hitLimit = (turn: string) => {
        claude.emit({
          type: "assistant",
          uuid: `limit-${turn}`,
          parent_tool_use_id: null,
          error: "rate_limit",
          message: { id: `limit-${turn}`, model: "<synthetic>", content: [] },
        });
        claude.emit({
          type: "result",
          subtype: "success",
          is_error: true,
          terminal_reason: "api_error",
          uuid: `result-${turn}`,
          user_message_uuids: [turn],
        });
      };
      const limits = (count: number) =>
        world.harness.waitForThread(
          THREAD_ID,
          (thread) =>
            thread.activities.filter(
              ({ kind, payload }) =>
                kind === "runtime.error" && JSON.stringify(payload).includes(limit),
            ).length === count,
          5_000,
        );
      hitLimit(String(claude.prompts[1]!.uuid));
      yield* limits(1);
      release();
      yield* until("the last prompt", () => claude.texts().includes("fourth"));
      // The next turn hits it too, and nothing is sent again.
      hitLimit(String(claude.prompts[2]!.uuid));
      yield* limits(2);
      yield* world.harness.drainProviderRuntime;
      assert.deepEqual(claude.texts(), ["warm-up", "first", "second", "third", "fourth"]);
      assert.deepEqual(world.failures(), []);
    }),
  ),
);

/** What the sender of a request is told about it. */
const toldSender = (world: World, id: string) =>
  Effect.gen(function* () {
    const queries = makeAgentPushQueries(yield* SqlClient.SqlClient);
    return yield* queries.readAgentResult({
      agentThreadId: THREAD_ID,
      requestId: MessageId.make(id),
    });
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: world.harness.dbPath, readonly: true })),
    Effect.orDie,
  );

/** Sends a new user message after a Stop and lets Claude answer it. */
const answerNext = (world: World) =>
  Effect.gen(function* () {
    yield* world.send("next", "user");
    yield* until("the prompt", () => world.processes.at(-1)!.texts().includes("next"));
    yield* until("its turn", () => world.session().status === "running");
    const next = world.processes.at(-1)!;
    assert.deepEqual(next.texts(), ["next"]);
    next.end(String(next.prompts[0]!.uuid));
    yield* until("the answer", () => world.session().status === "ready");
  });

for (const moment of ["still running", "just ended"] as const)
  for (const requests of [["second"], ["second", "third"]])
    it.live(`the Stop button with ${requests.length} owed, turn ${moment}: senders are told`, () =>
      scenario(
        (world) =>
          Effect.gen(function* () {
            const { endFirst } = yield* holdSecond(world, "owed");
            for (const id of requests.slice(1)) yield* world.send(id, "owed");
            const turn = world.session().activeTurn!;
            if (moment === "just ended") {
              endFirst();
              yield* until("the turn to end", () => world.session().status === "ready");
            }
            yield* pressStop(world, turn);
            for (const id of requests) yield* failureOf(world, id);
            yield* answerNext(world);
            assert.deepEqual(
              world
                .failures()
                .map(({ message }) => message)
                .toSorted(),
              requests,
            );
            for (const id of requests)
              assert.equal((yield* toldSender(world, id))?.outcome.kind, "failed-to-start");
          }),
        true,
      ),
    );

it.live("a manager's own Stop settles its request without a second report", () =>
  scenario(
    (world) =>
      Effect.gen(function* () {
        const { claude } = yield* holdSecond(world, "owed");
        yield* world.harness.engine
          .dispatch({
            type: "thread.turn.interrupt",
            commandId: CommandId.make(agentStopId(SENDER_ID, THREAD_ID, MessageId.make("second"))),
            threadId: THREAD_ID,
            createdAt: AT,
          })
          .pipe(Effect.orDie);
        yield* answerNext(world);
        assert.equal(claude.texts().at(-1), "first");
        assert.deepEqual(world.failures(), []);
      }),
    true,
  ),
);

/** What the next server does with the messages in a copy of the database, taken now. */
const killAndRecover = (world: World) =>
  Effect.gen(function* () {
    const copy = `${world.harness.rootDir}/killed.sqlite`;
    const db = new NodeSqlite.DatabaseSync(world.harness.dbPath);
    db.prepare("VACUUM INTO ?").run(copy);
    db.close();
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [last] = yield* sql<{
        at: number;
      }>`SELECT MAX(sequence) AS at FROM orchestration_events`;
      yield* recoverWaitingStarts({
        sql,
        engine: yield* OrchestrationEngineService,
        messages: yield* ProjectionThreadMessageRepository,
        tellLinkedManager: () => Effect.succeed(false),
        live: new Set(),
        obsolete: () => Effect.succeed(false),
      });
      return {
        sentAgain: yield* sql`SELECT json_extract(payload_json, '$.messageId') AS message
          FROM orchestration_events
          WHERE event_type = 'thread.turn-start-requested' AND sequence > ${last!.at}`,
        reported:
          yield* sql`SELECT json_extract(payload_json, '$.activity.payload.requestId') AS message
          FROM orchestration_events
          WHERE event_type = 'thread.activity-appended' AND sequence > ${last!.at}`,
        waiting: yield* sql`SELECT message_id AS message FROM waiting_turn_starts`,
      };
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ProjectionThreadMessageRepositoryLive,
          OrchestrationEngineLive.pipe(
            Layer.provide(OrchestrationProjectionSnapshotQueryLive),
            Layer.provide(OrchestrationProjectionPipelineLive),
            Layer.provide(OrchestrationEventStoreLive),
            Layer.provide(OrchestrationCommandReceiptRepositoryLive),
            Layer.provide(RepositoryIdentityResolver.layer),
            Layer.provide(ThreadBackgroundLiveness.layer),
            Layer.provide(ThreadPlanProgress.layer),
          ),
        ).pipe(
          Layer.provideMerge(makeSqlitePersistenceLive(copy)),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "cp-refused-start-" }),
          ),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );
  });

/** A second message that was refused once, held while it is prepared again. */
const holdSecondAgain = (world: World, kind: Kind) =>
  Effect.gen(function* () {
    const { claude, release, endFirst } = yield* holdSecond(world, kind);
    const turn = world.session().activeTurn!;
    endFirst();
    yield* until("the turn to end", () => world.session().status === "ready");
    const { modeCalls } = claude;
    release();
    const releaseAgain = claude.hold();
    yield* until("the second attempt", () => claude.modeCalls > modeCalls);
    assert.deepEqual(claude.texts(), ["warm-up", "first"]);
    return { claude, turn, releaseAgain };
  });

for (const kind of KINDS)
  it.live(
    `a server killed while an earlier refused ${kind} message is prepared again never sends it too`,
    () =>
      scenario((world) =>
        Effect.gen(function* () {
          const { claude, releaseAgain } = yield* holdSecondAgain(world, kind);
          // This server may still send it, so the next one only reports it.
          assert.deepEqual(yield* killAndRecover(world), {
            sentAgain: [],
            reported: [{ message: "second" }],
            waiting: [],
          });
          releaseAgain();
          yield* until("the second prompt", () => claude.prompts.length === 3);
          yield* until("its turn", () => world.session().status === "running");
          assert.deepEqual(claude.texts(), ["warm-up", "first", "second"]);
          assert.deepEqual(world.failures(), []);
        }),
      ),
  );

for (const named of [true, false])
  it.live(
    `a Stop that names ${named ? "the ended turn" : "no turn"} ends a message prepared again for good`,
    () =>
      scenario((world) =>
        Effect.gen(function* () {
          const { turn, releaseAgain } = yield* holdSecondAgain(world, "user");
          yield* world.harness.engine.dispatch({
            type: "thread.turn.interrupt",
            commandId: CommandId.make("stop"),
            threadId: THREAD_ID,
            ...(named ? { turnId: TurnId.make(turn) } : {}),
            createdAt: AT,
          });
          yield* failureOf(world, "second");
          releaseAgain();
          // Neither this server nor the next one has anything left to send.
          assert.deepEqual(yield* killAndRecover(world), {
            sentAgain: [],
            reported: [],
            waiting: [],
          });
          yield* Effect.sleep(300);
          assert.deepEqual(
            world.processes.flatMap((process) => process.texts()),
            ["warm-up", "first"],
          );
          assert.deepEqual(
            world.failures().map(({ message }) => message),
            ["second"],
          );
        }),
      ),
  );

const waitingRow = (world: World, id: string) =>
  world.turns().some((row) => row.message === id && row.turn === null);

// Claude reports its status before each request, which takes the waiting row of
// a message sent into the turn. A retry would then answer nobody.
for (const kind of ["owed", "user", "agent"] as const)
  it.live(`turn ends after the waiting row of a ${kind} message went`, () =>
    scenario(
      (world) =>
        Effect.gen(function* () {
          const { claude, release, endFirst } = yield* holdSecond(world, kind);
          requestStatus(claude);
          yield* until("the row to go", () => !waitingRow(world, "second"));
          endFirst();
          yield* until("the turn to end", () => world.session().status === "ready");
          release();
          if (kind !== "owed") {
            yield* until("the second prompt", () => claude.texts().includes("second"));
            yield* Effect.sleep(300);
            assert.deepEqual(world.failures(), []);
            return;
          }
          yield* failureOf(world, "second");
          yield* Effect.sleep(300);
          assert.notInclude(claude.texts(), "second");
          assert.equal(world.failures().length, 1);
          assert.isTrue(world.failures()[0]!.flagged);
          assert.equal((yield* toldSender(world, "second"))?.outcome.kind, "failed-to-start");
        }),
      true,
    ),
  );

it.live("turn ends while an owed request still waits: its sender gets its own answer", () =>
  scenario(
    (world) =>
      Effect.gen(function* () {
        const { claude, release, endFirst } = yield* holdSecond(world, "owed", true);
        endFirst();
        yield* until("the turn to end", () => world.session().status === "ready");
        assert.isTrue(waitingRow(world, "second"));
        release();
        yield* until("the second prompt", () => claude.texts().includes("second"));
        yield* until("its turn", () => world.session().status === "running");
        claude.end(String(claude.prompts.at(-1)!.uuid));
        yield* until("the answer", () => world.session().status === "ready");
        yield* Effect.sleep(300);
        assert.deepEqual(world.failures(), []);
        assert.equal(world.turns().filter((row) => row.message === "second").length, 1);
        assert.deepInclude(yield* toldSender(world, "second"), {
          outcome: { kind: "finished" },
          text: "ok",
        });
      }),
    true,
  ),
);

it.live("two owed requests wait while a turn ends: both senders are told", () =>
  scenario(
    (world) =>
      Effect.gen(function* () {
        const { claude, release, endFirst } = yield* holdSecond(world, "owed");
        yield* world.send("third", "owed");
        yield* Effect.sleep(200);
        requestStatus(claude);
        yield* until("the row to go", () => !waitingRow(world, "third"));
        endFirst();
        yield* until("the turn to end", () => world.session().status === "ready");
        release();
        for (const id of ["second", "third"]) {
          yield* failureOf(world, id);
          assert.equal((yield* toldSender(world, id))?.outcome.kind, "failed-to-start");
        }
        assert.equal(world.failures().length, 2);
        assert.notInclude(claude.texts(), "second");
        assert.notInclude(claude.texts(), "third");
      }),
    true,
  ),
);

// The first turn took the request's id, so its sender hears from that turn.
it.live("an owed request close behind another start is still sent once", () =>
  scenario(
    (world) =>
      Effect.gen(function* () {
        yield* warmUp(world);
        // The next message gets a new process, which holds it.
        let open = () => {};
        StandIn.newGate = new Promise((resolve) => (open = resolve));
        yield* world.send("first", "user");
        yield* until("the first send", () => world.processes[1]?.modeCalls === 1);
        StandIn.newGate = undefined;
        const claude = world.processes.at(-1)!;
        yield* world.send("second", "owed");
        yield* Effect.sleep(200);
        const release = claude.hold();
        open();
        yield* until("the second send", () => claude.modeCalls === 2);
        yield* until("the turn to run", () => world.session().status === "running");
        claude.end(String(claude.prompts.at(-1)!.uuid));
        yield* until("the turn to end", () => world.session().status === "ready");
        release();
        yield* until("the second prompt", () => claude.texts().includes("second"));
        yield* Effect.sleep(300);
        assert.deepEqual(claude.texts(), ["first", "second"]);
        assert.deepEqual(world.failures(), []);
      }),
    true,
  ),
);

// The refusal of one request must not end the one that still waits.
it.live("two owed requests, one still tracked: one is refused, the other answered", () =>
  scenario(
    (world) =>
      Effect.gen(function* () {
        const { claude, release, endFirst } = yield* holdSecond(world, "owed", true);
        yield* world.send("third", "owed");
        yield* Effect.sleep(200);
        endFirst();
        yield* until("the turn to end", () => world.session().status === "ready");
        const { modeCalls } = claude;
        release();
        const releaseThird = claude.hold();
        yield* failureOf(world, "second");
        yield* until("the third send", () => claude.modeCalls > modeCalls);
        assert.equal(world.session().status, "ready");
        assert.isTrue(waitingRow(world, "third"));
        releaseThird();
        yield* until("the third prompt", () => claude.texts().includes("third"));
        yield* until("its turn", () => world.session().status === "running");
        claude.end(String(claude.prompts.at(-1)!.uuid), "answer to third");
        yield* until("the answer", () => world.session().status === "ready");
        const refusal = (yield* toldSender(world, "second"))?.outcome;
        if (refusal?.kind !== "failed-to-start") assert.fail("the second request was not refused");
        assert.include(refusal.detail, "The turn this request was sent into ended first");
        assert.deepInclude(yield* toldSender(world, "third"), {
          outcome: { kind: "finished" },
          text: "answer to third",
        });
        assert.deepEqual(
          world.failures().map(({ message }) => message),
          ["second"],
        );
        assert.deepEqual(claude.texts(), ["first", "third"]);
      }),
    true,
  ),
);

it.live("another refusal on an idle thread still shows as an error", () =>
  scenario((world) =>
    Effect.gen(function* () {
      const claude = yield* warmUp(world);
      yield* world.send("second", "mismatched");
      yield* failureOf(world, "second");
      assert.equal(world.session().status, "error");
      assert.deepEqual(claude.texts(), ["warm-up"]);
    }),
  ),
);
