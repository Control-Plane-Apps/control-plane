import { type ReactNode, useMemo } from "react";
import { View } from "react-native";
import { parseMarkdownWithOptions } from "react-native-nitro-markdown/headless";
import { MarkdownTextPrimitive } from "@t3tools/mobile-markdown-text/primitive";
import type {
  NativeMarkdownTextStyle,
  SelectableMarkdownSkill,
} from "@t3tools/mobile-markdown-text/types";
import {
  threadListSourceRange,
  threadPullRequestBlockRuns,
  pullRequestCopyRanges,
  type ThreadTextRun,
} from "../lib/threadPullRequestRuns";

type Part =
  | { start: number; markdown: string }
  | { start: number; runs: Array<ThreadTextRun & { start: number }> };

function renderParts(
  markdown: string,
  repositoryUrl: string | null,
  skills?: ReadonlyArray<SelectableMarkdownSkill>,
): Part[] {
  if (!/#\d+|\/pulls?\/|merge_requests\/|pull-requests\/|pullrequest\//i.test(markdown)) return [];
  // Splitting a document with reference definitions would change the scope of its links.
  if (/^ {0,3}\[[^\]]+\]:/m.test(markdown)) return [];
  const document = parseMarkdownWithOptions(markdown, { gfm: true, html: true, math: false });
  // MD4C offsets index UTF-8 bytes. A curly apostrophe before a link must not shift its source boundary.
  const bytes = new TextEncoder().encode(markdown);
  const decoder = new TextDecoder();
  const parts: Part[] = [];
  let cursor = 0;
  const blocks = document.children ?? [];
  for (const [index, node] of blocks.entries()) {
    if (node.beg === undefined || node.end === undefined) continue;
    const runs = threadPullRequestBlockRuns(node, repositoryUrl, skills);
    if (!runs) continue;
    const next = blocks[index + 1];
    if (node.type === "list" && next && next.beg === undefined) continue;
    const range =
      node.type === "list"
        ? threadListSourceRange(bytes, node.beg, next?.beg)
        : { start: node.beg, end: node.end };
    if (range.start < cursor || range.end <= range.start) continue;
    const pending = decoder.decode(bytes.subarray(cursor, range.start));
    if (pending.trim()) parts.push({ start: cursor, markdown: pending });
    let textOffset = 0;
    parts.push({
      start: range.start,
      runs: runs
        .filter((run) => run.text.length > 0)
        .map((run) => {
          const start = textOffset;
          textOffset += run.text.length;
          return { ...run, start };
        }),
    });
    cursor = range.end;
  }
  if (parts.length) {
    const tail = decoder.decode(bytes.subarray(cursor));
    if (tail.trim()) parts.push({ start: cursor, markdown: tail });
  }
  return parts;
}

export function ThreadPullRequestMarkdown(props: {
  markdown: string;
  repositoryUrl: string | null;
  textStyle: NativeMarkdownTextStyle;
  skills?: ReadonlyArray<SelectableMarkdownSkill> | undefined;
  onLinkPress: (href: string) => void;
  renderMarkdown: (markdown: string) => ReactNode;
}) {
  const parts = useMemo(
    () => renderParts(props.markdown, props.repositoryUrl, props.skills),
    [props.markdown, props.repositoryUrl, props.skills],
  );
  if (!parts.length) return props.renderMarkdown(props.markdown);
  const style = props.textStyle;
  return (
    <View style={{ flexShrink: 1, minWidth: 0, gap: 14 }}>
      {parts.map((part) =>
        "markdown" in part ? (
          <View key={part.start}>{props.renderMarkdown(part.markdown)}</View>
        ) : (
          <MarkdownTextPrimitive
            key={`${part.start}:${style.color}:${style.linkColor}`}
            selectable
            uiTextView
            contextClipboardConfig={JSON.stringify({
              fragment: "",
              ranges: pullRequestCopyRanges(part.runs),
            })}
            style={{
              fontFamily: style.fontFamily,
              fontSize: style.fontSize,
              lineHeight: style.lineHeight,
              color: style.color,
            }}
          >
            {part.runs.map((run) => {
              const href = run.pullRequestHref ?? run.href;
              const chip = run.pullRequestHref
                ? {
                    symbol: "git-pull-request",
                    accent: style.linkColor,
                    foreground: style.linkColor,
                    border: "transparent",
                    interactive: true,
                    label: run.text,
                    fontSize: style.fontSize * 0.9,
                  }
                : null;
              return (
                <MarkdownTextPrimitive
                  key={run.start}
                  nativeID={chip ? `t3-chip:${JSON.stringify(chip)}` : undefined}
                  onPress={href ? () => props.onLinkPress(href) : undefined}
                  style={{
                    fontFamily: run.code
                      ? "GeistMono-Regular"
                      : run.bold
                        ? style.boldFontFamily
                        : style.fontFamily,
                    ...(run.headIndent !== undefined
                      ? {
                          shadowColor: "transparent",
                          shadowOffset: {
                            width: run.firstLineHeadIndent ?? 0,
                            height: run.headIndent,
                          },
                          shadowRadius: 1000 + (run.paragraphSpacing ?? 0),
                        }
                      : {}),
                    fontStyle: run.italic ? "italic" : "normal",
                    color: href
                      ? style.linkColor
                      : run.code
                        ? style.inlineCodeColor
                        : run.bold
                          ? style.strongColor
                          : style.color,
                    textDecorationLine: run.strikethrough
                      ? "line-through"
                      : href && !chip
                        ? "underline"
                        : "none",
                  }}
                >
                  {chip ? "\u200B" : run.text}
                </MarkdownTextPrimitive>
              );
            })}
          </MarkdownTextPrimitive>
        ),
      )}
    </View>
  );
}
