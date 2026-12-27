import {
  SelectableMarkdownText as T3SelectableMarkdownText,
  type SelectableMarkdownTextProps,
} from "@cp/mobile-markdown-text/renderer";
import { useMemo } from "react";

import { highlightCodeSnippet } from "../features/review/shikiReviewHighlighter";
import { themeColorWithAlpha } from "../lib/mobileTheme";
import { useUniwindTheme } from "../lib/useUniwindTheme";
import { MarkdownWithQuoteCopy } from "./MarkdownQuotes";

type MobileSelectableMarkdownTextProps = Omit<SelectableMarkdownTextProps, "highlightCode"> & {
  readonly pullRequestUrl?: string | null;
};

export type {
  MarkdownImageRequest,
  NativeMarkdownTextStyle,
  SelectableMarkdownSkill,
} from "@cp/mobile-markdown-text/types";

// The renderer falls back to React Native Text outside iOS, so Android can use
// the same Markdown chunking while retaining native text selection.
export function hasNativeSelectableMarkdownText(): boolean {
  return true;
}

export function SelectableMarkdownText(props: MobileSelectableMarkdownTextProps) {
  const theme = useUniwindTheme();
  const selectionColor = themeColorWithAlpha(theme["--color-primary"], 0.32);
  const selectionHandleColor = theme["--color-primary"];
  const textStyle = useMemo(
    () => ({ selectionColor, selectionHandleColor, ...props.textStyle }),
    [props.textStyle, selectionColor, selectionHandleColor],
  );
  return (
    <MarkdownWithQuoteCopy
      markdown={props.markdown}
      preserveSoftBreaks={props.preserveSoftBreaks}
      tintColor={textStyle.mutedColor}
      renderMarkdown={(part) => (
        <T3SelectableMarkdownText
          {...props}
          markdown={part}
          textStyle={textStyle}
          highlightCode={highlightCodeSnippet}
        />
      )}
    />
  );
}
