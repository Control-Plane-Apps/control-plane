import type { Root } from "mdast";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import type { Plugin } from "unified";
import { describe, expect, it } from "vite-plus/test";

import { remarkCodexDirectives } from "@cp/client-runtime/codex-markdown-directives";
import { remarkGithubAlerts } from "./markdown-github-alerts";
import { createIncrementalMarkdownPlugin } from "./markdown-incremental";
import { remarkNormalizeListItemIndentation } from "./markdown-list-indentation";

function render(
  source: string,
  incremental?: Plugin<[], Root>,
  parsedSources?: string[],
  lineBreaks = false,
) {
  let tree: Root | undefined;
  const observeParsing: Plugin<[], Root> = function () {
    const original = this.parser;
    if (original) {
      this.parser = (text, file) => {
        parsedSources?.push(text);
        return original(text, file);
      };
    }
  };
  const capture: Plugin<[], Root> = () => (root) => {
    tree = structuredClone(root);
  };
  const html = renderToStaticMarkup(
    <ReactMarkdown
      remarkPlugins={[
        observeParsing,
        capture,
        remarkGfm,
        remarkGithubAlerts,
        remarkNormalizeListItemIndentation,
        remarkCodexDirectives,
        ...(lineBreaks ? [remarkBreaks] : []),
        ...(incremental ? [incremental] : []),
      ]}
      rehypePlugins={[rehypeRaw, rehypeSanitize]}
    >
      {source}
    </ReactMarkdown>,
  );
  return { html, tree };
}

const prefix = "# Before\n\n```ts\nconst values = [1, 2];\n```\n\n";

describe("incremental Markdown parsing", () => {
  it("keeps the document prefix cached when list recovery parses contain fences", () => {
    const source =
      prefix +
      "-       first block\n\n        ```ts\n        const nested = 1;\n        ```\n\n        tail";
    const incremental = createIncrementalMarkdownPlugin();
    const parsedSources: string[] = [];
    expect(render(source, incremental, parsedSources)).toEqual(render(source));
    parsedSources.length = 0;
    const next = source + " more";
    expect(render(next, incremental, parsedSources)).toEqual(render(next));
    expect(parsedSources).not.toContain(next);
    expect(parsedSources.some((text) => text.startsWith("cp-markdown-inline-prefix:"))).toBe(true);
  });

  it.each([
    "a\n===\n\nb\n---\n",
    "- first\n\n  continued\n\n- next\n",
    "> quoted\n>\n> ```js\n> abc\n> ```\n\nend",
    "<div>\nhello\n\n</div>\n\nend",
    "[ref]\n\n[ref]: /later",
    "a[^x]\n\n[^x]: note",
    "a | b\n--|--\na | b\n",
    "```\na\n```\n\nnext\n\n~~~\nb\n~~~\n\nmore",
    "\n\n\tcode\n\nmore",
    "text <https://example.com> *bold*",
    "> [!NOTE]\n> alert\n\n- [ ] task",
    "\uFEFFtext after a byte-order mark",
  ])("preserves the parse tree, positions, and HTML while streaming %j", (tail) => {
    const source = prefix + tail;
    const incremental = createIncrementalMarkdownPlugin();
    for (let end = 0; end <= source.length; end++) {
      const text = source.slice(0, end);
      expect(render(text, incremental), `prefix ${end}`).toEqual(render(text));
    }
  });

  it.each(["\r\n", "\r"])("preserves partial %j line endings", (newline) => {
    const source = (prefix + "next\n\n```\nlast\n```\n\nend").replaceAll("\n", newline);
    const incremental = createIncrementalMarkdownPlugin();
    for (let end = 0; end <= source.length; end++) {
      const text = source.slice(0, end);
      expect(render(text, incremental)).toEqual(render(text));
    }
  });

  it("updates earlier references when definitions arrive after the cached prefix", () => {
    const before = "[later] and footnote[^note]\n\n" + prefix;
    const incremental = createIncrementalMarkdownPlugin();
    for (const tail of ["text", "[later]: /target", "[later]: /target\n\n[^note]: a note"]) {
      expect(render(before + tail, incremental)).toEqual(render(before + tail));
    }
  });

  it("handles edits, replacements, and repeated renders without leaking transformed nodes", () => {
    const incremental = createIncrementalMarkdownPlugin();
    const documents = [
      prefix + "- first\n - second",
      prefix + "> [!NOTE]\n> transformed alert",
      prefix + "plain text",
      "replacement without fences",
      prefix.replace("Before", "Edited") + "edited prefix",
      prefix + "plain text",
      prefix + "plain text",
    ];
    for (const document of documents) {
      expect(render(document, incremental)).toEqual(render(document));
    }
  });

  it.each([
    ["- a\n\nend\n", "- a\n\n- b\n\nc"],
    ["1. a\n\nend\n", "1. a\n\n2. b"],
  ])("does not reuse a list when the line after it is replaced: %j", (before, after) => {
    const incremental = createIncrementalMarkdownPlugin();
    for (const document of [before, after]) {
      expect(render(document, incremental)).toEqual(render(document));
    }
  });

  it("does not freeze unclosed, nested, indented, or mismatched fences", () => {
    const prefixes = [
      "```\nopen\n\n",
      "````\n```\n\n",
      "> ```\n> code\n> ```\n\n",
      "- ```\n  code\n  ```\n\n",
      "    ```\n    code\n    ```\n\n",
      "<script>\n```\ncode\n```\n\n",
    ];
    for (const start of prefixes) {
      const incremental = createIncrementalMarkdownPlugin();
      for (const tail of ["", "text", "\n```\n", "\n```\n\nnext"]) {
        expect(render(start + tail, incremental)).toEqual(render(start + tail));
      }
    }
  });

  it.each([
    ["a paragraph", "One *two*.\n\n", "The end"],
    ["a code block", "```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n", "The end"],
    // The last line could still become the next list item.
    ["a list", "Before.\n\n", "- one\n- two\n\nThe end"],
  ])("parses only the unfinished end after %s", (_name, completed, end) => {
    const source = `# Title\n\nFirst.\n\n${completed}${end}`;
    const incremental = createIncrementalMarkdownPlugin();
    const parsedSources: string[] = [];
    render(source, incremental, parsedSources);
    parsedSources.length = 0;
    const next = `${source} grows`;
    expect(render(next, incremental, parsedSources)).toEqual(render(next));
    expect(parsedSources).toEqual([`${end} grows`]);
  });

  it("parses a document with definitions once per update", () => {
    const incremental = createIncrementalMarkdownPlugin();
    const source = "First [ref].\n\nSecond.\n\nThird.\n\n";
    const parsedSources: string[] = [];
    render(source, incremental, parsedSources);
    render(`${source}[ref]: /target\n\n`, incremental, parsedSources);
    parsedSources.length = 0;
    const next = `${source}[ref]: /target\n\nMore`;
    expect(render(next, incremental, parsedSources)).toEqual(render(next));
    expect(parsedSources).toEqual([next]);
  });

  const paragraph = "First paragraph.\n\n";
  it.each([
    ["list turning loose", "- a\n- b\n\n- c\n\n  more\n\nend\n\nend"],
    ["numbered list resuming after a blank line", "1. a\n\n2. b\n\n10. c\n\nend\n\nend"],
    ["list marker change", "- a\n\n* b\n\n+ c\n\n1) d\n\n1. e\n\nend"],
    ["empty list items", "-\n\n  a\n\n-\n\n    b\n\n- [ ] c\n\nend"],
    ["nested lists and code", "- a\n\n  - b\n\n        code\n\n  c\n\n d\n\nend"],
    ["over-indented list item", "-       a\n\n        ```\n        b\n        ```\n\nend\n\nend"],
    ["indented code with blank lines", "    a\n\n\n    b\n\n\tc\n\n   d\n\nend"],
    ["lazy continuation", "> a\nb\n\n> c\n\n- d\ne\n\nf\n\nend"],
    ["heading marker that becomes text", "a\n#b\n\nc\n>\n\nend"],
    ["setext headings", "a\nb\n===\n\nc\n---\n\n---\n\nd\n\n===\n\nend"],
    ["tables", "| a | b |\n|---|---|\n| c | d |\n\n| e | f |\n\ng | h\n--|--\n\nend"],
    [
      "HTML past blank lines",
      "<div>\n\na\n\n</div>\n\n<!-- b\n\nc -->\n\n<pre>\n\nd\n\n</pre>\n\nend",
    ],
    ["details", "<details>\n<summary>a</summary>\n\nb\n\n- c\n\n</details>\n\nend\n\nend"],
    ["unclosed HTML", "<script>\n\na\n\nb\n\n"],
    ["fences", "```\na\n\nb\n\n~~~\n\n```\n\n  ~~~~ts\nc\n\n~~~\n\n~~~~\n\nend\n\n```\n\nd"],
    ["emphasis across blocks", "**a\n\nb** *c\n\nd* `e\n\nf` ~~g~~\n\nend"],
    ["late link definition", "[a] and ![b][a]\n\nc\n\n[a]: /d\n\ne\n\n[a]: /f\n\nend"],
    ["definition that stops being one", "[a]\n\nb\n\n[a]: /c d\n\ne\n\nend"],
    ["definitions in containers", "[a] [b]\n\nc\n\n> [a]: /d\n\n- [b]: /e\n\nend"],
    ["footnotes", "a[^b]\n\nc\n\n[^b]: d\n\n    e\n\nf\n\nend"],
    ["alerts", "> [!NOTE]\n> a\n\n> [!TIP]\n>\n> b\n\nend\n\nend"],
    ["line breaks", "a\nb  \nc\\\nd\n\ne\nf\n\nend"],
    ["list number after indented code", "    a\n\n3) b\n\nend\n\nend"],
    ["indented code after an empty list item", "-\n\n     a\n\n\tb\n\nend\n\nend"],
    ["emoji", "👩‍💻 a **👍🏽**\n\n🎉\n\n- 🇫🇷\n\nend"],
    ["whitespace-only lines", "a\n  \nb\n\t\n   c\n\u00a0\nd\n\n \u00a0e\n\nend"],
    [
      "directives",
      '::artifact-template{artifact_kind="document"}\n\na :codex-file-citation{path="b"}\n\n:::c\n\nd\n\n:::\n\nend',
    ],
    ["byte-order mark", "a\n\nb\n\n\uFEFFc\n\nend\n\nend"],
    // Looking back for "\n" would take the indented code for the fence above it.
    ["CR before indented code", "```\ra\r```\r\r    b\n\n3) c\n\nend"],
    ["CRLF arriving late", "a\n\nb\n\nc\r\n\r\nd\r\n\r\nend"],
  ])("matches a full parse at every prefix: %s", (_name, tail) => {
    const source = paragraph + tail;
    for (const lineBreaks of [false, true]) {
      const incremental = createIncrementalMarkdownPlugin();
      // Slicing by UTF-16 unit also cuts inside markers, CRLF pairs and emoji.
      for (let end = 0; end <= source.length; end++) {
        const text = source.slice(0, end);
        expect(render(text, incremental, undefined, lineBreaks), `prefix ${end}`).toEqual(
          render(text, undefined, undefined, lineBreaks),
        );
      }
    }
  });

  it("matches a full parse of generated documents cut at random points", () => {
    let seed = 20261228;
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 8) % limit;
    };
    const indents = ["", "", "", "", " ", "  ", "   ", "    ", "\t", "> ", "- ", "  - ", "1. "];
    const contents = [
      ..."- |* |-|1. a|2. b|3) c|> d|>|# e|===|---|***|```|````|~~~|```ts".split("|"),
      ..."<div>|</div>|<!--|-->|<pre>|</pre>|<b>f|[ ] g|[x] h|**i|j**|`k|a_b_|l  |m\\".split("|"),
      ..."https://example.com|<https://example.com>|[!NOTE]|👩‍💻|text|$$|[r] [^n]|n[^n]".split("|"),
      "| a | b |",
      "|---|---|",
      "| c |",
      ":::",
      "\u00a0",
      "    code",
    ];
    const rare = ["[r]: /url", "[^n]: note", "x\r", "\uFEFFy"];
    for (let round = 0; round < 60; round++) {
      let source = "";
      const lines = 4 + random(16);
      for (let line = 0; line < lines; line++) {
        const pool = random(40) === 0 ? rare : contents;
        source += indents[random(indents.length)]! + pool[random(pool.length)]!;
        source += random(2) === 0 ? "\n\n" : "\n";
      }
      const incremental = createIncrementalMarkdownPlugin();
      for (let end = 0; end < source.length;) {
        end = Math.min(source.length, end + 1 + random(12));
        const text = source.slice(0, end);
        expect(render(text, incremental), JSON.stringify(text)).toEqual(render(text));
      }
    }
  });
});
