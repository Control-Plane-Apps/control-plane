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
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { ClaudeAdapterLiveOptions } from "../src/provider/Layers/ClaudeAdapter.ts";
import {
  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  SYNTHETIC_CLAUDE_STANDARD_MODEL,
} from "../src/provider/ClaudeModelCatalog.testFixtures.ts";
import {
  makeOrchestrationIntegrationHarness,
  type OrchestrationIntegrationHarness,
} from "./OrchestrationEngineHarness.integration.ts";

/**
 * A second message that names a model while the first one starts or runs, through
 * the real reactor, ProviderService and Claude adapter. Only the SDK is a stand-in.
 *
 * The first message names no model, so the reactor remembers no choice for the
 * thread. That is its state for every thread after a server restart.
 */
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const MODEL = SYNTHETIC_CLAUDE_STANDARD_MODEL;
const selection: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: MODEL,
};
const otherEffort: ModelSelection = { ...selection, options: [{ id: "effort", value: "max" }] };
const otherModel: ModelSelection = { ...selection, model: SYNTHETIC_CLAUDE_CAPABLE_MODEL };
const AT = "2026-05-01T00:00:00.000Z";
type CreateQuery = NonNullable<ClaudeAdapterLiveOptions["createQuery"]>;

/** One Claude process. `gate` holds the next permission-mode request a send makes. */
class StandIn {
  readonly input: Parameters<CreateQuery>[0];
  readonly prompts: Array<SDKUserMessage> = [];
  readonly sessionId: string;
  readonly output: Array<SDKMessage> = [];
  wake: (() => void) | undefined;
  closed = false;
  modeCalls = 0;
  gate: Promise<void> | undefined;

  constructor(input: Parameters<CreateQuery>[0]) {
    this.input = input;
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

  end(turnId: string) {
    this.emit({
      type: "assistant",
      uuid: `answer-${turnId}`,
      parent_tool_use_id: null,
      message: { id: `answer-${turnId}`, model: MODEL, content: [{ type: "text", text: "ok" }] },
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
      getContextUsage: async () => ({ model: MODEL }),
      setModel: async () => {},
      setPermissionMode: async () => {
        self.modeCalls++;
        await self.gate;
      },
      setMaxThinkingTokens: async () => {},
      close: () => {
        self.closed = true;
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
    for (let left = 1_000; left > 0; left--) {
      if (done()) return;
      yield* Effect.sleep(10);
    }
    return yield* Effect.die(new Error(`Timed out waiting for ${what}`));
  });

const scenario = <A, E>(
  use: (world: {
    readonly harness: OrchestrationIntegrationHarness;
    readonly processes: Array<StandIn>;
    /** Runs for each new process before the adapter gets it. */
    readonly onProcess: (run: (process: StandIn) => void) => void;
    /** Without a choice it is an agent message. Clients name the model every time. */
    readonly send: (id: string, choice?: ModelSelection) => Effect.Effect<void>;
    /** Every row of the turn table, oldest first. */
    readonly turns: () => Array<{ message: string | null; turn: string | null; state: string }>;
    readonly failures: () => Array<{ message: string }>;
    readonly status: () => string;
  }) => Effect.Effect<A, E>,
) => {
  const processes: Array<StandIn> = [];
  let started: (process: StandIn) => void = () => {};
  return Effect.acquireUseRelease(
    makeOrchestrationIntegrationHarness({
      provider: CLAUDE,
      claudeQuery: (input) => {
        const process = new StandIn(input);
        processes.push(process);
        started(process);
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
        yield* harness.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("thread"),
          threadId: THREAD_ID,
          projectId: PROJECT_ID,
          title: "Thread",
          modelSelection: selection,
          interactionMode: "default",
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt: AT,
        });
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
          onProcess: (run) => void (started = run),
          send: (id, choice) =>
            // Clients save the choice on the thread before they send.
            (choice
              ? harness.engine.dispatch({
                  type: "thread.meta.update",
                  commandId: CommandId.make(`choice-${id}`),
                  threadId: THREAD_ID,
                  modelSelection: choice,
                })
              : Effect.void
            ).pipe(
              Effect.andThen(
                harness.engine.dispatch({
                  type: "thread.turn.start",
                  commandId: CommandId.make(`start-${id}`),
                  threadId: THREAD_ID,
                  message: {
                    messageId: MessageId.make(id),
                    role: "user",
                    text: id,
                    attachments: [],
                    ...(choice
                      ? {}
                      : {
                          source: {
                            kind: "agent" as const,
                            threadId: ThreadId.make("sender"),
                            threadTitle: "Sender",
                          },
                        }),
                  },
                  ...(choice ? { modelSelection: choice } : {}),
                  interactionMode: "default",
                  runtimeMode: "full-access",
                  createdAt: AT,
                }),
              ),
              Effect.asVoid,
              Effect.orDie,
            ),
          turns: () =>
            read(
              "SELECT pending_message_id AS message, turn_id AS turn, state FROM projection_turns ORDER BY rowid",
            ),
          failures: () =>
            read(
              `SELECT json_extract(payload_json,'$.requestId') AS message
              FROM projection_thread_activities WHERE kind='provider.turn.start.failed' ORDER BY rowid`,
            ),
          status: () =>
            read<{ status: string }>("SELECT status FROM projection_thread_sessions")[0]!.status,
        });
      }),
    (harness) => harness.dispose,
  ).pipe(Effect.provide(NodeServices.layer));
};

type World = Parameters<Parameters<typeof scenario>[0]>[0];

/** Sends the first message and stops while it is starting or once it runs. */
const begin = (world: World, moment: "starting" | "running") =>
  Effect.gen(function* () {
    // Held from the start, so the first send cannot get past its preparation.
    let release = () => {};
    world.onProcess((process) => {
      if (moment === "starting" && world.processes.length === 1) release = process.hold();
    });
    yield* world.send("first");
    if (moment === "starting")
      yield* until("the first send", () => world.processes[0]?.modeCalls === 1);
    else {
      yield* until("the first prompt", () => world.processes[0]?.prompts.length === 1);
      yield* until("the turn to run", () => world.status() === "running");
    }
    return { claude: world.processes[0]!, release };
  });

const endTurn = (world: World, process: StandIn) =>
  Effect.gen(function* () {
    process.end(String(process.prompts[0]!.uuid));
    yield* until("the turn to end", () => world.status() === "ready");
  });

const effortOf = (process: StandIn) => process.input.options.effort;
const modelOf = (process: StandIn) => process.input.options.model;

for (const moment of ["starting", "running"] as const) {
  for (const [name, choice] of [
    ["the same model", selection],
    ["another effort", otherEffort],
    ["another model", otherModel],
  ] as const) {
    it.live(`first turn ${moment}, second message names ${name}: both arrive once`, () =>
      scenario((world) =>
        Effect.gen(function* () {
          const { claude, release } = yield* begin(world, moment);
          yield* world.send("second", choice);
          // Nothing shows that the second message waits behind a held first one.
          if (moment === "starting") yield* Effect.sleep(300);
          release();
          yield* until("the second prompt", () =>
            world.processes.some((process) => process.texts().includes("second")),
          );
          assert.equal(world.processes.length, 1);
          assert.equal(claude.closed, false);
          assert.deepEqual(claude.texts(), ["first", "second"]);
          assert.deepEqual(world.failures(), []);
          assert.notInclude(
            world.turns().map((turn) => turn.state),
            "completed",
          );

          // A real change waits for the turn to end. The next message applies it,
          // even one that names no model.
          yield* endTurn(world, claude);
          yield* world.send("third");
          yield* until("the third prompt", () =>
            world.processes.some((process) => process.texts().includes("third")),
          );
          if (choice === selection) {
            assert.equal(world.processes.length, 1);
            assert.deepEqual(claude.texts(), ["first", "second", "third"]);
          } else {
            assert.equal(world.processes.length, 2);
            const next = world.processes[1]!;
            assert.deepEqual(next.texts(), ["third"]);
            assert.equal(next.input.options.resume, claude.sessionId);
            if (choice === otherEffort) assert.equal(effortOf(next), "max");
            else assert.include(modelOf(next), SYNTHETIC_CLAUDE_CAPABLE_MODEL);
          }
          assert.deepEqual(world.failures(), []);
        }),
      ),
    );
  }
}

it.live("a postponed change is dropped when the next message names the live model", () =>
  scenario((world) =>
    Effect.gen(function* () {
      const { claude } = yield* begin(world, "running");
      yield* world.send("second", otherEffort);
      yield* until("the second prompt", () => claude.prompts.length === 2);
      yield* endTurn(world, claude);
      yield* world.send("third", selection);
      yield* until("the third prompt", () => claude.prompts.length === 3);
      assert.equal(world.processes.length, 1);
      assert.deepEqual(world.failures(), []);
    }),
  ),
);

it.live("a postponed change is dropped when the thread is set back without a message", () =>
  scenario((world) =>
    Effect.gen(function* () {
      const { claude } = yield* begin(world, "running");
      yield* world.send("second", otherEffort);
      yield* until("the second prompt", () => claude.prompts.length === 2);
      yield* world.harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("set-back"),
        threadId: THREAD_ID,
        modelSelection: selection,
      });
      yield* endTurn(world, claude);
      yield* world.send("third");
      yield* until("the third prompt", () =>
        world.processes.some((process) => process.texts().includes("third")),
      );
      assert.equal(world.processes.length, 1);
    }),
  ),
);

it.live("a refused message leaves the running turn alone, and so does the next change", () =>
  scenario((world) =>
    Effect.gen(function* () {
      const { claude } = yield* begin(world, "running");
      yield* world.send("second", { ...selection, instanceId: ProviderInstanceId.make("missing") });
      yield* until("the refusal", () => world.failures().length === 1);
      assert.equal(world.status(), "error");
      yield* world.send("third", otherEffort);
      yield* until("the third prompt", () =>
        world.processes.some((process) => process.texts().includes("third")),
      );
      assert.equal(world.processes.length, 1);
      assert.equal(claude.closed, false);
      assert.deepEqual(claude.texts(), ["first", "third"]);
      assert.deepEqual(world.failures(), [{ message: "second" }]);

      yield* endTurn(world, claude);
      yield* world.send("fourth");
      yield* until("the fourth prompt", () => world.processes[1]?.prompts.length === 1);
      assert.equal(effortOf(world.processes[1]!), "max");
    }),
  ),
);

// The thread shows "error" or "ready" here, although a message is still on its way.
for (const before of [
  "the first turn is starting",
  "a message is held as its turn ends",
] as const) {
  it.live(`a change waits while ${before}`, () =>
    scenario((world) =>
      Effect.gen(function* () {
        const starting = before === "the first turn is starting";
        const { claude, release } = yield* begin(world, starting ? "starting" : "running");
        let letGo = release;
        if (starting) {
          yield* world.send("second", {
            ...selection,
            instanceId: ProviderInstanceId.make("missing"),
          });
          yield* until("the refusal", () => world.failures().length === 1);
        } else {
          const calls = claude.modeCalls;
          letGo = claude.hold();
          yield* world.send("second", selection);
          yield* until("the second send", () => claude.modeCalls > calls);
          yield* endTurn(world, claude);
        }
        yield* world.send("third", otherEffort);
        // Nothing shows that the third message waits behind a held one.
        yield* Effect.sleep(300);
        letGo();
        yield* until("the third prompt", () =>
          world.processes.some((process) => process.texts().includes("third")),
        );
        assert.equal(world.processes.length, 1);
        assert.equal(claude.closed, false);
        // Only the message for the missing instance is refused. One whose turn ends
        // while it is prepared is sent, and nothing is sent twice or out of order.
        assert.deepEqual(
          claude.texts(),
          starting ? ["first", "third"] : ["first", "second", "third"],
        );
        assert.deepEqual(world.failures(), starting ? [{ message: "second" }] : []);
      }),
    ),
  );
}

for (const [name, choice] of [
  ["the same model", selection],
  ["another effort", otherEffort],
  ["another model", otherModel],
] as const) {
  it.live(`idle session, a message names ${name}`, () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { claude } = yield* begin(world, "running");
        yield* endTurn(world, claude);
        yield* world.send("second", choice);
        yield* until("the second prompt", () =>
          world.processes.some((process) => process.texts().includes("second")),
        );
        const last = world.processes.at(-1)!;
        assert.equal(world.processes.length, choice === selection ? 1 : 2);
        if (choice === otherEffort) assert.equal(effortOf(last), "max");
        if (choice === otherModel) assert.include(modelOf(last), SYNTHETIC_CLAUDE_CAPABLE_MODEL);
        assert.deepEqual(
          world.processes.flatMap((process) => process.texts()),
          ["first", "second"],
        );
        assert.deepEqual(world.failures(), []);
      }),
    ),
  );
}
