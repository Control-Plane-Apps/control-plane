import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS as limit } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { linkedResultInput } from "./linkedQuestions.ts";

it("keeps the optional digest at the exact limit and drops it first on overflow", () => {
  const result = "Completed";
  const note = "Check current Status.";
  const question = "Which region?";
  const body =
    "x".repeat(limit - result.length - question.length - note.length - 6) + "\n\n" + result;
  expect(linkedResultInput(body, result, [question], note)).toBe(
    [body, question, note].join("\n\n"),
  );
  expect(linkedResultInput(body + "x", result, [question], note)).toBe(
    [result, question, note].join("\n\n"),
  );
});

it("shares space without breaking Unicode or displacing a shorter worker question", () => {
  const result = "Both reviews complete.";
  const note = "Check current Status.";
  const large = "Review A: " + "🌎".repeat(limit) + " proceed?";
  const small = "Review B: publish?";
  const input = linkedResultInput(result, result, [large, "", small], note);
  expect(input.length).toBeLessThanOrEqual(limit);
  expect(input.isWellFormed()).toBe(true);
  expect(input.startsWith(result + "\n\nReview A: ")).toBe(true);
  expect(input.endsWith([" proceed?", small, note].join("\n\n"))).toBe(true);
});
