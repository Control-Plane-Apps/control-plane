// @effect-diagnostics nodeBuiltinImport:off
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as AcpErrors from "effect-acp/errors";
import { expect } from "vite-plus/test";

import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";

const mockAgent = NodeURL.fileURLToPath(
  new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
);

for (const wait of ["serialization permit", "request logger"] as const) {
  it.effect(
    `refuses a late phase Stop at the ${wait} before the mock agent receives a prompt`,
    () =>
      Effect.gen(function* () {
        const blocked = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const dispatched = yield* Deferred.make<void>();
        let started = 0;
        const runtime = yield* AcpSessionRuntime.make({
          spawn: { command: "node", args: [mockAgent], env: { CP_ACP_CRASH_PROMPT: "1" } },
          cwd: process.cwd(),
          clientInfo: { name: "cp-test", version: "0.0.0" },
          authMethodId: "test",
          cancelBehavior: "wait-for-prompt",
          requestLogger: (event) =>
            Effect.gen(function* () {
              if (event.method !== "session/prompt" || event.status !== "started") return;
              started += 1;
              yield* Deferred.succeed(blocked, undefined);
              yield* Deferred.await(release);
            }),
        });
        yield* runtime.start();
        const human = runtime.prompt({ prompt: [{ type: "text", text: "Human" }] });
        const first =
          wait === "serialization permit" ? yield* human.pipe(Effect.forkChild) : undefined;
        if (first) yield* Deferred.await(blocked);

        let allowed = true;
        const refusal = AcpErrors.AcpRequestError.invalidRequest("Stopped");
        // The fake exits if it ever receives this text, so the follow-up proves it stayed alive.
        const phase = yield* runtime
          .prompt(
            { prompt: [{ type: "text", text: "crash now" }] },
            {
              dispatched,
              checkDispatch: Effect.suspend(() => (allowed ? Effect.void : Effect.fail(refusal))),
            },
          )
          .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(blocked);
        expect(phase.pollUnsafe()).toBeUndefined();
        allowed = false;
        yield* Deferred.succeed(release, undefined);
        if (first) yield* Fiber.join(first);
        expect(yield* Fiber.join(phase)).toMatchObject({ _tag: "Failure", failure: refusal });
        expect(started).toBe(1);
        expect(yield* Deferred.isDone(dispatched)).toBe(false);
        expect((yield* human).stopReason).toBe("end_turn");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}

for (const boundary of ["final guard", "in flight"] as const) {
  it.effect(`human stop during guarded ACP prompt at ${boundary}`, () =>
    Effect.gen(function* () {
      const checking = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const dispatched = yield* Deferred.make<void>();
      const toolStarted = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      let logging = false;
      const runtime = yield* AcpSessionRuntime.make({
        spawn: {
          command: "node",
          args: [mockAgent],
          env: { CP_ACP_COMPLETE_FIRST_PROMPT_ON_CANCEL: "1", CP_ACP_CRASH_PROMPT: "1" },
        },
        cwd: process.cwd(),
        clientInfo: { name: "cp-test", version: "0.0.0" },
        authMethodId: "test",
        cancelBehavior: "wait-for-prompt",
        requestLogger: (event) =>
          Effect.sync(() => {
            if (event.method === "session/prompt" && event.status === "started") logging = true;
          }),
      });
      yield* runtime.getEvents().pipe(
        Stream.runForEach((event) => {
          if (event._tag === "EventStreamBarrier")
            return Deferred.succeed(event.acknowledge, undefined);
          if (event._tag === "ToolCallUpdated" && event.toolCall.status === "inProgress")
            return Deferred.succeed(toolStarted, undefined);
          if (event._tag === "ThoughtDelta" && event.text === "native-cancel-received")
            return Deferred.succeed(cancelled, undefined);
          return Effect.void;
        }),
        Effect.forkChild,
      );
      yield* runtime.start();
      const paused = boundary === "final guard";
      const phase = yield* runtime
        .prompt(
          { prompt: [{ type: "text", text: paused ? "crash now" : "work" }] },
          {
            dispatched,
            checkDispatch: Effect.gen(function* () {
              if (paused && logging) {
                yield* Deferred.succeed(checking, undefined);
                yield* Deferred.await(resume);
              }
            }),
          },
        )
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(paused ? checking : toolStarted);
      const stop = yield* runtime.cancel.pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(cancelled);
      yield* Deferred.succeed(resume, undefined);
      if (!paused) yield* runtime.request("_test/finish-cancel", {});
      const result = yield* Fiber.join(phase);
      const stopped = yield* Fiber.join(stop);
      expect(yield* Deferred.isDone(dispatched)).toBe(!paused);
      expect(result).toMatchObject({ _tag: "Success", success: { stopReason: "cancelled" } });
      expect(stopped._tag).toBe("Success");
      if (!paused) {
        const human = yield* runtime.prompt({ prompt: [{ type: "text", text: "Human" }] });
        expect(human.stopReason).toBe("end_turn");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}

it.effect.each(["exact", "mismatch", "missing"] as const)(
  "uses fresh native Neon model state on %s readback",
  (scenario) =>
    Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.make({
        spawn: {
          command: process.execPath,
          args: [mockAgent],
          env: { CP_ACP_ANTIGRAVITY: "1", CP_ACP_NEON_FIXTURE: scenario },
          extendEnv: false,
        },
        cwd: process.cwd(),
        clientInfo: { name: "cp-test", version: "0.0.0" },
        authMethodId: "oauth-personal",
      });
      const { sessionId } = yield* runtime.start();
      const verify = runtime.verifyAssignedModel;
      if (!verify) return yield* Effect.die("Missing assigned model verification");
      const high = "gemini-4-neon-high";
      expect(yield* yield* verify("other-session", high)).toBe(false);
      const proof = yield* verify(sessionId, high);
      expect(yield* proof).toBe(scenario === "exact");
      if (scenario === "exact") {
        const low = yield* verify(sessionId, "gemini-4-neon-low");
        expect(yield* low).toBe(true);
        expect(yield* proof).toBe(false);
        expect(yield* yield* verify(sessionId, high)).toBe(true);
        expect(yield* proof).toBe(false);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
