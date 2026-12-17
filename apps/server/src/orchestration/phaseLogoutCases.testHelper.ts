import { expect, it } from "@effect/vitest";

export function registerPhaseLogoutCases(
  run: (change: "promotion" | "coordinator" | "manager" | "worker" | "human") => Promise<{
    logoutCalls: number;
    adapterTurns: number;
    pendingTurns: number;
  }>,
) {
  for (const change of ["promotion", "coordinator", "manager", "worker"] as const) {
    const reason = change === "promotion" ? "late promotion" : `${change} Stop`;
    it(`blocks automated /logout after ${reason} and clears the pending turn`, async () => {
      expect(await run(change)).toEqual({ logoutCalls: 0, adapterTurns: 0, pendingTurns: 0 });
    });
  }

  it("executes human /logout once without starting or leaving a pending turn", async () => {
    expect(await run("human")).toEqual({ logoutCalls: 1, adapterTurns: 0, pendingTurns: 0 });
  });
}
