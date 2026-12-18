import { useEffect, type ReactNode } from "react";
import { Pressable, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";

import { useResolveClassNames } from "uniwind";

import { SymbolView, type AppSymbolName } from "../../components/AppSymbol";
import { AppGlyph, type AppGlyphName } from "../../components/AppSymbolGlyph";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { useTaskPalette } from "../tasks/taskUi";

// Fork-owned. The ChatGPT look's building blocks for Status, Summary, Make
// decisions and Tasks on phone: floating round header buttons, 44pt pills, the
// raised answer card and the working dot.

/** The soft lift every floating control and raised card wears (card-shadow token). */
export function useRaisedShadow(): ViewStyle {
  const resolved = useResolveClassNames("bg-card-shadow") as { backgroundColor?: unknown };
  const color =
    typeof resolved.backgroundColor === "string" ? resolved.backgroundColor : "rgba(0,0,0,0.06)";
  return { boxShadow: `0px 6px 24px ${color}` };
}

/** A 44pt round header control: close, refresh, filter. */
export function HeaderCircleButton(props: {
  readonly label: string;
  readonly icon?: AppSymbolName;
  /** A glyph from the ChatGPT look set; wins over `icon`. */
  readonly glyph?: AppGlyphName;
  readonly onPress?: () => void;
  readonly disabled?: boolean;
  readonly children?: ReactNode;
}) {
  const shadow = useRaisedShadow();
  const body = (
    <View
      className="size-11 items-center justify-center rounded-full border border-border bg-card"
      style={shadow}
    >
      {props.children ??
        (props.glyph ? (
          <AppGlyph name={props.glyph} size={20} colorClassName="accent-foreground" />
        ) : props.icon ? (
          <SymbolView
            name={props.icon}
            size={19}
            tintColorClassName="accent-foreground"
            type="monochrome"
          />
        ) : null)}
    </View>
  );
  if (props.onPress === undefined) return body;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      hitSlop={4}
      onPress={props.onPress}
      style={({ pressed }) => ({ opacity: props.disabled ? 0.45 : pressed ? 0.6 : 1 })}
    >
      {body}
    </Pressable>
  );
}

/** Header row: round control left, centered title, round control right. */
export function FloatingHeader(props: {
  readonly title: ReactNode;
  readonly left?: ReactNode;
  readonly right?: ReactNode;
}) {
  return (
    <View className="h-[76px] flex-row items-center px-4">
      <View className="w-11">{props.left}</View>
      <View className="flex-1 flex-row items-center justify-center gap-2 px-3">
        {typeof props.title === "string" ? (
          <Text
            accessibilityRole="header"
            className="text-[17px] leading-[22px] font-t3-semibold"
            numberOfLines={1}
          >
            {props.title}
          </Text>
        ) : (
          props.title
        )}
      </View>
      <View className="w-11 items-end">{props.right}</View>
    </View>
  );
}

export type ChatPillTone = "primary" | "soft" | "ghost";

/** A 44pt answer or action pill: primary ink, soft gray, or plain text. */
export function ChatPill(props: {
  readonly label: string;
  readonly tone: ChatPillTone;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly accessibilityLabel?: string;
  readonly trailing?: ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}) {
  const palette = useTaskPalette();
  const primary = props.tone === "primary";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(
        "h-11 max-w-full flex-row items-center gap-2 rounded-full",
        props.tone === "ghost" ? "px-3" : "px-[18px]",
        props.tone === "soft" && "bg-subtle-strong",
      )}
      style={({ pressed }) => [
        primary ? { backgroundColor: palette.accent } : null,
        { opacity: props.disabled ? 0.5 : pressed ? 0.75 : 1 },
        props.style,
      ]}
    >
      <Text
        numberOfLines={1}
        className={cn(
          "shrink text-[16px] leading-[20px] font-t3-medium",
          props.tone === "soft" && "text-foreground",
          props.tone === "ghost" && "text-foreground-secondary",
        )}
        style={primary ? { color: palette.accentForeground } : undefined}
      >
        {props.label}
      </Text>
      {props.trailing}
    </Pressable>
  );
}

/** The raised card that holds a question waiting on the user. */
export function RaisedCard(props: {
  readonly children: ReactNode;
  readonly className?: string;
  readonly style?: StyleProp<ViewStyle>;
}) {
  const shadow = useRaisedShadow();
  return (
    <View
      className={cn("rounded-[28px] border border-border bg-card", props.className)}
      style={[shadow, props.style]}
    >
      {props.children}
    </View>
  );
}

/** A section heading: quiet label with its count beside it. */
export function SectionHeading(props: { readonly label: string; readonly count?: number }) {
  return (
    <View className="flex-row items-center gap-1.5">
      <Text accessibilityRole="header" className="text-[15px] leading-[20px] text-foreground-muted">
        {props.label}
      </Text>
      {props.count !== undefined ? (
        <Text className="text-[15px] leading-[20px] tabular-nums text-foreground-muted">
          {props.count}
        </Text>
      ) : null}
    </View>
  );
}

/** An 8pt dot that breathes while work is running; still under Reduce Motion. */
export function WorkingDot(props: { readonly label?: string }) {
  const reduceMotion = useReducedMotion();
  const opacity = useSharedValue(1);
  useEffect(() => {
    if (reduceMotion) {
      opacity.value = 1;
      return;
    }
    opacity.value = withRepeat(
      withTiming(0.3, { duration: 800, easing: Easing.inOut(Easing.ease) }),
      -1,
      true,
    );
    return () => cancelAnimation(opacity);
  }, [opacity, reduceMotion]);
  const animated = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <Animated.View
      accessibilityRole="image"
      accessibilityLabel={props.label ?? "Working"}
      className="size-2 rounded-full bg-dot-working"
      style={animated}
    />
  );
}
