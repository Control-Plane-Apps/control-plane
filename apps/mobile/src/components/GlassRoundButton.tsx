import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { GlassSurface } from "./GlassSurface";

// Fork-owned. Parts-Spec round button: 44pt glass, one action each, placed 16pt
// from the screen edge by its caller. Without onPress it is the face of a menu
// trigger that owns the press (ControlPillMenu).

const SIZE = 44;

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
      style={{ width: SIZE, height: SIZE, borderRadius: SIZE / 2 }}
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
