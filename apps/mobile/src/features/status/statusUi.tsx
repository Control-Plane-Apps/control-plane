import type { ReactNode } from "react";
import { Platform, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/AppSymbol";
import { AppGlyph, type AppGlyphName } from "../../components/AppSymbolGlyph";
import { AppText as Text } from "../../components/AppText";
import { GlassRoundButton } from "../../components/GlassRoundButton";
import {
  CircleButton,
  PillButton,
  RaisedCard as FoundationRaisedCard,
  StatusDot,
} from "../../components/FoundationSurfaces";
import { cn } from "../../lib/cn";
import { mobileRadii } from "../../lib/mobileFoundations";

// Fork-owned. Status, Summary, Make decisions and Tasks wrappers over the
// foundation surfaces (components/FoundationSurfaces), so the phone screens
// share one raised card, round button, pill and working dot.

// Matches FoundationSurfaces: iOS gets the soft lift, Android keeps the flat hairline.
const RAISED_SHADOW_CLASS =
  Platform.OS === "android" ? undefined : "shadow-[0_6px_24px] shadow-card-shadow";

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
  const content =
    props.children ??
    (props.glyph ? (
      <AppGlyph name={props.glyph} size={24} colorClassName="accent-foreground" />
    ) : props.icon ? (
      <SymbolView
        name={props.icon}
        size={19}
        tintColorClassName="accent-foreground"
        type="monochrome"
      />
    ) : null);
  // Board Parts-Spec: on iPhone and iPad the round buttons are the composer's native glass.
  if (Platform.OS === "ios") {
    return (
      <GlassRoundButton label={props.label} onPress={props.onPress} disabled={props.disabled}>
        {content}
      </GlassRoundButton>
    );
  }
  // Without onPress this is the face of a menu trigger that owns the press.
  if (props.onPress === undefined) {
    return (
      <View
        className={cn(
          "size-11 items-center justify-center border border-hairline bg-card",
          RAISED_SHADOW_CLASS,
        )}
        style={{ borderRadius: mobileRadii.control }}
      >
        {content}
      </View>
    );
  }
  return (
    <CircleButton
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      hitSlop={4}
      onPress={props.onPress}
      className={props.disabled ? "opacity-45" : undefined}
    >
      {content}
    </CircleButton>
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
}) {
  return (
    <PillButton
      label={props.label}
      variant={props.tone}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn("max-w-full", props.tone === "ghost" && "px-3")}
    />
  );
}

/** The raised card that holds a question waiting on the user. */
export const RaisedCard = FoundationRaisedCard;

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

/** The working dot; pulses while work runs, still under Reduce Motion. */
export function WorkingDot() {
  return <StatusDot state="working" size={8} />;
}
