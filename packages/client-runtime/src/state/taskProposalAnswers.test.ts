import type { TaskId } from "@cp/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { createProposalAnswers } from "./taskProposalAnswers.ts";

const ONE = "one" as TaskId;
const TWO = "two" as TaskId;

describe("pending answers to proposed tasks", () => {
  it("drops any other answer to a suggestion until the first one settles", async () => {
    const answers = createProposalAnswers();
    const first = Promise.withResolvers<boolean>();
    const again = vi.fn(async () => true);

    const adding = answers.run(ONE, true, () => first.promise);
    // Straight away, before anything could have redrawn.
    expect(await answers.run(ONE, true, again)).toBe(false);
    expect(await answers.run(ONE, false, again)).toBe(false);
    expect(again).not.toHaveBeenCalled();
    expect(answers.getSnapshot().get(ONE)).toBe("add");

    first.resolve(true);
    expect(await adding).toBe(true);
    expect(answers.getSnapshot().size).toBe(0);
    expect(await answers.run(ONE, true, again)).toBe(true);
  });

  it("lets Add all answer the others while one is under way", async () => {
    const answers = createProposalAnswers();
    const dismissal = Promise.withResolvers<boolean>();
    const dismissing = answers.run(ONE, false, () => dismissal.promise);
    const sent: TaskId[] = [];
    await Promise.all(
      [ONE, TWO].map((id) =>
        answers.run(id, true, async () => {
          sent.push(id);
          return true;
        }),
      ),
    );
    expect(sent).toEqual([TWO]);
    expect([...answers.getSnapshot()]).toEqual([[ONE, "dismiss"]]);
    dismissal.resolve(true);
    await dismissing;
  });

  it("frees the suggestion when the answer fails, is interrupted or throws", async () => {
    const answers = createProposalAnswers();
    // Failed and interrupted sends both resolve false.
    expect(await answers.run(ONE, true, async () => false)).toBe(false);
    expect(answers.getSnapshot().size).toBe(0);
    await expect(
      answers.run(ONE, true, () => {
        throw new Error("broken");
      }),
    ).rejects.toThrow("broken");
    expect(answers.getSnapshot().size).toBe(0);
  });

  it("tells listeners at both ends, with a new snapshot each time", async () => {
    const answers = createProposalAnswers();
    const seen: number[] = [];
    const stop = answers.subscribe(() => seen.push(answers.getSnapshot().size));
    const before = answers.getSnapshot();
    await answers.run(ONE, true, async () => true);
    expect(seen).toEqual([1, 0]);
    expect(answers.getSnapshot()).not.toBe(before);
    stop();
    await answers.run(ONE, true, async () => true);
    expect(seen).toEqual([1, 0]);
  });
});
