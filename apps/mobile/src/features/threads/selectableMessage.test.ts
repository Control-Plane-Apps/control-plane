import type { MarkdownNode } from "react-native-nitro-markdown/headless";
import { describe, expect, it } from "vite-plus/test";

import { selectableMessageRuns, type SelectableMessage } from "./selectableMessage";

// Stands in for the native parser: one paragraph, a soft break at each newline.
const parse = (markdown: string): MarkdownNode => ({
  type: "document",
  children:
    markdown.trim().length === 0
      ? []
      : [
          {
            type: "paragraph",
            children: markdown
              .trim()
              .split("\n")
              .flatMap((content, index): MarkdownNode[] => [
                ...(index > 0 ? [{ type: "soft_break" as const }] : []),
                { type: "text", content },
              ]),
          },
        ],
});

const runs = (role: SelectableMessage["role"], text: string) =>
  selectableMessageRuns({ role, text }, parse);
const shown = (role: SelectableMessage["role"], text: string) =>
  runs(role, text)
    .map((run) => run.text)
    .join("");

const comment = (body: string) =>
  `<review_comment sectionId="s" filePath="src/app.ts" startIndex="0" endIndex="0" rangeLabel="+7">${body}</review_comment>`;

describe("selectableMessageRuns", () => {
  it("keeps the lines a person typed and folds an agent's soft breaks", () => {
    expect(shown("user", "one\ntwo")).toBe("one\ntwo");
    expect(shown("assistant", "one\ntwo")).toBe("one two");
  });

  it("shows a review comment as its file, remark and diff between the text around it", () => {
    const message = `Before\n${comment("Use four.\n```diff\n-const a = 2;\n+const a = 4;\n```")}\nAfter`;
    expect(shown("user", message)).toBe(
      "Before\n\nsrc/app.ts (+7)\nUse four.\n-const a = 2;\n+const a = 4;\n\nAfter",
    );
    expect(runs("user", message)).toContainEqual({ text: "src/app.ts (+7)", bold: true });
    expect(runs("user", message)).toContainEqual({
      text: "\n-const a = 2;\n+const a = 4;",
      code: true,
    });
  });

  it("adds no blank lines for a review comment on its own", () => {
    expect(shown("user", `\n${comment("Rename this.")}\n`)).toBe("src/app.ts (+7)\nRename this.");
  });

  it("turns an agent's file citations into links, as Copy does, and leaves a person's text alone", () => {
    const citation = ':codex-file-citation{path="outputs/report.md" line_range_start="7"}';
    expect(shown("assistant", `Created ${citation}.`)).toBe(
      "Created [report.md](<outputs/report.md#L7>).",
    );
    expect(shown("user", citation)).toBe(citation);
  });
});
