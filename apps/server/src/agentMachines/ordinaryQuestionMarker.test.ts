import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS as limit } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { linkedResultInput } from "./linkedQuestions.ts";

const result = "Review complete.";
const sibling = "Which region should we use?";
const note = "Check current Status.";

it("warns inside an oversized question and preserves its short sibling in full", () => {
  const question = "After reviewing " + "x".repeat(limit) + " should we proceed?";
  const input = linkedResultInput(result, result, [question, sibling], note);

  expect(input.length).toBeLessThanOrEqual(limit);
  expect(input).toMatch(
    /^Review complete\.\n\nAfter reviewing x+\n\[Middle omitted\. Verify the full text before acting\.\]\nx+ should we proceed\?/,
  );
  expect(input.endsWith([" should we proceed?", sibling, note].join("\n\n"))).toBe(true);
});

it("passes fitting questions through without a truncation warning", () => {
  const question = "Should we proceed?";
  expect(linkedResultInput(result, result, [question, sibling], note)).toBe(
    [result, question, sibling, note].join("\n\n"),
  );
});
