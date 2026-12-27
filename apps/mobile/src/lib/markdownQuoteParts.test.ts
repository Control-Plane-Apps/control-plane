import type { MarkdownNode } from "react-native-nitro-markdown/headless";
import { describe, expect, it } from "vite-plus/test";

import { mayContainMarkdownQuote, splitMarkdownQuotes } from "./markdownQuoteParts";

// Offsets below are what MD4C reports: UTF-8 bytes, a quote starting just past its
// marker, and a quote end of zero.
const byteOffset = (markdown: string, needle: string) =>
  new TextEncoder().encode(markdown.slice(0, markdown.indexOf(needle))).length;

function leaf(markdown: string, content: string, type: MarkdownNode["type"] = "paragraph") {
  const beg = byteOffset(markdown, content);
  const end = beg + new TextEncoder().encode(content).length;
  return { type, beg, end, children: [{ type: "text", content, beg, end }] } as MarkdownNode;
}

function quote(markdown: string, marker: string, children: MarkdownNode[]): MarkdownNode {
  return { type: "blockquote", beg: byteOffset(markdown, marker) + 1, end: 0, children };
}

const split = (markdown: string, ...children: MarkdownNode[]) =>
  splitMarkdownQuotes(markdown, { type: "document", children })?.map((part) => [
    part.quote !== null,
    part.markdown,
  ]);

describe("splitMarkdownQuotes", () => {
  it("separates quotes from the text around them after multi-byte characters", () => {
    const markdown = "It’s 😀\n\n> quoted\n>\n> more\n\nafter";
    expect(
      split(
        markdown,
        leaf(markdown, "It’s 😀"),
        quote(markdown, "> quoted", [leaf(markdown, "quoted"), leaf(markdown, "more")]),
        leaf(markdown, "after"),
      ),
    ).toEqual([
      [false, "It’s 😀\n\n"],
      [true, "> quoted\n>\n> more\n"],
      [false, "\nafter"],
    ]);
  });

  it("keeps an unmarked continuation line with its quote", () => {
    const markdown = "> quoted\nstill quoted\n\nafter";
    expect(
      split(
        markdown,
        quote(markdown, "> quoted", [
          { type: "paragraph", children: [leaf(markdown, "still quoted")] },
        ]),
        leaf(markdown, "after"),
      ),
    ).toEqual([
      [true, "> quoted\nstill quoted\n"],
      [false, "\nafter"],
    ]);
  });

  it("does not pull the next paragraph into a quote that ends in open code", () => {
    const markdown = "> ```\n> code\nafter";
    expect(
      split(
        markdown,
        quote(markdown, "> ```", [leaf(markdown, "code\n", "code_block")]),
        leaf(markdown, "after"),
      ),
    ).toEqual([
      [true, "> ```\n> code\n"],
      [false, "after"],
    ]);
  });

  it("leaves the message whole when a bare fence follows quoted code", () => {
    const markdown = "> ```\n> code\n```\nafter";
    expect(
      split(
        markdown,
        quote(markdown, "> ```", [leaf(markdown, "code\n", "code_block")]),
        leaf(markdown, "after"),
      ),
    ).toBeUndefined();
  });

  it("leaves the message whole when a quoted link closes on an unmarked line", () => {
    const link = (markdown: string) =>
      quote(markdown, "> [a", [
        {
          type: "paragraph",
          children: [{ type: "link", children: [leaf(markdown, "a"), leaf(markdown, "b")] }],
        },
      ]);
    const alone = "> [a\nb](http://x.com\n)";
    expect(split(alone, link(alone))).toBeUndefined();
    const followed = "> [a\nb](http://x.com\n)\n# After";
    const heading = leaf(followed, "After", "heading");
    expect(split(followed, link(followed), heading)).toBeUndefined();
  });

  it("has nothing to split without a top-level quote", () => {
    const markdown = "- item\n  > inside";
    expect(split(markdown, { type: "list", children: [] })).toBeUndefined();
  });
});

describe("mayContainMarkdownQuote", () => {
  it("skips messages with no quote, or whose links are defined elsewhere", () => {
    expect(mayContainMarkdownQuote("a > b")).toBe(false);
    expect(mayContainMarkdownQuote("text\n> quote")).toBe(true);
    expect(mayContainMarkdownQuote("> [a]\n\n[a]: https://example.com")).toBe(false);
  });
});
