import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { PEER_REQUEST_TIMEOUT, TURN_DISPATCH_TIMEOUT } from "./AgentMachineClient.ts";
import type { AgentMachinesShape } from "./AgentMachines.ts";

/** How long a call keeps asking a machine that stopped answering. */
export const STALL_BUDGET_MS = 25_000;
/**
 * The most a tool that sends something holds its agent's turn, finding the
 * recipient included. No request outlasts it. The shortest
 * tool time limit known for a provider is a minute.
 */
export const TOOL_SEND_BUDGET_MS = 27_000;
const RETRY_DELAY_MAX_MS = 8_000;

/** The wait before retry number `tries`, from zero: 1, 2, 4, then 8 seconds. */
export const stallDelayMs = (tries: number) => Math.min(1000 * 2 ** tries, RETRY_DELAY_MAX_MS);

/** When the tool call being served must have answered, in epoch ms. None outside a sending tool. */
const SendDeadline = Context.Reference<number>("cp/agentMachines/SendDeadline", {
  defaultValue: () => Number.POSITIVE_INFINITY,
});

export const epochMs = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));

/** The earlier of the tool call's deadline and `budgetMs` from now. */
export const sendDeadline = (budgetMs: number) =>
  Effect.gen(function* () {
    return Math.min(yield* SendDeadline, (yield* epochMs) + budgetMs);
  });

/** The longest a send holds its agent's lock, so a Stop never waits longer for it. */
export const LOCKED_SEND_MS = 23_000;
/** The longest one request before a send may take over a slow link. */
const SLOW_LINK_LIMIT_MS = 10_000;

/**
 * How long a request may take now. Before a send, a plain one to a machine that may be
 * waited for (`mayWait`) gets the time that the send itself does not need, so a slow link
 * has a chance. Nothing gets more than what is left. Without a deadline it stays short.
 */
export const limitBeforeSend = (mayWait: boolean) => (own?: Duration.Duration) =>
  Effect.gen(function* () {
    const usual = own ?? PEER_REQUEST_TIMEOUT;
    const deadline = yield* SendDeadline;
    if (deadline === Number.POSITIVE_INFINITY) return usual;
    const left = Math.max(0, deadline - (yield* epochMs));
    const spare = left - Duration.toMillis(TURN_DISPATCH_TIMEOUT);
    const limit =
      own || !mayWait
        ? Duration.toMillis(usual)
        : Math.min(SLOW_LINK_LIMIT_MS, Math.max(Duration.toMillis(usual), spare));
    return Duration.millis(Math.min(limit, left));
  });

/** Bounds every wait and retry in `effect` together. A tighter bound around it still holds. */
export const withSendDeadline = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  budgetMs = TOOL_SEND_BUDGET_MS,
) =>
  Effect.flatMap(sendDeadline(budgetMs), (deadline) =>
    Effect.provideService(effect, SendDeadline, deadline),
  );

/**
 * A fresh shell for a check that comes before a send. It waits out a short stall,
 * but not a machine already known to be away.
 */
export const patientShell = (
  machines: Pick<AgentMachinesShape, "shell" | "isReachable">,
  machineId: string,
) =>
  Effect.gen(function* () {
    const wait = yield* machines.isReachable(machineId);
    const deadline = yield* sendDeadline(STALL_BUDGET_MS);
    const ask = (tries: number): ReturnType<AgentMachinesShape["shell"]> =>
      machines.shell(machineId, { fresh: true }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const delay = stallDelayMs(tries);
            if (
              !wait ||
              (error.kind !== "timeout" && error.kind !== "unreachable") ||
              (yield* epochMs) + delay >= deadline
            )
              return yield* error;
            yield* Effect.sleep(delay);
            return yield* ask(tries + 1);
          }),
        ),
      );
    return yield* ask(0);
  });
