import { useMemo } from "react";
import {
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text as NativeText,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { parseMarkdownWithOptions } from "react-native-nitro-markdown/headless";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MarkdownTextPrimitive } from "@cp/mobile-markdown-text/primitive";
import type { NativeMarkdownTextStyle } from "@cp/mobile-markdown-text/types";

import { AppText as Text } from "../../components/AppText";
import { FoundationSheetSurface } from "../../components/FoundationSurfaces";
import type { PlainTextRun } from "../../lib/markdownPlainText";
import { REVIEW_MONO_FONT_FAMILY } from "../review/reviewDiffRendering";
import { selectableMessageRuns, type SelectableMessage } from "./selectableMessage";

// Fork-owned. "Select text" from a message's long-press menu. The feed draws a message as
// many text views, and a selection can't cross from one to the next. Here the whole message
// is one text view, so any stretch of it can be selected and copied.

const parseMessage = (markdown: string) =>
  parseMarkdownWithOptions(markdown, { gfm: true, html: true, math: false });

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

/**
 * The whole message as one selectable text. iOS uses a read-only multiline input because it is
 * a UITextView that scrolls itself and draws only what is on screen. The feed's text view is as
 * tall as its text and backs all of it with one bitmap, which a very long message can exhaust.
 */
function SelectableText(props: {
  readonly runs: ReadonlyArray<PlainTextRun>;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly bottomInset: number;
}) {
  const { runs, textStyle } = props;
  const { fontScale } = useWindowDimensions();
  const baseStyle = {
    color: textStyle.color,
    fontFamily: textStyle.fontFamily,
    fontSize: textStyle.fontSize,
    lineHeight: textStyle.lineHeight,
  };
  if (Platform.OS === "ios") {
    return (
      <TextInput
        // A text input can keep old attributes when only a color or size changes, and the
        // system text size can change while the sheet is open.
        key={`${textStyle.color}:${textStyle.fontSize}:${fontScale}`}
        multiline
        readOnly
        scrollEnabled
        accessibilityLabel="Message text"
        // UIKit adds the bottom safe area to the scroll range itself.
        style={[baseStyle, { flex: 1, padding: 20 }]}
      >
        {runs.map((run, index) => (
          // The runs are fixed for as long as the sheet is open.
          <NativeText key={index} style={runStyle(run, textStyle)}>
            {run.text}
          </NativeText>
        ))}
      </TextInput>
    );
  }
  return (
    <ScrollView
      className="flex-1"
      contentContainerStyle={{ padding: 20, paddingBottom: Math.max(20, props.bottomInset) }}
    >
      <MarkdownTextPrimitive
        selectable
        selectionColorClassName="accent-primary/32"
        style={baseStyle}
      >
        {runs.map((run, index) => (
          <MarkdownTextPrimitive key={index} style={runStyle(run, textStyle)}>
            {run.text}
          </MarkdownTextPrimitive>
        ))}
      </MarkdownTextPrimitive>
    </ScrollView>
  );
}

export function SelectMessageTextSheet(props: {
  readonly message: SelectableMessage;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly onClose: () => void;
}) {
  const { message, textStyle } = props;
  const insets = useSafeAreaInsets();
  const runs = useMemo(() => selectableMessageRuns(message, parseMessage), [message]);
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
        <SelectableText runs={runs} textStyle={textStyle} bottomInset={insets.bottom} />
      </FoundationSheetSurface>
    </Modal>
  );
}
