import { describe, expect, it } from "@effect/vitest";

import { answerMarks, answerRule, markedAnswer, ShownReply, withoutMarks } from "./answerMarks.ts";

const ID = "cp-send:asked:0123456789abcdef";
const { open, close } = answerMarks(ID);
const isKey = (key: string) => key === "89abcdef";
const FENCED = `Example:\n\`\`\`text\n${open}\nx\n${close}\n\`\`\`\nEnd`;

const cases: ReadonlyArray<
  readonly [name: string, reply: string, shown: string, answer: string | null]
> = [
  ["complete", `Hi\n${open}\nPort 1\n${close}\nBye`, "Hi\n\nPort 1\n\nBye", "Port 1"],
  ["at both ends", `${open}\nPort 1\n${close}`, "Port 1\n", "Port 1"],
  ["Windows lines", `${open}\r\nPort 1\r\n${close}\r\n`, "Port 1\r\n\n", "Port 1"],
  ["unclosed", `Hi\n${open}\nPort 1`, "Hi\n\nPort 1", null],
  ["only closed", `Port 1\n${close}`, "Port 1\n", null],
  ["two answers", `${open}\na\n${close}\n${open}\nb\n${close}`, "a\n\n\nb\n", null],
  [
    "another key",
    "[answer 12345678]\nx\n[/answer 12345678]",
    "[answer 12345678]\nx\n[/answer 12345678]",
    null,
  ],
  ["inside a sentence", `I wrote ${open} here`, `I wrote ${open} here`, null],
  ["text after it", `${open} x\n${close}`, `${open} x\n`, null],
  ["a code block", FENCED, FENCED, null],
  ["a quote", `> ${open}\n> x\n> ${close}`, `> ${open}\n> x\n> ${close}`, null],
  ["indented code", `    ${open}\n    x`, `    ${open}\n    x`, null],
  ["cut short", "Hi\n[answer 89ab", "Hi\n[answer 89ab", null],
  [
    "an answer with code",
    `${open}\n~~~\n${close}\n~~~\n${close}`,
    `~~~\n${close}\n~~~\n`,
    `~~~\n${close}\n~~~`,
  ],
];

describe("answer marks", () => {
  for (const [name, reply, shown, answer] of cases)
    it(`reads and hides the same marks: ${name}`, () => {
      expect(markedAnswer(ID, reply)).toBe(answer);
      expect(withoutMarks(reply, isKey)).toBe(shown);
      for (const size of [1, 2, 3, 7, 11]) {
        const stream = new ShownReply();
        let text = "";
        for (let at = 0; at < reply.length; at += size) {
          text += stream.add(reply.slice(at, at + size), isKey);
          // What a client sees never has to be taken back.
          expect(shown.startsWith(text)).toBe(true);
          expect(withoutMarks(reply.slice(0, at + size), isKey, true)).toBe(text);
        }
        expect(text + stream.add("", isKey, true)).toBe(shown);
      }
    });

  it("puts both marks of the question in the rule", () => {
    expect(answerRule(ID)).toContain(`\n${open}\n${close}\n`);
  });
});
