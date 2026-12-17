import { expect, it } from "vite-plus/test";

type LossJourney = (options: { disconnectDuringDelay: true }) => Promise<{
  selected: boolean;
  disconnectedBeforeSubmit: boolean;
  submitAttempts: number;
  homeCommands: number;
  peerCommands: number;
  visibleError: string | null;
  questionStillVisible: boolean;
  retryVisible: boolean;
}>;

export function registerLossCase(runJourney: LossJourney) {
  it("delivers no answer to home or peer when the peer disconnects between selection and delayed submit", async () => {
    const result = await runJourney({ disconnectDuringDelay: true });

    console.info("Panel after peer disconnect", {
      visibleError: result.visibleError,
      questionStillVisible: result.questionStillVisible,
      retryVisible: result.retryVisible,
    });
    expect(result).toMatchObject({
      selected: true,
      disconnectedBeforeSubmit: true,
      submitAttempts: 1,
      homeCommands: 0,
      peerCommands: 0,
      visibleError: "peer is not connected.",
      questionStillVisible: true,
      retryVisible: false,
    });
  });
}
