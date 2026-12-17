import { expect, it } from "vite-plus/test";

type RunJourney = (mode: "resolved" | "replaced") => Promise<{
  events: string[];
  originalId: string;
  originalText: string;
  pending: Array<{ id: string; text: string }>;
  homeCommands: number;
  peerCommands: number;
  appliedIds: string[];
  visible: boolean;
}>;

export function registerResolved(run: RunJourney) {
  it("drops the stale selection when the peer resolves the question while offline", async () => {
    const result = await run("resolved");

    expect(result.events).toEqual([
      "selected",
      "disconnected",
      "attempted",
      "offline-change",
      "reconnected",
      "refreshed",
      "drained",
    ]);
    expect(result.pending.map((question) => question.id)).not.toContain(result.originalId);
    expect(result.visible).toBe(false);
    expect(result.homeCommands).toBe(0);
    expect(result.peerCommands).toBe(0);
    expect(result.appliedIds).toEqual([]);
  });
}
