// @effect-diagnostics nodeBuiltinImport:off
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
          spawn: { command: "node", args: [mockAgent], env: { T3_ACP_CRASH_PROMPT: "1" } },
          cwd: process.cwd(),
          clientInfo: { name: "t3-test", version: "0.0.0" },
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
