import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS as limit } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { linkedResultInput } from "./linkedQuestions.ts";

it("charges separators only for included questions when separators alone exceed the limit", () => {
  const result = "[1/2] Build complete.\n\n[2/2] Review complete.";
  const note = "Verify Status before acting.";
  const questions = Array.from(
    { length: limit / 2 + 1 },
    (_, i) => `Questions for the user from worker-${i % 2}:\n- Check item ${i}?`,
  );
  const input = linkedResultInput(result, result, questions, note);
  expect(input.length).toBeLessThanOrEqual(limit);
  expect(input.startsWith(result + "\n\n" + questions[0])).toBe(true);
  expect(input.endsWith("\n\n" + note)).toBe(true);
  expect(input.match(/questions omitted/gi)).toHaveLength(1);
  const included = input.split("\n\n").slice(2, -2);
  expect(included).toEqual(questions.slice(0, included.length));
});
