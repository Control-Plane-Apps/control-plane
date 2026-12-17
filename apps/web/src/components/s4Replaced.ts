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

export function registerReplaced(run: RunJourney) {
  it("leaves a same-text replacement unanswered when the peer reconnects", async () => {
    const result = await run("replaced");

    expect(result.events).toEqual([
      "selected",
      "disconnected",
      "attempted",
      "offline-change",
      "reconnected",
      "refreshed",
      "drained",
    ]);
    expect(result.homeCommands).toBe(0);
    expect(result.peerCommands).toBe(0);
    expect(result.appliedIds).toEqual([]);
    expect(result.pending).toHaveLength(1);
    expect(result.pending[0]?.id).not.toBe(result.originalId);
    expect(result.pending[0]?.text).toBe(result.originalText);
    expect(result.visible).toBe(true);
  });
}
