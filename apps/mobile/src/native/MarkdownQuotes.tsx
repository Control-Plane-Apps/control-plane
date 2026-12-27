import { useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { parseMarkdownWithOptions } from "react-native-nitro-markdown/headless";
import {
  nativeMarkdownChunkSpacing,
  type NativeMarkdownDocumentChunk,
} from "@cp/mobile-markdown-text/markdown";

import { CopyTextButton } from "../components/CopyTextButton";
import { markdownPlainText } from "../lib/markdownPlainText";
import { mayContainMarkdownQuote, splitMarkdownQuotes } from "../lib/markdownQuoteParts";

// Fork-owned. The quote's copy button lives here, not in modules/t3-markdown-text: the iOS
// runtime fingerprint hashes that whole directory, JavaScript included, so an edit there
// would keep over-the-air updates off installed builds.

const QUOTE_COPY_BUTTON_SIZE = 32;

/** Lays a copy button over the top right of a rendered quote, in space kept clear of its text. */
export function QuoteCopyFrame(props: {
  readonly text: string;
  readonly tintColor: string;
  readonly children: ReactNode;
}) {
  // Padding, not a row: Android misplaces flexing columns inside a shrink-to-fit bubble.
  return (
    <View
      style={{
        flexShrink: 1,
        minWidth: 0,
        minHeight: QUOTE_COPY_BUTTON_SIZE,
        paddingRight: QUOTE_COPY_BUTTON_SIZE + 4,
      }}
    >
      {props.children}
      <View style={{ position: "absolute", top: 0, right: 0 }}>
        <CopyTextButton
          accessibilityLabel="Copy quote"
          text={props.text}
          tintColor={props.tintColor}
          buttonSize={QUOTE_COPY_BUTTON_SIZE}
          iconSize={14}
        />
      </View>
    </View>
  );
}

/** Renders Markdown with a copy button on each top-level quote. */
export function MarkdownWithQuoteCopy(props: {
  readonly markdown: string;
  readonly preserveSoftBreaks?: boolean | undefined;
  readonly tintColor: string;
  readonly renderMarkdown: (markdown: string) => ReactNode;
}) {
  const { markdown, preserveSoftBreaks = false } = props;
  const parts = useMemo(() => {
    if (!mayContainMarkdownQuote(markdown)) return null;
    // The same options the native renderer parses with, so both see the same blocks.
    const document = parseMarkdownWithOptions(markdown, { gfm: true, html: true, math: false });
    const split = splitMarkdownQuotes(markdown, document);
    if (split === null) return null;
    const chunks = split.map((part): NativeMarkdownDocumentChunk => ({
      kind: part.quote ? "rich" : "selectable",
      key: String(part.start),
      node: { type: "document", children: [...part.nodes] },
    }));
    return split.map((part, index) => ({
      start: part.start,
      markdown: part.markdown,
      paddingTop: nativeMarkdownChunkSpacing(chunks[index - 1], chunks[index]!),
      quoteText: part.quote ? markdownPlainText(part.quote, { preserveSoftBreaks }) : null,
    }));
  }, [markdown, preserveSoftBreaks]);

  if (parts === null) return props.renderMarkdown(markdown);
  return (
    <View style={{ flexShrink: 1, minWidth: 0 }}>
      {parts.map((part) => (
        <View key={part.start} style={{ paddingTop: part.paddingTop }}>
          {part.quoteText === null ? (
            props.renderMarkdown(part.markdown)
          ) : (
            <QuoteCopyFrame text={part.quoteText} tintColor={props.tintColor}>
              {props.renderMarkdown(part.markdown)}
            </QuoteCopyFrame>
          )}
        </View>
      ))}
    </View>
  );
}
