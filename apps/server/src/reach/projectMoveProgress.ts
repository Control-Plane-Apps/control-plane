import { AgentMachinesError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import type { ProjectMoveReply, ProjectMoveStep } from "./projectMoveProtocol.ts";

type Work = Exclude<ProjectMoveStep, { action: "poll" }>;
type Job = {
  peer: string;
  token: string;
  fiber: Fiber.Fiber<ProjectMoveReply, AgentMachinesError>;
};

// The file lock still serializes real operations across server processes. Keep
// the current step alive in the service scope across short Reach requests.
// A lost token or process restart resumes from the existing fenced receipt.
export const makeMoveProgress = Effect.fnUntraced(function* (
  run: (peer: string, step: Work) => Effect.Effect<ProjectMoveReply, AgentMachinesError>,
  nextToken: () => string,
  intervalMs = 5_000,
) {
  const scope = yield* Effect.scope;
  const gate = yield* Semaphore.make(1);
  let current: Job | undefined;
  return Effect.fnUntraced(function* (peer: string, step: ProjectMoveStep) {
    if (step.action === "upload" || step.action === "download" || step.action === "checkoutOptions")
      return yield* run(peer, step);
    const job = yield* gate.withPermits(1)(
      Effect.gen(function* () {
        if (step.action === "poll") {
          if (!current || current.peer !== peer || current.token !== step.token)
            return yield* new AgentMachinesError({
              detail: "Move progress expired. Resume the move from its receipt.",
            });
          return current;
        }
        if (current && current.fiber.pollUnsafe() === undefined)
          return yield* new AgentMachinesError({
            detail: "A coordinator move step is still running.",
          });
        const fiber = yield* Effect.forkIn(Effect.interruptible(run(peer, step)), scope);
        current = { peer, token: nextToken(), fiber };
        return current;
      }),
    );
    const result = yield* Fiber.join(job.fiber).pipe(Effect.timeoutOption(intervalMs));
    if (Option.isNone(result)) return { phase: "working", token: job.token };
    if (current === job) current = undefined;
    return result.value;
  });
});
