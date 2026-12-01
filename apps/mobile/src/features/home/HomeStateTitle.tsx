import type { SidebarTitleState } from "@t3tools/client-runtime/state/thread-status";
import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";
import Animated, {
  Easing,
  ReduceMotion,
  cancelAnimation,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { AppText } from "../../components/AppText";
import { cn } from "../../lib/cn";

export function HomeStateTitle({
  title,
  state,
  project = false,
}: {
  readonly title: string;
  readonly state: SidebarTitleState;
  readonly project?: boolean;
}) {
  const opacity = useSharedValue(1);
  const initialReduceMotion = useReducedMotion();
  const [reduced, setReduced] = useState(initialReduceMotion);
  useEffect(() => {
    if (state !== "working") return;
    let mounted = true;
    const update = (value: boolean) => {
      if (mounted) setReduced(value);
    };
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", update);
    void AccessibilityInfo.isReduceMotionEnabled().then(update);
    return () => {
      mounted = false;
      subscription.remove();
    };
  }, [state]);
  useEffect(() => {
    opacity.set(1);
    if (state === "working" && !reduced) {
      opacity.set(
        withRepeat(
          withTiming(0.45, { duration: 1000, easing: Easing.inOut(Easing.ease) }),
          -1,
          true,
          undefined,
          ReduceMotion.System,
        ),
      );
    }
    return () => cancelAnimation(opacity);
  }, [opacity, reduced, state]);
  const animated = useAnimatedStyle(() => ({ opacity: opacity.get() }));
  return (
    <Animated.View className="min-w-0 flex-1" style={animated}>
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
    </Animated.View>
  );
}
