import {
  SelectableMarkdownText as T3SelectableMarkdownText,
  type SelectableMarkdownTextProps,
} from "@cp/mobile-markdown-text/renderer";

import { MarkdownWithQuoteCopy } from "./MarkdownQuotes";
import { ThreadPullRequestMarkdown } from "./ThreadPullRequestMarkdown.ios";
import { highlightCodeSnippet } from "../features/review/shikiReviewHighlighter";

type MobileSelectableMarkdownTextProps = Omit<SelectableMarkdownTextProps, "highlightCode"> & {
  readonly pullRequestUrl?: string | null;
};

export type {
  MarkdownFileContextMenu,
  MarkdownFileContextMenuAction,
  MarkdownImageRenderer,
  MarkdownImageRequest,
  NativeMarkdownTextStyle,
  SelectableMarkdownSkill,
} from "@cp/mobile-markdown-text/types";

export function hasNativeSelectableMarkdownText(): boolean {
  return true;
}

export function SelectableMarkdownText(props: MobileSelectableMarkdownTextProps) {
  const renderMarkdown = (markdown: string) => (
    <MarkdownWithQuoteCopy
      markdown={markdown}
      preserveSoftBreaks={props.preserveSoftBreaks}
      tintColor={props.textStyle.mutedColor}
      renderMarkdown={(part) => (
        <T3SelectableMarkdownText {...props} markdown={part} highlightCode={highlightCodeSnippet} />
      )}
    />
  );
  return props.pullRequestUrl !== undefined && props.onLinkPress ? (
    <ThreadPullRequestMarkdown
      markdown={props.markdown}
      repositoryUrl={props.pullRequestUrl}
      textStyle={props.textStyle}
      skills={props.skills}
      onLinkPress={props.onLinkPress}
      renderMarkdown={renderMarkdown}
    />
  ) : (
    renderMarkdown(props.markdown)
  );
}
