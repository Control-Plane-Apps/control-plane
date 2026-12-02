import type { SidebarTitleState } from "@t3tools/client-runtime/state/thread-status";
import { useEffect, useState } from "react";
import { AccessibilityInfo, Animated, Easing, useWindowDimensions, View } from "react-native";
import { AppText } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { DEFAULT_BASE_FONT_SIZE } from "../../lib/appearancePreferences";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

export function HomeWorkingDot() {
  const { appearance, themeVariables } = useAppearancePreferences();
  const { fontScale } = useWindowDimensions();
  const size = (6 * appearance.baseFontSize * fontScale) / DEFAULT_BASE_FONT_SIZE;
  const [opacity] = useState(() => new Animated.Value(1));
  useEffect(() => {
    let active = true;
    let animation: Animated.CompositeAnimation | undefined;
    const updateMotion = (reduced: boolean) => {
      if (!active) return;
      animation?.stop();
      opacity.setValue(1);
      if (reduced) return;
      const step = (toValue: number) =>
        Animated.timing(opacity, {
          toValue,
          duration: 800,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
          isInteraction: false,
        });
      animation = Animated.loop(Animated.sequence([step(0.3), step(1)]));
      animation.start();
    };
    let receivedChange = false;
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", (reduced) => {
      receivedChange = true;
      updateMotion(reduced);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then((reduced) => {
      if (!receivedChange) updateMotion(reduced);
    });
    return () => {
      active = false;
      subscription.remove();
      animation?.stop();
    };
  }, [opacity]);
  return (
    <Animated.View
      accessible={false}
      pointerEvents="none"
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: themeVariables["--color-foreground-secondary"],
        opacity,
      }}
    />
  );
}

export function HomeStateTitle({
  title,
  state,
  project = false,
}: {
  readonly title: string;
  readonly state: SidebarTitleState;
  readonly project?: boolean;
}) {
  return (
    <View className="min-w-0 flex-1">
      <AppText
        numberOfLines={1}
        className={cn(
          project ? "text-[16px]" : "text-[15px]",
          state === "failed"
            ? "font-t3-medium text-danger-foreground"
            : state === "needs-you" || state === "finished"
              ? "font-t3-bold text-foreground"
              : state === "working"
                ? "text-foreground"
                : project
                  ? "font-t3-medium text-foreground"
                  : "text-foreground-secondary",
        )}
      >
        {title}
      </AppText>
    </View>
  );
}
