import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { AgentMachinesShape } from "./AgentMachines.ts";

/** How long a tool call waits out a machine that stopped answering. */
export const STALL_BUDGET_MS = 25_000;
const RETRY_DELAY_MAX_MS = 8_000;

/** The wait before retry number `tries`, from zero: 1, 2, 4, then 8 seconds. */
export const stallDelayMs = (tries: number) => Math.min(1000 * 2 ** tries, RETRY_DELAY_MAX_MS);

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
    const nowMs = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
    const startedAt = yield* nowMs;
    const ask = (tries: number): ReturnType<AgentMachinesShape["shell"]> =>
      machines.shell(machineId, { fresh: true }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const delay = stallDelayMs(tries);
            if (
              !wait ||
              (error.kind !== "timeout" && error.kind !== "unreachable") ||
              (yield* nowMs) + delay - startedAt >= STALL_BUDGET_MS
            )
              return yield* error;
            yield* Effect.sleep(delay);
            return yield* ask(tries + 1);
          }),
        ),
      );
    return yield* ask(0);
  });
