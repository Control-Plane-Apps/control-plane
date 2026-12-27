import type { MarkdownNode } from "react-native-nitro-markdown/headless";
import { renderCodexDirectivesForCopy } from "@cp/client-runtime/codex-markdown-directives";

import { markdownPlainTextRuns, type PlainTextRun } from "../../lib/markdownPlainText";
import { parseReviewCommentMessageSegments } from "../review/reviewCommentSelection";

/** The message as it read when the sheet opened; a reply still streaming does not move it. */
export interface SelectableMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

/** What the "Select text" sheet shows for a message. `parse` is the app's Markdown parser. */
export function selectableMessageRuns(
  message: SelectableMessage,
  parse: (markdown: string) => MarkdownNode,
): ReadonlyArray<PlainTextRun> {
  const markdownRuns = (markdown: string) =>
    markdownPlainTextRuns(parse(markdown), { preserveSoftBreaks: message.role === "user" });
  if (message.role === "assistant") {
    return markdownRuns(renderCodexDirectivesForCopy(message.text));
  }
  // A review comment travels as markup; show what its card shows.
  return parseReviewCommentMessageSegments(message.text)
    .map((segment): ReadonlyArray<PlainTextRun> => {
      if (segment.kind === "text") return markdownRuns(segment.text);
      const { comment } = segment;
      return [
        { text: `${comment.filePath} (${comment.rangeLabel})`, bold: true },
        ...(comment.text ? [{ text: `\n${comment.text}` }] : []),
        ...(comment.diff.trim() ? [{ text: `\n${comment.diff.trimEnd()}`, code: true }] : []),
      ];
    })
    .filter((runs) => runs.length > 0)
    .flatMap((runs, index) => (index === 0 ? runs : [{ text: "\n\n" }, ...runs]));
}
