import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { askAgainWhenSilent } from "./askAgain";

type Answer = "yes" | "no";

/** Records every request, so a test can answer each one when it wants. */
function start() {
  const requests: Array<{
    readonly limitMs: number | undefined;
    readonly signal: AbortSignal;
    readonly answer: (answer: Answer) => void;
    readonly fail: (error: unknown) => void;
  }> = [];
  const onLateRefusal = vi.fn();
  const cancel = new AbortController();
  const settled = vi.fn();
  void askAgainWhenSilent<Answer>({
    ask: ({ limitMs, signal }) =>
      new Promise((answer, fail) => {
        signal.addEventListener("abort", () => fail(signal.reason));
        requests.push({ limitMs, signal, answer, fail });
      }),
    isRefusal: (outcome) =>
      outcome.status === "fulfilled" ? outcome.value === "no" : outcome.reason === "401",
    onLateRefusal,
    signal: cancel.signal,
  }).then(settled, (error: unknown) => settled({ error }));
  return { requests, onLateRefusal, settled, cancel: () => cancel.abort("cancelled") };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

describe("askAgainWhenSilent", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("asks once when the server answers in time", async () => {
    const run = start();
    await vi.advanceTimersByTimeAsync(9_000);
    run.requests[0]!.answer("yes");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(run.requests.map((request) => request.limitMs)).toEqual([undefined]);
    expect(run.settled.mock.calls).toEqual([["yes"]]);
  });

  it("asks again after a request that is never answered", async () => {
    const run = start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run.requests).toHaveLength(2);
    run.requests[1]!.answer("yes");
    await flush();
    expect(run.settled.mock.calls).toEqual([["yes"]]);
    expect(run.onLateRefusal).not.toHaveBeenCalled();
  });

  it("takes the first request's answer however late it comes", async () => {
    const run = start();
    await vi.advanceTimersByTimeAsync(10_000);
    run.requests[1]!.fail("timeout");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run.requests).toHaveLength(3);
    run.requests[0]!.answer("yes");
    await flush();
    expect(run.settled.mock.calls).toEqual([["yes"]]);
  });

  it.each([
    ["the first request", 1, 0],
    ["the repeat", 0, 1],
  ])("reports a refusal of %s after the other was accepted", async (_, accepted, refused) => {
    for (const refuse of [
      (request: ReturnType<typeof start>["requests"][number]) => request.answer("no"),
      (request: ReturnType<typeof start>["requests"][number]) => request.fail("401"),
    ]) {
      const run = start();
      await vi.advanceTimersByTimeAsync(10_000);
      run.requests[accepted]!.answer("yes");
      await flush();
      expect(run.onLateRefusal).not.toHaveBeenCalled();
      refuse(run.requests[refused]!);
      await flush();
      expect(run.onLateRefusal).toHaveBeenCalledTimes(1);
      expect(run.settled.mock.calls).toEqual([["yes"]]);
    }
  });

  it("does not report a late failure that is no refusal", async () => {
    const run = start();
    await vi.advanceTimersByTimeAsync(10_000);
    run.requests[1]!.answer("yes");
    await flush();
    run.requests[0]!.fail("connection lost");
    await flush();
    expect(run.onLateRefusal).not.toHaveBeenCalled();
  });

  it("takes a refusal at once while the other request is open", async () => {
    const run = start();
    await vi.advanceTimersByTimeAsync(10_000);
    run.requests[1]!.fail("401");
    await flush();
    expect(run.settled.mock.calls).toEqual([[{ error: "401" }]]);
  });

  it("waits for the open repeat when the first request fails, then reports the first error", async () => {
    const run = start();
    await vi.advanceTimersByTimeAsync(10_000);
    run.requests[0]!.fail("connection lost");
    await flush();
    expect(run.settled).not.toHaveBeenCalled();
    run.requests[1]!.fail("timeout");
    await flush();
    expect(run.settled.mock.calls).toEqual([[{ error: "connection lost" }]]);
  });

  it("sends nothing more once cancelled, and still reports a refusal", async () => {
    const run = start();
    await vi.advanceTimersByTimeAsync(5_000);
    run.cancel();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(run.settled.mock.calls).toEqual([[{ error: "cancelled" }]]);
    run.requests[0]!.answer("no");
    await flush();
    expect(run.onLateRefusal).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(run.requests).toHaveLength(1);
  });

  it.each([
    ["the repeat was accepted", (run: ReturnType<typeof start>) => run.requests[1]!.answer("yes")],
    ["the question was cancelled", (run: ReturnType<typeof start>) => run.cancel()],
  ])("ends the first request a short time after %s", async (_, finish) => {
    const run = start();
    await vi.advanceTimersByTimeAsync(10_000);
    finish(run);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(run.requests[0]!.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.requests[0]!.signal.aborted).toBe(true);
    expect(run.settled).toHaveBeenCalledTimes(1);
    expect(run.onLateRefusal).not.toHaveBeenCalled();
  });

  it("never ends the first request while the question is open", async () => {
    const run = start();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(run.requests[0]!.signal.aborted).toBe(false);
  });

  it("keeps two requests open at most and gives each repeat longer", async () => {
    const run = start();
    await vi.advanceTimersByTimeAsync(10_000);
    for (const limitMs of [10_000, 20_000, 40_000, 60_000, 60_000]) {
      const repeat = run.requests.at(-1)!;
      expect(repeat.limitMs).toBe(limitMs);
      const sent = run.requests.length;
      await vi.advanceTimersByTimeAsync(limitMs);
      expect(run.requests).toHaveLength(sent);
      repeat.fail("timeout");
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(run.settled).not.toHaveBeenCalled();
  });
});
