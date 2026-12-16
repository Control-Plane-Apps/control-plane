import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { makeMoveProgress } from "./projectMoveProgress.ts";

it.live("continues one slow step across peer-bound progress requests", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      let executions = 0;
      const step = yield* makeMoveProgress(
        () =>
          Effect.gen(function* () {
            executions++;
            yield* Deferred.await(release);
            return { phase: "staging" };
          }),
        () => "synthetic-token",
        20,
      );
      const request = {
        action: "reversePreflight",
        projectId: "destination",
        peerProjectId: "source",
        moveId: "move",
      } as const;
      expect(yield* step("owner", request)).toEqual({ phase: "working", token: "synthetic-token" });
      const poll = { action: "poll", token: "synthetic-token" } as const;
      expect((yield* Effect.result(step("other", poll)))._tag).toBe("Failure");
      expect((yield* Effect.result(step("owner", request)))._tag).toBe("Failure");
      yield* Deferred.succeed(release, undefined);
      expect(yield* step("owner", poll)).toEqual({ phase: "staging" });
      expect(executions).toBe(1);
      expect((yield* Effect.result(step("owner", poll)))._tag).toBe("Failure");
    }),
  ),
);
