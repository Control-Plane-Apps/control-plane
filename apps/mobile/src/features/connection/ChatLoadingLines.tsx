import { useEffect, useState } from "react";
import { AccessibilityInfo, AppState, View, type DimensionValue } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from "react-native-reanimated";

import type { ChatLoadingLinesVariant } from "./chatLoadingPresentation";

// Phone-Load-First and Phone-Load-Return: 14pt lines, 11pt apart, in groups
// 18pt apart; user turns are 45pt pills on the right.
const LINE_HEIGHT = 14;
const PILL_HEIGHT = 45;
// One stepped opacity pulse for the whole block, matching desktop's
// animate-skeleton. It rests between pulses so the placeholder is not a
// continuously repainting animation.
const PULSE_MS = 700;
const PAUSE_MS = 600;
const PULSE_OPACITY = 0.5;

type Block =
  | { readonly id: string; readonly kind: "user"; readonly width: number }
  | {
      readonly id: string;
      readonly kind: "agent";
      readonly lines: readonly { readonly id: string; readonly width: DimensionValue }[];
    };

function agentBlock(id: string, widths: readonly DimensionValue[]): Block {
  return {
    id,
    kind: "agent",
    lines: widths.map((width, line) => ({ id: `${id}-${line}`, width })),
  };
}

const FILL_BLOCKS: readonly Block[] = [
  { id: "user-1", kind: "user", width: 190 },
  agentBlock("agent-1", ["92%", "97%", "61%"]),
  agentBlock("agent-2", ["95%", "88%", "93%", "40%"]),
  { id: "user-2", kind: "user", width: 236 },
  agentBlock("agent-3", ["90%", "52%"]),
];
const TAIL_BLOCKS: readonly Block[] = [agentBlock("tail", ["92%", "96%", "54%"])];

function usePulseAllowed(): boolean {
  const [active, setActive] = useState(AppState.currentState === "active");
  const [reducedMotion, setReducedMotion] = useState(true);
  useEffect(() => {
    const appState = AppState.addEventListener("change", (state) => setActive(state === "active"));
    void AccessibilityInfo.isReduceMotionEnabled().then(setReducedMotion);
    const motion = AccessibilityInfo.addEventListener("reduceMotionChanged", setReducedMotion);
    return () => {
      appState.remove();
      motion.remove();
    };
  }, []);
  return active && !reducedMotion;
}

function Line(props: { readonly width: DimensionValue; readonly height: number }) {
  return (
    <View
      className="bg-subtle-strong"
      style={{ width: props.width, height: props.height, borderRadius: props.height / 2 }}
    />
  );
}

/**
 * Placeholder lines for a chat whose messages are on their way. `fill`
 * stands in for a whole chat that has never been opened on this phone;
 * `tail` sits below the last cached message while newer ones load.
 */
export function ChatLoadingLines(props: { readonly variant: ChatLoadingLinesVariant }) {
  const pulse = usePulseAllowed();
  const opacity = useSharedValue(1);

  useEffect(() => {
    cancelAnimation(opacity);
    opacity.value = 1;
    if (!pulse) return;
    const timing = {
      duration: PULSE_MS,
      easing: Easing.inOut(Easing.quad),
      reduceMotion: ReduceMotion.Never,
    };
    opacity.value = withRepeat(
      withSequence(
        withTiming(PULSE_OPACITY, timing),
        withTiming(1, timing),
        withDelay(PAUSE_MS, withTiming(1, { duration: 0, reduceMotion: ReduceMotion.Never })),
      ),
      -1,
      false,
      undefined,
      ReduceMotion.Never,
    );
    return () => cancelAnimation(opacity);
  }, [opacity, pulse]);

  const pulseStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));
  const blocks = props.variant === "fill" ? FILL_BLOCKS : TAIL_BLOCKS;
  return (
    <Animated.View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel="Loading messages"
      className="gap-[18px]"
      style={pulseStyle}
    >
      {blocks.map((block) =>
        block.kind === "user" ? (
          <View key={block.id} className="items-end">
            <Line width={block.width} height={PILL_HEIGHT} />
          </View>
        ) : (
          <View key={block.id} className="gap-[11px] py-[5px]">
            {block.lines.map((line) => (
              <Line key={line.id} width={line.width} height={LINE_HEIGHT} />
            ))}
          </View>
        ),
      )}
    </Animated.View>
  );
}
