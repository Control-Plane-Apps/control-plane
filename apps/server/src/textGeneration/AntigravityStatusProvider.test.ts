import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSetupError } from "@cp/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as AcpSchema from "effect-acp/schema";
import { expect } from "vite-plus/test";

import { makeAntigravityStatusProvider } from "./AntigravityStatusProvider.ts";
import type { AntigravityTextGenerationOptions } from "./AntigravityTextGeneration.ts";

type Options = AntigravityTextGenerationOptions;
type Runtime = Effect.Success<ReturnType<Options["makeRuntime"]>>;
type Update = AcpSchema.SessionNotification["update"];

const sessionIdOf = (n: number) => `047c62f6-607b-44db-bfbe-${String(n).padStart(12, "0")}`;
const input = (model = "fast") => ({
  modelSelection: { instanceId: ProviderInstanceId.make("antigravity"), model },
  prompt: "",
  instructions: "INSTRUCTIONS",
});

const makeFixture = Effect.fnUntraced(function* (
  reply: (context: {
    readonly text: string;
    readonly cwd: string;
    readonly emit: (update: Update) => Effect.Effect<void>;
    readonly permission: Effect.Effect<unknown>;
  }) => Effect.Effect<string> = ({ text }) => Effect.succeed(`reply to ${text.split("\n").at(-3)}`),
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "cp-antigravity-status-" });
  const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
  yield* fs.makeDirectory(conversations, { recursive: true });
  yield* fs.writeFileString(path.join(conversations, "user-session.db"), "keep");
  const state = {
    signedOut: false,
    available: true,
    launches: 0,
    live: 0,
    sessions: 0,
    workspaces: [] as string[],
    prompts: [] as { sessionId: string; text: string }[],
    models: [] as string[],
    cancelled: [] as string[],
    stop: undefined as Effect.Effect<void> | undefined,
  };
  const makeRuntime: Options["makeRuntime"] = (cwd) =>
    Effect.gen(function* () {
      state.launches += 1;
      state.workspaces.push(cwd);
      yield* Effect.acquireRelease(
        Effect.sync(() => void (state.live += 1)),
        () => Effect.sync(() => void (state.live -= 1)),
      );
      let onUpdate: Parameters<Runtime["handleSessionUpdate"]>[0] = () => Effect.void;
      let onPermission: Parameters<Runtime["handleRequestPermission"]>[0] = () =>
        Effect.die("none");
      const create = Effect.gen(function* () {
        const sessionId = sessionIdOf(++state.sessions);
        const base = path.join(conversations, sessionId);
        yield* fs.writeFileString(`${base}.db`, "session").pipe(Effect.orDie);
        yield* fs.writeFileString(`${base}.meta`, `{"cwd":"${cwd}"}`).pipe(Effect.orDie);
        return {
          sessionId,
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "slow",
              options: ["slow", "fast"].map((value) => ({ value, name: value })),
            },
          ],
        } satisfies AcpSchema.NewSessionResponse;
      });
      const ignore = () => Effect.void;
      return {
        start: () =>
          create.pipe(
            Effect.map((sessionSetupResult) => ({
              sessionId: sessionSetupResult.sessionId,
              initializeResult: { protocolVersion: 1 },
              sessionSetupResult,
              modelConfigId: "model",
            })),
          ),
        request: (method, payload) =>
          Effect.gen(function* () {
            const params = payload as {
              sessionId: string;
              value: string;
              prompt: { text: string }[];
            };
            if (method === "session/new") return yield* create;
            if (method === "session/set_config_option") state.models.push(params.value);
            if (method !== "session/prompt") return {};
            const { sessionId } = params;
            const text = params.prompt[0]!.text;
            state.prompts.push({ sessionId, text });
            const emit = (update: Update) => onUpdate({ sessionId, update }).pipe(Effect.orDie);
            const answer = yield* reply({
              text,
              cwd,
              emit,
              permission: onPermission({
                sessionId,
                toolCall: { toolCallId: "one", title: "Read" },
                options: [],
              }).pipe(Effect.orDie),
            });
            yield* emit({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: answer },
            });
            return { stopReason: "end_turn" };
          }),
        notify: (_method, payload) =>
          Effect.sync(() => {
            state.cancelled.push((payload as { sessionId: string }).sessionId);
          }),
        getEvents: () => Stream.never,
        getConfigOptions: Effect.succeed([]),
        setMode: () => Effect.succeed({}),
        setModel: ignore,
        prompt: () => Effect.die("Updates name their own session."),
        cancel: Effect.void,
        handleSessionUpdate: (handler) => Effect.sync(() => void (onUpdate = handler)),
        handleRequestPermission: (handler) => Effect.sync(() => void (onPermission = handler)),
        handleElicitation: ignore,
        handleReadTextFile: ignore,
        handleWriteTextFile: ignore,
        handleCreateTerminal: ignore,
        handleTerminalOutput: ignore,
        handleTerminalWaitForExit: ignore,
        handleTerminalKill: ignore,
        handleTerminalRelease: ignore,
        handleUnknownExtRequest: ignore,
      } satisfies Runtime;
    });
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  const provider = yield* makeAntigravityStatusProvider({
    profileDirectory,
    available: Effect.sync(() => state.available),
    makeRuntime,
    withProcess: (stop, task) =>
      Effect.gen(function* () {
        if (state.signedOut)
          return yield* new ProviderSetupError({
            instanceId: input().modelSelection.instanceId,
            operation: "launch",
            detail: "Sign in before starting Antigravity.",
          });
        state.stop = stop;
        return yield* task;
      }),
  }).pipe(Scope.provide(scope));
  const open = (model?: string) =>
    provider.open(input(model)).pipe(Effect.map(({ generate }) => generate));
  const leftovers = fs.readDirectory(conversations);
  return { fs, path, state, open, scope, leftovers };
});

it.layer(NodeServices.layer)("AntigravityStatusProvider", (it) => {
  it.effect("shares one process and gives every update its own session", () =>
    Effect.gen(function* () {
      const f = yield* makeFixture();
      const [first, second] = [yield* f.open(), yield* f.open()];
      // Nothing starts until there is something to write.
      expect(f.state.launches).toBe(0);
      expect(yield* Effect.all([first("one"), second("two")], { concurrency: 2 })).toEqual([
        "reply to one",
        "reply to two",
      ]);
      expect(yield* first("three")).toBe("reply to three");
      expect(f.state.launches).toBe(1);
      expect(new Set(f.state.prompts.map((p) => p.sessionId)).size).toBe(3);
      // One per update, and one for the empty session waiting for the next.
      expect(f.state.models).toEqual(["fast", "fast", "fast", "fast"]);
      expect(f.state.prompts[2]!.text).toContain("INSTRUCTIONS\nthree");
      expect(f.state.prompts[2]!.text).not.toContain("one");
      yield* Scope.close(f.scope, Exit.void);
      expect(f.state.live).toBe(0);
      expect(yield* f.leftovers).toEqual(["user-session.db"]);
      expect(yield* f.fs.exists(f.state.workspaces[0]!)).toBe(false);
    }),
  );

  it.effect.each(["tool call", "permission", "file", "empty"] as const)(
    "ends the process after a refused %s and starts a clean one for the next update",
    (kind) =>
      Effect.gen(function* () {
        let misbehave = true;
        const fs = yield* FileSystem.FileSystem;
        const f = yield* makeFixture(({ emit, permission, cwd }) =>
          Effect.gen(function* () {
            if (!misbehave) return "fine";
            if (kind === "empty") return "";
            if (kind === "file") {
              yield* fs.writeFileString(`${cwd}/unexpected.txt`, "x").pipe(Effect.orDie);
              return "wrote a file";
            }
            if (kind === "permission") yield* permission;
            else yield* emit({ sessionUpdate: "tool_call", toolCallId: "one", title: "Read" });
            return yield* Effect.never;
          }),
        );
        const generate = yield* f.open();
        const error = yield* Effect.flip(generate("one"));
        expect(String(error)).toMatch(/tool|wrote files|empty/);
        expect(f.state.live).toBe(0);
        expect(yield* f.leftovers).toEqual(["user-session.db"]);
        misbehave = false;
        expect(yield* generate("two")).toBe("fine");
        expect(f.state.launches).toBe(2);
      }),
  );

  it.effect("stops for sign-out, refuses while signed out and works again after sign-in", () =>
    Effect.gen(function* () {
      const f = yield* makeFixture();
      const generate = yield* f.open();
      yield* generate("one");
      yield* f.state.stop!;
      expect(f.state.live).toBe(0);
      f.state.signedOut = true;
      expect((yield* Effect.exit(generate("two")))._tag).toBe("Failure");
      expect(f.state.launches).toBe(1);
      f.state.signedOut = false;
      expect(yield* generate("three")).toBe("reply to three");
      expect(f.state.launches).toBe(2);
    }),
  );

  it.effect("prepares the next session early, without a board, and never uses it twice", () =>
    Effect.gen(function* () {
      const f = yield* makeFixture();
      const [first, second] = [yield* f.open(), yield* f.open()];
      yield* first("one");
      while (f.state.models.length < 2) yield* Effect.yieldNow;
      expect(f.state.sessions).toBe(2);
      expect(f.state.prompts.map((p) => p.sessionId)).toEqual([sessionIdOf(1)]);
      // Both boards want the prepared session. Only one gets it.
      yield* Effect.all([first("two"), second("three")], { concurrency: 2 });
      const used = f.state.prompts.map((p) => p.sessionId);
      expect(used).toContain(sessionIdOf(2));
      expect(new Set(used).size).toBe(3);
      // A board on another model doesn't take a session set up for this one.
      yield* (yield* f.open("slow"))("four");
      expect(new Set(f.state.prompts.map((p) => p.sessionId)).size).toBe(4);
      expect(f.state.launches).toBe(1);
    }),
  );

  it.effect("refuses an unknown model or a profile with hooks before sending the board", () =>
    Effect.gen(function* () {
      const f = yield* makeFixture();
      expect(String(yield* Effect.flip((yield* f.open("not-offered"))("one")))).toContain(
        "Could not select",
      );
      f.state.available = false;
      expect(String(yield* Effect.flip((yield* f.open())("one")))).toContain("global hooks");
      expect(f.state.prompts).toEqual([]);
      expect(f.state.live).toBe(0);
    }),
  );

  it.effect("cancels an abandoned update and gives up on a stuck one", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const f = yield* makeFixture(() =>
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const generate = yield* f.open();
      const abandoned = yield* Effect.forkChild(generate("one"));
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(abandoned);
      expect(f.state.cancelled).toEqual([sessionIdOf(1)]);
      // Another board may still be using the process.
      expect(f.state.live).toBe(1);
      const stuck = yield* Effect.forkChild(Effect.flip(generate("two")));
      while (f.state.prompts.length < 2) yield* Effect.yieldNow;
      yield* TestClock.adjust("75 seconds");
      expect(String(yield* Fiber.join(stuck))).toContain("timed out");
      expect(f.state.live).toBe(0);
    }),
  );
});
