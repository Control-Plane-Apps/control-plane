import { expect, it } from "@effect/vitest";

import * as Effect from "effect/Effect";

const roles = ["coordinator", "manager", "worker"] as const;

export function registerFinalStopCases<E>(
  run: (role: (typeof roles)[number]) => Effect.Effect<
    {
      adapterCalls: number;
      pendingTurns: number;
      attempt: number;
      claimCount: number;
    },
    E
  >,
) {
  for (const role of roles) {
    it.effect(`blocks delivery on ${role} Stop during the post-claim pause`, () =>
      Effect.gen(function* () {
        expect(yield* run(role)).toEqual({
          adapterCalls: 0,
          pendingTurns: 0,
          attempt: 1,
          claimCount: 1,
        });
      }),
    );
  }
}
