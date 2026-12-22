import { useReplyTitle } from "./ComposerReplyBar";
import type { ParsedQuoteReply, ParsedStatusReply } from "@cp/contracts";
import * as Haptics from "expo-haptics";
import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import {
  ActionSheetIOS,
  Alert,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type AccessibilityActionEvent,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";

import { AppGlyph } from "../../components/AppSymbolGlyph";
import { AppText as Text } from "../../components/AppText";

// Fork-owned. Quote-reply in the thread feed: swipe a message right (or pick
// Reply from its long-press menu) to quote it in the composer; a sent reply's
// bubble shows the quote, and tapping it jumps back to the original.

/** Past this, a released swipe starts a reply. */
const REPLY_SWIPE_THRESHOLD = 56;
/** The row follows the finger up to here, with resistance past the threshold. */
const REPLY_SWIPE_MAX = 84;
const HIGHLIGHT_HOLD_MS = 900;

export interface QuoteReplyFeedActions {
  /** Starts a whole-message reply to a loaded message. */
  readonly startReply: (messageId: string) => void;
  /** The author name a sent quote shows, and whether its original is loaded. */
  readonly resolveQuote: (quote: ParsedQuoteReply) => {
    readonly displayLabel: string;
    readonly canJump: boolean;
  };
  readonly jumpToMessage: (messageId: string) => void;
}

export const QuoteReplyFeedContext = createContext<QuoteReplyFeedActions | null>(null);

/** The message briefly flashed after a jump; `token` restarts the flash on a repeat tap. */
export const QuoteReplyHighlightContext = createContext<{
  readonly messageId: string;
  readonly token: number;
} | null>(null);

interface MessageActionHandlers {
  readonly onReply: (() => void) | null;
  readonly onCopy: (() => void) | null;
  readonly onSelectText: (() => void) | null;
}

function messageActions(input: MessageActionHandlers) {
  return [
    ...(input.onReply ? [{ name: "reply", label: "Reply", run: input.onReply }] : []),
    ...(input.onCopy ? [{ name: "copy", label: "Copy", run: input.onCopy }] : []),
    ...(input.onSelectText
      ? [{ name: "select-text", label: "Select text", run: input.onSelectText }]
      : []),
  ];
}

/** The long-press menu's actions as screen reader actions, for the same pressable. */
export function messageAccessibilityActions(input: MessageActionHandlers) {
  const actions = messageActions(input);
  return {
    accessibilityActions: actions.map(({ name, label }) => ({ name, label })),
    onAccessibilityAction: (event: AccessibilityActionEvent) =>
      actions.find((action) => action.name === event.nativeEvent.actionName)?.run(),
  };
}

/** Long-press actions for a message: Reply, Copy, Select text. A native sheet, not a context menu, so
 *  it never competes with the selectable text's own long-press selection. */
export function showMessageActions(input: MessageActionHandlers): void {
  const actions = messageActions(input);
  if (actions.length === 0) return;
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
  if (Platform.OS === "ios") {
    ActionSheetIOS.showActionSheetWithOptions(
      {
        options: [...actions.map((action) => action.label), "Cancel"],
        cancelButtonIndex: actions.length,
      },
      (index) => actions[index]?.run(),
    );
    return;
  }
  // Android alerts show at most three buttons, so a full menu closes by tapping outside it.
  Alert.alert(
    "Message",
    undefined,
    [
      ...actions.map((action) => ({ text: action.label, onPress: action.run })),
      ...(actions.length < 3 ? [{ text: "Cancel", style: "cancel" as const }] : []),
    ],
    { cancelable: true },
  );
}

function replyHaptic() {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
}

/**
 * A feed message that can be swiped right to reply, and flashes when a quote
 * jumps to it. Vertical movement fails the pan, so the list scrolls as before.
 */
export function QuoteReplySwipeRow(props: {
  readonly messageId: string;
  readonly iconColor: string | import("react-native").ColorValue;
  readonly children: ReactNode;
}) {
  const actions = useContext(QuoteReplyFeedContext);
  const highlight = useContext(QuoteReplyHighlightContext);
  const translateX = useSharedValue(0);
  const armed = useSharedValue(false);
  const flash = useSharedValue(0);
  const { messageId } = props;
  const startReply = actions?.startReply;

  const highlightToken = highlight?.messageId === messageId ? highlight.token : null;
  useEffect(() => {
    if (highlightToken === null) return;
    flash.set(
      withSequence(
        withTiming(1, { duration: 160 }),
        withDelay(HIGHLIGHT_HOLD_MS, withTiming(0, { duration: 320 })),
      ),
    );
  }, [flash, highlightToken]);

  const gesture = useMemo(() => {
    const onReply = () => startReply?.(messageId);
    return (
      Gesture.Pan()
        .enabled(startReply !== undefined)
        // Rightward only; leave the screen edge to the back gesture.
        .activeOffsetX(16)
        .failOffsetX(-12)
        .failOffsetY([-10, 10])
        .hitSlop({ left: -12 })
        .onUpdate((event) => {
          const x = Math.max(0, event.translationX);
          translateX.set(
            x <= REPLY_SWIPE_THRESHOLD
              ? x
              : Math.min(
                  REPLY_SWIPE_MAX,
                  REPLY_SWIPE_THRESHOLD + (x - REPLY_SWIPE_THRESHOLD) * 0.35,
                ),
          );
          const past = x >= REPLY_SWIPE_THRESHOLD;
          if (past !== armed.get()) {
            armed.set(past);
            if (past) runOnJS(replyHaptic)();
          }
        })
        .onEnd(() => {
          if (armed.get()) runOnJS(onReply)();
        })
        .onFinalize(() => {
          armed.set(false);
          translateX.set(withSpring(0, { damping: 22, stiffness: 260, mass: 0.6 }));
        })
    );
  }, [armed, messageId, startReply, translateX]);

  const rowStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.get() }],
  }));
  const iconStyle = useAnimatedStyle(() => {
    const progress = Math.min(1, translateX.get() / REPLY_SWIPE_THRESHOLD);
    return {
      opacity: progress,
      transform: [{ scale: interpolate(progress, [0, 1], [0.6, 1]) }],
    };
  });
  const flashStyle = useAnimatedStyle(() => ({ opacity: flash.get() * 0.14 }));

  return (
    <View testID={`thread-message-${messageId}`}>
      <Animated.View
        pointerEvents="none"
        className="rounded-2xl bg-primary"
        style={[StyleSheet.absoluteFill, styles.flash, flashStyle]}
      />
      <Animated.View
        pointerEvents="none"
        style={[styles.replyIcon, iconStyle]}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <View className="size-8 items-center justify-center rounded-full bg-secondary">
          <AppGlyph name="reply" size={16} color={props.iconColor} />
        </View>
      </Animated.View>
      <GestureDetector gesture={gesture}>
        <Animated.View
          style={rowStyle}
          accessibilityActions={startReply ? [{ name: "reply", label: "Reply" }] : undefined}
          onAccessibilityAction={(event) => {
            if (event.nativeEvent.actionName === "reply") startReply?.(messageId);
          }}
        >
          {props.children}
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

/** Caption above a reply. Message quotes retain their jump to the original. */
export function SentReplyLine(props: {
  status: ParsedStatusReply | null;
  quote: ParsedQuoteReply | null;
}) {
  const actions = useContext(QuoteReplyFeedContext);
  const resolvedTitle = useReplyTitle(props.status);
  const title =
    props.status?.statusId && props.status.revision === undefined
      ? props.status.title
      : resolvedTitle;
  const quote = props.quote;
  const jump =
    quote && actions?.resolveQuote(quote).canJump
      ? () => actions.jumpToMessage(quote.messageId)
      : undefined;
  return (
    <Pressable
      accessibilityRole={jump ? "button" : "text"}
      accessibilityLabel={`Reply to ${title}`}
      accessibilityHint={jump ? "Shows the original message" : undefined}
      disabled={!jump}
      onPress={jump}
      className="max-w-full pb-1"
    >
      <Text className="text-[13px] text-foreground-muted" numberOfLines={1}>
        ↩ {title}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flash: { marginHorizontal: -6, opacity: 0 },
  replyIcon: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    justifyContent: "center",
  },
});
