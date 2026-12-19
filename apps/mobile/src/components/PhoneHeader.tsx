import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "./AppText";
import { GlassSurface } from "./GlassSurface";

// Fork-owned. Parts-Spec header parts, one set everywhere: 44pt glass round
// buttons, one action each, 16pt from the screen edge, and a 17pt semibold
// title centered on them. No band behind it: pair it with PhoneTopBand.

const ROUND_BUTTON_SIZE = 44;

/** A 44pt glass round button. Without onPress it is the face of a menu trigger that owns the press. */
export function GlassRoundButton(props: {
  readonly label: string;
  readonly onPress?: () => void;
  readonly disabled?: boolean;
  readonly children: ReactNode;
}) {
  const face = (
    <GlassSurface
      chrome="none"
      glassEffectStyle="regular"
      tintColor="transparent"
      fallbackClassName="border border-border"
      className="items-center justify-center"
      style={{
        width: ROUND_BUTTON_SIZE,
        height: ROUND_BUTTON_SIZE,
        borderRadius: ROUND_BUTTON_SIZE / 2,
      }}
    >
      {props.children}
    </GlassSurface>
  );
  if (props.onPress === undefined) {
    return <View className="shadow-[0_6px_24px] shadow-card-shadow">{face}</View>;
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      hitSlop={4}
      className="shadow-[0_6px_24px] shadow-card-shadow"
      style={({ pressed }) => ({ opacity: props.disabled ? 0.45 : pressed ? 0.7 : 1 })}
    >
      {face}
    </Pressable>
  );
}

/**
 * The header row: an optional button on each side and the title centered
 * between them. An empty side keeps a 44pt slot so the title stays centered.
 */
export function PhoneHeader(props: {
  readonly title?: string;
  readonly left?: ReactNode;
  readonly right?: ReactNode;
}) {
  return (
    <View className="min-h-11 flex-row items-center px-4">
      <View className="min-w-11 items-start">{props.left}</View>
      <Text
        accessibilityRole="header"
        className="flex-1 px-3 text-center text-[17px] leading-[22px] font-t3-semibold text-foreground"
        numberOfLines={1}
      >
        {props.title ?? ""}
      </Text>
      <View className="min-w-11 items-end">{props.right}</View>
    </View>
  );
}
