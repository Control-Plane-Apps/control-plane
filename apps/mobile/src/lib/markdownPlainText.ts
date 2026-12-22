import type { MarkdownNode } from "react-native-nitro-markdown/headless";
import { nativeMarkdownTextRuns } from "@cp/mobile-markdown-text/markdown";

// Markdown as the text a person would expect to paste: no asterisks, backticks,
// pipes or ">" markers. The styles only shape how the "Select text" sheet looks.

export interface PlainTextRun {
  readonly text: string;
  readonly heading?: boolean;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly strikethrough?: boolean;
  readonly code?: boolean;
  readonly link?: boolean;
  readonly quote?: boolean;
}

export interface MarkdownPlainTextOptions {
  /** Sent messages keep single newlines; agent Markdown folds them into spaces. */
  readonly preserveSoftBreaks?: boolean;
}

type RunStyle = Omit<PlainTextRun, "text">;

const STYLE_KEYS = [
  "heading",
  "bold",
  "italic",
  "strikethrough",
  "code",
  "link",
  "quote",
] as const satisfies ReadonlyArray<keyof RunStyle>;

const INLINE_TYPES = new Set<MarkdownNode["type"]>([
  "text",
  "bold",
  "italic",
  "strikethrough",
  "link",
  "image",
  "code_inline",
  "math_inline",
  "html_inline",
  "soft_break",
  "line_break",
]);

function rawText(node: MarkdownNode): string {
  return node.content ?? (node.children ?? []).map(rawText).join("");
}

/** Leaf text with entities decoded and inline HTML tags dropped, as the message shows it. */
function decodedText(content: string, type: "text" | "html_inline"): string {
  return nativeMarkdownTextRuns({ type: "paragraph", children: [{ type, content }] })
    .map((run) => run.text)
    .join("");
}

function inlineRuns(
  nodes: ReadonlyArray<MarkdownNode>,
  style: RunStyle,
  options: MarkdownPlainTextOptions,
): PlainTextRun[] {
  return nodes.flatMap((node): PlainTextRun[] => {
    const children = (extra: RunStyle) =>
      inlineRuns(node.children ?? [], { ...style, ...extra }, options);
    switch (node.type) {
      case "text":
      case "math_inline":
        return [{ ...style, text: decodedText(rawText(node), "text") }];
      case "html_inline":
        return [{ ...style, text: decodedText(rawText(node), "html_inline") }];
      case "code_inline":
        return [{ ...style, code: true, text: rawText(node) }];
      case "soft_break":
        return [{ ...style, text: options.preserveSoftBreaks ? "\n" : " " }];
      case "line_break":
        return [{ ...style, text: "\n" }];
      case "image":
        return [{ ...style, text: node.alt ?? node.title ?? rawText(node) }];
      case "bold":
        return children({ bold: true });
      case "italic":
        return children({ italic: true });
      case "strikethrough":
        return children({ strikethrough: true });
      case "link":
        return children({ link: true });
      default:
        return children({});
    }
  });
}

function joinRuns(
  groups: ReadonlyArray<ReadonlyArray<PlainTextRun>>,
  separator: string,
): PlainTextRun[] {
  const filled = groups.filter((group) => group.some((run) => run.text.length > 0));
  return filled.flatMap((group, index) =>
    index === 0 ? [...group] : [{ text: separator }, ...group],
  );
}

function listRuns(
  node: MarkdownNode,
  style: RunStyle,
  options: MarkdownPlainTextOptions,
): PlainTextRun[] {
  const start = node.start ?? 1;
  const items = (node.children ?? []).map((item, index) => {
    const marker =
      item.type === "task_list_item"
        ? item.checked
          ? "☑ "
          : "☐ "
        : node.ordered
          ? `${start + index}. `
          : "• ";
    const indent = `\n${" ".repeat(marker.length)}`;
    return [
      { ...style, text: marker },
      ...blockRuns(item.children ?? [], style, options, "\n").map((run) => ({
        ...run,
        text: run.text.replaceAll("\n", indent),
      })),
    ];
  });
  return joinRuns(items, "\n");
}

function tableRows(node: MarkdownNode): MarkdownNode[] {
  return node.type === "table_row" ? [node] : (node.children ?? []).flatMap(tableRows);
}

function blockRuns(
  nodes: ReadonlyArray<MarkdownNode>,
  style: RunStyle,
  options: MarkdownPlainTextOptions,
  separator: string,
): PlainTextRun[] {
  const blocks: PlainTextRun[][] = [];
  // Tight list items hold inline nodes directly, with no paragraph around them.
  let inline: MarkdownNode[] = [];
  const flushInline = () => {
    if (inline.length > 0) blocks.push(inlineRuns(inline, style, options));
    inline = [];
  };
  for (const node of nodes) {
    if (INLINE_TYPES.has(node.type)) {
      inline.push(node);
      continue;
    }
    flushInline();
    const children = node.children ?? [];
    switch (node.type) {
      case "heading":
        blocks.push(inlineRuns(children, { ...style, heading: true }, options));
        break;
      case "list":
        blocks.push(listRuns(node, style, options));
        break;
      case "blockquote":
        blocks.push(blockRuns(children, { ...style, quote: true }, options, "\n\n"));
        break;
      case "code_block":
        blocks.push([{ ...style, code: true, text: rawText(node).replace(/\n$/, "") }]);
        break;
      case "table":
        // Tabs paste into a spreadsheet as cells and into a message as spacing.
        blocks.push(
          joinRuns(
            tableRows(node).map((row) =>
              (row.children ?? []).flatMap((cell, index) => [
                ...(index > 0 ? [{ ...style, text: "\t" }] : []),
                ...inlineRuns(
                  cell.children ?? [],
                  cell.isHeader ? { ...style, bold: true } : style,
                  options,
                ),
              ]),
            ),
            "\n",
          ),
        );
        break;
      case "html_block":
        blocks.push([{ ...style, text: decodedText(rawText(node), "html_inline").trim() }]);
        break;
      case "math_block":
        blocks.push([{ ...style, text: rawText(node).trim() }]);
        break;
      case "horizontal_rule":
        break;
      default:
        blocks.push(
          node.type === "paragraph"
            ? inlineRuns(children, style, options)
            : blockRuns(children, style, options, separator),
        );
    }
  }
  flushInline();
  return joinRuns(blocks, separator);
}

/** Joins neighbours that look the same, so a long message stays a small number of native runs. */
function mergeRuns(runs: ReadonlyArray<PlainTextRun>): PlainTextRun[] {
  const merged: PlainTextRun[] = [];
  for (const run of runs) {
    if (run.text.length === 0) continue;
    const previous = merged.at(-1);
    if (previous && STYLE_KEYS.every((key) => previous[key] === run[key])) {
      merged[merged.length - 1] = { ...previous, text: previous.text + run.text };
    } else {
      merged.push(run);
    }
  }
  return merged;
}

export function markdownPlainTextRuns(
  node: MarkdownNode,
  options: MarkdownPlainTextOptions = {},
): ReadonlyArray<PlainTextRun> {
  return mergeRuns(blockRuns(node.children ?? [], {}, options, "\n\n"));
}

/** What a quote's copy button writes. */
export function markdownPlainText(
  node: MarkdownNode,
  options: MarkdownPlainTextOptions = {},
): string {
  return markdownPlainTextRuns(node, options)
    .map((run) => run.text)
    .join("");
}
