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
import { SYNTHETIC_CLAUDE_STANDARD_MODEL } from "../src/provider/ClaudeModelCatalog.testFixtures.ts";
import {
  makeOrchestrationIntegrationHarness,
  type OrchestrationIntegrationHarness,
} from "./OrchestrationEngineHarness.integration.ts";

/**
 * Two starts for one Claude thread, close together, through the real reactor,
 * ProviderService and Claude adapter. Only the SDK is a stand-in.
 *
 * These describe what happens today. A message that is refused before it was
 * sent is saved in its thread and never reaches the agent.
 */
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const MODEL = SYNTHETIC_CLAUDE_STANDARD_MODEL;
const selection: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: MODEL,
};
const AT = "2026-05-01T00:00:00.000Z";
const REFUSED =
  "Claude could not verify the assigned model, session or ownership. No work was sent.";

type CreateQuery = NonNullable<ClaudeAdapterLiveOptions["createQuery"]>;

/** One Claude process. `gate` holds the next permission-mode request a send makes. */
class StandIn {
  readonly prompts: Array<SDKUserMessage> = [];
  readonly sessionId: string;
  readonly output: Array<SDKMessage> = [];
  wake: (() => void) | undefined;
  closed = false;
  modeCalls = 0;
  usageCalls = 0;
  gate: Promise<void> | undefined;

  constructor(readonly input: Parameters<CreateQuery>[0]) {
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
      getContextUsage: async () => {
        self.usageCalls++;
        return { model: MODEL };
      },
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

type Kind = "user" | "agent" | "assigned";

/**
 * The recorded text tells the two apart: a message with a required model gets
 * the wrapped error and the mark, any other one the bare sentence and no mark.
 */
const assertRefused = (
  failures: ReadonlyArray<{ message: string; detail: string; flagged: boolean }>,
  kind: Kind,
) => {
  assert.deepEqual(
    failures.map(({ message, flagged }) => ({ message, flagged })),
    [{ message: "second", flagged: kind === "assigned" }],
  );
  if (kind === "assigned")
    assert.include(failures[0]!.detail, `ProviderService.sendTurn: ${REFUSED}`);
  else assert.equal(failures[0]!.detail, REFUSED);
};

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
                          threadId: ThreadId.make("sender"),
                          threadTitle: "Sender",
                          ...(kind === "assigned" ? { requiredModel: MODEL } : {}),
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
              "SELECT status, active_turn_id AS activeTurn FROM projection_thread_sessions",
            )[0]!,
        });
      }),
    (harness) => harness.dispose,
  ).pipe(Effect.provide(NodeServices.layer));
};

/** Runs one quiet turn, so the thread has a live session and a known model. */
const warmUp = (world: Parameters<Parameters<typeof scenario>[0]>[0]) =>
  Effect.gen(function* () {
    yield* world.send("warm-up", "user");
    yield* until("the first prompt", () => world.processes[0]?.prompts.length === 1);
    const process = world.processes[0]!;
    process.end(String(process.prompts[0]!.uuid));
    yield* until("the first turn to end", () => world.session().status === "ready");
    return process;
  });

for (const first of ["user", "agent", "assigned"] as const)
  for (const second of ["user", "agent", "assigned"] as const) {
    it.live(`first turn starting: ${first}, then ${second}`, () =>
      scenario((world) =>
        Effect.gen(function* () {
          const claude = yield* warmUp(world);
          const release = claude.hold();
          yield* world.send("first", first);
          yield* until("the first send", () => claude.modeCalls === 2);
          const checks = claude.usageCalls;
          yield* world.send("second", second);
          if (second === "assigned")
            yield* until("the second model check", () => claude.usageCalls > checks);
          yield* Effect.sleep(300);
          release();
          yield* until("the first prompt", () => claude.texts().includes("first"));
          const refused = second === "assigned";
          yield* until("the second outcome", () =>
            refused ? world.failures().length === 1 : claude.texts().includes("second"),
          );
          yield* Effect.sleep(200);
          assert.deepEqual(
            claude.texts(),
            refused ? ["warm-up", "first"] : ["warm-up", "first", "second"],
          );
          assert.equal(world.processes.length, 1);
          if (refused) assertRefused(world.failures(), second);
          else assert.deepEqual(world.failures(), []);
          // The second start overwrote the only waiting row, so the first turn
          // never carries its own message. It has the second one, or none if the
          // refusal was recorded before the turn was.
          const running = String(claude.prompts[1]!.uuid);
          const row = world.turns().find((turn) => turn.turn === running)!;
          if (refused) assert.notEqual(row.message, "first");
          else assert.equal(row.message, "second");
          claude.end(running);
          yield* until(
            "the turn to end",
            () => world.turns().find((turn) => turn.turn === running)?.state === "completed",
          );
          yield* Effect.sleep(200);
          // Nothing starts the refused message again, even once the thread is idle.
          assert.equal(claude.texts().includes("second"), !refused);
        }),
      ),
    );
  }

for (const second of ["user", "agent", "assigned"] as const) {
  it.live(`first turn running: a later ${second} message joins it`, () =>
    scenario((world) =>
      Effect.gen(function* () {
        const claude = yield* warmUp(world);
        yield* world.send("first", "user");
        yield* until("the first prompt", () => claude.prompts.length === 2);
        yield* until("the turn to run", () => world.session().status === "running");
        yield* world.send("second", second);
        yield* until("the second prompt", () => claude.prompts.length === 3);
        assert.deepEqual(world.failures(), []);
      }),
    ),
  );

  it.live(`first turn ending while a ${second} message prepares: refused`, () =>
    scenario((world) =>
      Effect.gen(function* () {
        const claude = yield* warmUp(world);
        yield* world.send("first", "user");
        yield* until("the first prompt", () => claude.prompts.length === 2);
        yield* until("the turn to run", () => world.session().status === "running");
        const release = claude.hold();
        yield* world.send("second", second);
        yield* until("the second send", () => claude.modeCalls === 3);
        claude.end(String(claude.prompts[1]!.uuid));
        yield* until("the turn to end", () => world.session().status === "ready");
        release();
        yield* until("the refusal", () => world.failures().length === 1);
        assertRefused(world.failures(), second);
        yield* Effect.sleep(200);
        assert.deepEqual(claude.texts(), ["warm-up", "first"]);
        assert.equal(world.session().status, "error");
      }),
    ),
  );
}

// Both messages join a turn that is just ending. The first is in time and
// Claude answers it next, in a turn of its own. The second is refused, and that
// turn carries its id.
it.live("two messages join an ending turn: the first runs, the second is refused", () =>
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
      yield* until("the refusal", () => world.failures().length === 1);
      assertRefused(world.failures(), "user");
      // Claude is answering the first message, and the thread says it failed.
      assert.include(world.session(), { status: "error", activeTurn: null });
      claude.emit({ type: "result", subtype: "success", is_error: false, errors: [], uuid: "end" });
      yield* until("the next turn to end", () => world.turns().at(-1)?.state === "completed");
      assert.equal(world.turns().at(-1)!.message, "second");
      assert.deepEqual(claude.texts(), ["warm-up", "earlier", "first"]);
    }),
  ),
);

// The reactor remembers a thread's last model choice in memory only. After a
// server restart an agent message starts the session without one, and the next
// user message then looks like a model change and replaces the session.
for (const moment of ["starting", "running"] as const) {
  it.live(`session replaced under a ${moment} first turn by a user message`, () =>
    scenario((world) =>
      Effect.gen(function* () {
        // No warm-up: this is the first start the reactor sees.
        yield* world.send("first", "agent");
        yield* until("the session", () => world.processes.length === 1);
        const old = world.processes[0]!;
        const release = moment === "starting" ? old.hold() : () => {};
        if (moment === "starting") yield* until("the first send", () => old.modeCalls === 1);
        else {
          yield* until("the first prompt", () => old.prompts.length === 1);
          yield* until("the turn to run", () => world.session().status === "running");
        }
        yield* world.send("second", "user");
        yield* until("the replacement", () => world.processes.length === 2);
        release();
        const next = world.processes[1]!;
        yield* until("the second prompt", () => next.prompts.length === 1);
        yield* Effect.sleep(300);
        assert.equal(old.closed, true);
        assert.deepEqual(next.texts(), ["second"]);
        const lost = moment === "starting";
        // While it starts, the first message is the one refused. Once it runs,
        // its process is closed mid-turn and the turn is recorded as completed.
        assert.deepEqual(old.texts(), lost ? [] : ["first"]);
        assert.deepEqual(
          world.failures(),
          lost ? [{ message: "first", detail: REFUSED, flagged: false }] : [],
        );
        if (!lost) assert.include(world.turns()[0], { message: "first", state: "completed" });
      }),
    ),
  );
}
