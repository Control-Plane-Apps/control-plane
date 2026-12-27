import { expect, it } from "@effect/vitest";

import * as Effect from "effect/Effect";

export function registerPhaseLogoutCases<E>(
  run: (change: "promotion" | "coordinator" | "manager" | "worker" | "human") => Effect.Effect<
    {
      logoutCalls: number;
      adapterTurns: number;
      pendingTurns: number;
    },
    E
  >,
) {
  for (const change of ["promotion", "coordinator", "manager", "worker"] as const) {
    const reason = change === "promotion" ? "late promotion" : `${change} Stop`;
    it.effect(`blocks automated /logout after ${reason} and clears the pending turn`, () =>
      Effect.gen(function* () {
        expect(yield* run(change)).toEqual({ logoutCalls: 0, adapterTurns: 0, pendingTurns: 0 });
      }),
    );
  }

  it.effect("executes human /logout once without starting or leaving a pending turn", () =>
    Effect.gen(function* () {
      expect(yield* run("human")).toEqual({ logoutCalls: 1, adapterTurns: 0, pendingTurns: 0 });
    }),
  );
}
