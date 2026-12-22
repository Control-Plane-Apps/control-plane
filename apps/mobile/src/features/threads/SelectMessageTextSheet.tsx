import { useMemo } from "react";
import { Modal, Platform, Pressable, ScrollView, View } from "react-native";
import { parseMarkdownWithOptions } from "react-native-nitro-markdown/headless";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { renderCodexDirectivesForCopy } from "@cp/client-runtime/codex-markdown-directives";
import { MarkdownTextPrimitive } from "@cp/mobile-markdown-text/primitive";
import type { NativeMarkdownTextStyle } from "@cp/mobile-markdown-text/types";

import { AppText as Text } from "../../components/AppText";
import { FoundationSheetSurface } from "../../components/FoundationSurfaces";
import { markdownPlainTextRuns, type PlainTextRun } from "../../lib/markdownPlainText";
import { parseReviewCommentMessageSegments } from "../review/reviewCommentSelection";
import { REVIEW_MONO_FONT_FAMILY } from "../review/reviewDiffRendering";

// Fork-owned. "Select text" from a message's long-press menu. The feed draws a message as
// many text views, and a selection can't cross from one to the next. Here the whole message
// is one text view, so any stretch of it can be selected and copied.

/** The message as it read when the sheet opened; a reply still streaming does not move it. */
export interface SelectableMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

function selectableMessageRuns(message: SelectableMessage): ReadonlyArray<PlainTextRun> {
  const markdownRuns = (markdown: string) =>
    markdownPlainTextRuns(
      parseMarkdownWithOptions(markdown, { gfm: true, html: true, math: false }),
      { preserveSoftBreaks: message.role === "user" },
    );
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

function runStyle(run: PlainTextRun, style: NativeMarkdownTextStyle) {
  const strong = run.heading || run.bold;
  return {
    color: run.link
      ? style.linkColor
      : run.code
        ? style.codeColor
        : strong
          ? style.strongColor
          : style.color,
    fontFamily: run.code
      ? REVIEW_MONO_FONT_FAMILY
      : strong
        ? style.boldFontFamily
        : style.fontFamily,
    fontSize: run.code
      ? Math.max(12, style.fontSize - 2)
      : run.heading
        ? (style.headingFontSizes?.[2] ?? style.fontSize)
        : style.fontSize,
    fontWeight: strong ? ("700" as const) : ("400" as const),
    fontStyle: run.italic || run.quote ? ("italic" as const) : ("normal" as const),
    textDecorationLine: run.strikethrough ? ("line-through" as const) : ("none" as const),
  };
}

export function SelectMessageTextSheet(props: {
  readonly message: SelectableMessage;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly onClose: () => void;
}) {
  const { message, textStyle } = props;
  const insets = useSafeAreaInsets();
  const runs = useMemo(() => selectableMessageRuns(message), [message]);
  return (
    <Modal
      animationType="slide"
      presentationStyle="pageSheet"
      allowSwipeDismissal
      onRequestClose={props.onClose}
    >
      <FoundationSheetSurface
        style={{ flex: 1, paddingTop: Platform.OS === "android" ? insets.top : 0 }}
      >
        <View className="flex-row items-center justify-between gap-3 border-b border-border px-4 pb-2 pt-4">
          <Text
            accessibilityRole="header"
            className="min-w-0 flex-1 text-base font-t3-semibold text-foreground"
          >
            Select text
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close select text"
            onPress={props.onClose}
            className="min-h-11 justify-center px-3"
          >
            <Text className="text-foreground">Done</Text>
          </Pressable>
        </View>
        <ScrollView
          className="flex-1"
          contentContainerStyle={{ padding: 20, paddingBottom: Math.max(20, insets.bottom) }}
        >
          <MarkdownTextPrimitive
            // The native text view keeps old colors when only a color changes.
            key={`${textStyle.color}:${textStyle.fontSize}`}
            uiTextView
            selectable
            selectionColorClassName={Platform.OS === "android" ? "accent-primary/32" : undefined}
            style={{
              color: textStyle.color,
              fontFamily: textStyle.fontFamily,
              fontSize: textStyle.fontSize,
              lineHeight: textStyle.lineHeight,
            }}
          >
            {runs.map((run, index) => (
              // The runs are fixed for as long as the sheet is open.
              <MarkdownTextPrimitive key={index} style={runStyle(run, textStyle)}>
                {run.text}
              </MarkdownTextPrimitive>
            ))}
          </MarkdownTextPrimitive>
        </ScrollView>
      </FoundationSheetSurface>
    </Modal>
  );
}
