import { useEffect, type ReactNode } from "react";
import { Platform, Pressable, View, type PressableProps, type ViewProps } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";

import { cn } from "../lib/cn";
import { mobileRadii } from "../lib/mobileFoundations";
import { AppText } from "./AppText";

export function FoundationCard({ className, style, ...props }: ViewProps) {
  return (
    <View
      {...props}
      className={cn("border border-border bg-card p-4", className)}
      style={[{ borderRadius: mobileRadii.card }, style]}
    />
  );
}

export function FoundationSheetSurface({ className, style, ...props }: ViewProps) {
  return (
    <View
      {...props}
      className={cn("overflow-hidden bg-sheet-solid", className)}
      style={[
        { borderTopLeftRadius: mobileRadii.card, borderTopRightRadius: mobileRadii.card },
        style,
      ]}
    />
  );
}

export function FoundationChip({
  label,
  icon,
}: {
  readonly label: string;
  readonly icon?: ReactNode;
}) {
  return (
    <View
      className="max-w-full flex-row items-center gap-1 self-start bg-card-alt px-2 py-1"
      style={{ borderRadius: mobileRadii.chip }}
    >
      {icon}
      <AppText className="shrink text-[13px] text-foreground-secondary" numberOfLines={1}>
        {label}
      </AppText>
    </View>
  );
}

// ChatGPT look shared surfaces (design 2026-12-18). Raised surfaces are white
// (dark #1b1b1b) with a hairline edge and a soft 0 6 24 drop shadow; iOS only,
// Android keeps the flat hairline like the composer does.
const RAISED_SHADOW_CLASS =
  Platform.OS === "android" ? undefined : "shadow-[0_6px_24px] shadow-card-shadow";

/** Raised card, radius 28 (tile lists, Status cards). */
export function RaisedCard({ className, style, ...props }: ViewProps) {
  return (
    <View
      {...props}
      className={cn("border border-hairline bg-card", RAISED_SHADOW_CLASS, className)}
      style={[{ borderRadius: mobileRadii.card, borderCurve: "continuous" }, style]}
    />
  );
}

export type CircleButtonProps = Omit<PressableProps, "children"> & {
  readonly accessibilityLabel: string;
  readonly children: ReactNode;
  readonly className?: string;
};

/** 44pt floating round header button: raised card surface, centered glyph. */
export function CircleButton({ className, style, children, ...props }: CircleButtonProps) {
  return (
    <Pressable
      accessibilityRole="button"
      {...props}
      className={cn(
        "size-11 items-center justify-center border border-hairline bg-card active:opacity-70",
        RAISED_SHADOW_CLASS,
        className,
      )}
      style={(state) => [
        { borderRadius: mobileRadii.control },
        typeof style === "function" ? style(state) : style,
      ]}
    >
      {children}
    </Pressable>
  );
}

export type PillButtonVariant = "primary" | "soft" | "ghost" | "raised";

const PILL_SURFACE: Record<PillButtonVariant, string> = {
  primary: "bg-primary",
  soft: "bg-card-alt",
  ghost: "bg-transparent",
  raised: cn("border border-hairline bg-card", RAISED_SHADOW_CLASS),
};

const PILL_TEXT: Record<PillButtonVariant, string> = {
  primary: "text-primary-foreground",
  soft: "text-foreground",
  ghost: "text-foreground-secondary",
  raised: "text-foreground",
};

export type PillButtonProps = Omit<PressableProps, "children"> & {
  readonly label: string;
  readonly variant?: PillButtonVariant;
  readonly icon?: ReactNode;
  readonly className?: string;
};

/** 44pt pill, radius 22: primary (ink), soft (#f2f2f2), ghost (secondary text), raised. */
export function PillButton({
  label,
  variant = "primary",
  icon,
  className,
  style,
  ...props
}: PillButtonProps) {
  return (
    <Pressable
      accessibilityRole="button"
      {...props}
      className={cn(
        "h-11 flex-row items-center justify-center gap-1.5 px-[18px] active:opacity-70 disabled:opacity-40",
        PILL_SURFACE[variant],
        className,
      )}
      style={(state) => [
        { borderRadius: mobileRadii.control },
        typeof style === "function" ? style(state) : style,
      ]}
    >
      {icon}
      <AppText className={cn("font-t3-medium text-chip", PILL_TEXT[variant])} numberOfLines={1}>
        {label}
      </AppText>
    </Pressable>
  );
}

/**
 * Working dot: pulses to 30% every 1.6s (still when reduced motion is on).
 * Finished agents use `done` for the blue dot.
 */
export function StatusDot({
  state = "working",
  size = 6,
}: {
  readonly state?: "working" | "done";
  readonly size?: number;
}) {
  const reduceMotion = useReducedMotion();
  const opacity = useSharedValue(1);
  const pulsing = state === "working" && !reduceMotion;
  useEffect(() => {
    if (!pulsing) {
      cancelAnimation(opacity);
      opacity.value = 1;
      return;
    }
    opacity.value = withRepeat(
      withTiming(0.3, { duration: 800, easing: Easing.inOut(Easing.ease) }),
      -1,
      true,
    );
    return () => cancelAnimation(opacity);
  }, [opacity, pulsing]);
  const animatedStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <Animated.View
      accessibilityRole="image"
      accessibilityLabel={state === "working" ? "Working" : "Finished"}
      className={state === "working" ? "bg-dot-working" : "bg-dot-done"}
      style={[{ width: size, height: size, borderRadius: size / 2 }, animatedStyle]}
    />
  );
}
