import { parseChangeRequestUrl, siblingPullRequestUrl } from "@t3tools/shared/changeRequestUrl";
import {
  nativeMarkdownDocumentRuns,
  type NativeMarkdownTextRun,
} from "@t3tools/mobile-markdown-text/markdown";

import type { MarkdownNode } from "react-native-nitro-markdown/headless";
import type { SelectableMarkdownSkill } from "@t3tools/mobile-markdown-text/types";

const supportedNodes = new Set<MarkdownNode["type"]>([
  "paragraph",
  "list",
  "list_item",
  "text",
  "bold",
  "italic",
  "strikethrough",
  "link",
  "code_inline",
  "soft_break",
  "line_break",
]);

function supportsNode(node: MarkdownNode): boolean {
  return supportedNodes.has(node.type) && (node.children ?? []).every(supportsNode);
}

// MD4C opens a top-level list after the first marker. Its closer can point
// to the previous blank line, including offset zero after a nested list.
export function threadListSourceRange(bytes: Uint8Array, begin: number, nextBegin?: number) {
  function lineStart(offset: number) {
    let start = offset;
    while (start > 0 && bytes[start - 1] !== 10 && bytes[start - 1] !== 13) start--;
    return start;
  }
  return {
    start: lineStart(begin),
    end: nextBegin === undefined ? bytes.length : lineStart(nextBegin),
  };
}

export function threadPullRequestBlockRuns(
  node: MarkdownNode,
  repositoryUrl: string | null,
  skills?: ReadonlyArray<SelectableMarkdownSkill>,
): ThreadTextRun[] | null {
  if ((node.type !== "paragraph" && node.type !== "list") || !supportsNode(node)) return null;
  const runs = linkThreadPullRequests(nativeMarkdownDocumentRuns(node, skills), repositoryUrl);
  if (runs.some((run) => run.fileIcon || run.skillName || (run.href && !run.pullRequestHref)))
    return null;
  return runs.some((run) => run.pullRequestHref) ? runs : null;
}

export type ThreadTextRun = NativeMarkdownTextRun & { readonly pullRequestHref?: string };

export function linkThreadPullRequests(
  runs: ReadonlyArray<NativeMarkdownTextRun>,
  repositoryUrl: string | null,
): ThreadTextRun[] {
  return runs.flatMap((run): ThreadTextRun[] => {
    if (run.href) {
      return run.externalHost && parseChangeRequestUrl(run.href)
        ? [{ ...run, pullRequestHref: run.href }]
        : [run];
    }
    if (
      !repositoryUrl ||
      run.code ||
      run.skillName ||
      run.fileIcon ||
      (run.role && run.role !== "body" && run.role !== "heading")
    )
      return [run];
    const parts: ThreadTextRun[] = [];
    let offset = 0;
    for (const match of run.text.matchAll(/(^|[^\p{L}\p{N}_/#&])#([1-9]\d*)\b/gu)) {
      const start = match.index + match[1]!.length;
      const href = siblingPullRequestUrl(repositoryUrl, Number(match[2]));
      if (!href) continue;
      if (start > offset) parts.push({ ...run, text: run.text.slice(offset, start) });
      parts.push({ ...run, text: `#${match[2]}`, pullRequestHref: href });
      offset = match.index + match[0].length;
    }
    if (!offset) return [run];
    if (offset < run.text.length) parts.push({ ...run, text: run.text.slice(offset) });
    return parts;
  });
}

/** Each PR attachment occupies a single native UTF-16 unit. Restore its label on selection copy. */
export function pullRequestCopyRanges(runs: ThreadTextRun[]) {
  let offset = 0;
  return runs.flatMap((run) => {
    const start = offset;
    offset += run.pullRequestHref ? 1 : run.text.length;
    return run.pullRequestHref ? [{ start, end: offset, text: run.text }] : [];
  });
}
