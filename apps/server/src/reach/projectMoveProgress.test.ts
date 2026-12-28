import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { makeMoveProgress, makeSourceProgress, MoveReporter } from "./projectMoveProgress.ts";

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

it.live("reports real source counts and rejoins by Project and token without repeating work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      let starts = 0;
      const manage = yield* makeSourceProgress(
        () =>
          Effect.gen(function* () {
            starts++;
            const report = yield* MoveReporter;
            report({ step: "Reading thread history", completed: 3, total: 10 });
            yield* Deferred.await(ready);
            return {
              machines: [],
              coordinatorMove: {
                ownerId: "local",
                phase: "idle",
                ready: true,
                detail: "Ready",
                approvalDigest: "approved",
              },
            };
          }),
        15,
      );
      const input = {
        action: "coordinatorMove",
        projectId: "one",
        operation: "preflight",
        progressId: "test-token",
      } as const;
      const poll = { ...input, operation: "status" } as const;
      expect((yield* manage(input)).coordinatorMove?.progress).toEqual({
        step: "Reading thread history",
        completed: 3,
        total: 10,
      });
      expect((yield* Effect.result(manage({ ...poll, projectId: "two" })))._tag).toBe("Failure");
      expect((yield* Effect.result(manage({ ...poll, progressId: "other" })))._tag).toBe("Failure");
      expect((yield* Effect.result(manage({ ...input, progressId: "other" })))._tag).toBe(
        "Failure",
      );
      yield* Deferred.succeed(ready, undefined);
      expect((yield* manage(poll)).coordinatorMove?.approvalDigest).toBe("approved");
      expect((yield* manage(poll)).coordinatorMove?.ready).toBe(true);
      expect((yield* Effect.result(manage(input)))._tag).toBe("Failure");
      expect(starts).toBe(1);
    }),
  ),
);
