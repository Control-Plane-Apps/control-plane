import { expect, it } from "@effect/vitest";

const roles = ["coordinator", "manager", "worker"] as const;

export function registerFinalStopCases(
  run: (role: (typeof roles)[number]) => Promise<{
    adapterCalls: number;
    pendingTurns: number;
    attempt: number;
    claimCount: number;
  }>,
) {
  for (const role of roles) {
    it(`blocks delivery on ${role} Stop during the post-claim pause`, async () => {
      expect(await run(role)).toEqual({
        adapterCalls: 0,
        pendingTurns: 0,
        attempt: 1,
        claimCount: 1,
      });
    });
  }
}
