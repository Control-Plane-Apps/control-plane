import type { MarkdownNode } from "react-native-nitro-markdown/headless";
import { describe, expect, it } from "vite-plus/test";

import { markdownPlainText, markdownPlainTextRuns } from "./markdownPlainText";

const text = (content: string): MarkdownNode => ({ type: "text", content });
const node = (
  type: MarkdownNode["type"],
  children: MarkdownNode[],
  extra: Partial<MarkdownNode> = {},
): MarkdownNode => ({ type, children, ...extra });
const paragraph = (...children: MarkdownNode[]) => node("paragraph", children);
const document = (...children: MarkdownNode[]) => node("document", children);

describe("markdownPlainText", () => {
  it("drops emphasis, code and link syntax but keeps what the words say", () => {
    expect(
      markdownPlainText(
        document(
          node("heading", [text("Title")], { level: 2 }),
          paragraph(
            text("Some "),
            node("bold", [text("bold")]),
            text(" in "),
            node("code_inline", [text("src/lib/file.ts")]),
            text(" with "),
            node("link", [text("docs")], { href: "https://example.com" }),
            text(" &amp; more"),
          ),
          node("horizontal_rule", []),
          paragraph(text("End")),
        ),
      ),
    ).toBe("Title\n\nSome bold in src/lib/file.ts with docs & more\n\nEnd");
  });

  it("folds soft breaks for agents and keeps the lines a person typed", () => {
    const message = document(paragraph(text("one"), { type: "soft_break" }, text("two")));
    expect(markdownPlainText(message)).toBe("one two");
    expect(markdownPlainText(message, { preserveSoftBreaks: true })).toBe("one\ntwo");
  });

  it("numbers, nests and checks list items in both tight and loose form", () => {
    expect(
      markdownPlainText(
        document(
          node(
            "list",
            [
              node("list_item", [
                text("three"),
                node("list", [node("list_item", [text("nested")])], { ordered: false }),
              ]),
              node("list_item", [paragraph(text("four")), paragraph(text("more"))]),
            ],
            { ordered: true, start: 3 },
          ),
          node("list", [
            node("task_list_item", [text("done")], { checked: true }),
            node("task_list_item", [text("todo")], { checked: false }),
          ]),
        ),
      ),
    ).toBe("3. three\n   • nested\n4. four\n   more\n\n☑ done\n☐ todo");
  });

  it("writes tables as tab separated rows", () => {
    const row = (isHeader: boolean, ...cells: string[]) =>
      node(
        "table_row",
        cells.map((cell) => node("table_cell", [text(cell)], { isHeader })),
      );
    expect(
      markdownPlainText(
        document(
          node("table", [
            node("table_head", [row(true, "A", "B")]),
            node("table_body", [row(false, "1", "2")]),
          ]),
        ),
      ),
    ).toBe("A\tB\n1\t2");
  });

  it("copies a quote with its nested quote and code, without markers", () => {
    const quote = node("blockquote", [
      paragraph(text("outer")),
      node("blockquote", [paragraph(text("inner"))]),
      node("code_block", [text("const x = 1;\n  y();\n")], { language: "ts" }),
    ]);
    expect(markdownPlainText(quote)).toBe("outer\n\ninner\n\nconst x = 1;\n  y();");
  });

  it("merges neighbouring text that looks the same into one run", () => {
    expect(markdownPlainTextRuns(document(paragraph(text("a")), paragraph(text("b"))))).toEqual([
      { text: "a\n\nb" },
    ]);
  });
});
