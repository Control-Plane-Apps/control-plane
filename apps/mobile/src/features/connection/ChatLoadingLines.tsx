import { useEffect, useState } from "react";
import { AccessibilityInfo, AppState, View, type DimensionValue } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  type SharedValue,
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
const BAND_WIDTH = 120;
const SWEEP_MS = 1_200;
// The sweep rests between passes so the placeholder is not a continuously
// repainting animation.
const PAUSE_MS = 600;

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

function useSweepAllowed(): boolean {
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

function Line(props: {
  readonly width: DimensionValue;
  readonly height: number;
  readonly progress: SharedValue<number>;
  readonly travel: number;
  readonly sweep: boolean;
}) {
  const bandStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: -BAND_WIDTH + props.progress.value * props.travel }],
  }));
  return (
    <View
      className="overflow-hidden bg-subtle-strong"
      style={{ width: props.width, height: props.height, borderRadius: props.height / 2 }}
    >
      {props.sweep ? (
        <Animated.View
          className="absolute inset-y-0 left-0 bg-thread-canvas opacity-70"
          style={[{ width: BAND_WIDTH }, bandStyle]}
        />
      ) : null}
    </View>
  );
}

/**
 * Placeholder lines for a chat whose messages are on their way. `fill`
 * stands in for a whole chat that has never been opened on this phone;
 * `tail` sits below the last cached message while newer ones load.
 */
export function ChatLoadingLines(props: { readonly variant: ChatLoadingLinesVariant }) {
  const sweep = useSweepAllowed();
  const [width, setWidth] = useState(0);
  const progress = useSharedValue(0);
  const travel = width + BAND_WIDTH;

  useEffect(() => {
    cancelAnimation(progress);
    progress.value = 0;
    if (!sweep || width === 0) return;
    progress.value = withRepeat(
      withSequence(
        withTiming(1, {
          duration: SWEEP_MS,
          easing: Easing.linear,
          reduceMotion: ReduceMotion.Never,
        }),
        withDelay(PAUSE_MS, withTiming(0, { duration: 0, reduceMotion: ReduceMotion.Never })),
      ),
      -1,
      false,
      undefined,
      ReduceMotion.Never,
    );
    return () => cancelAnimation(progress);
  }, [progress, sweep, width]);

  const blocks = props.variant === "fill" ? FILL_BLOCKS : TAIL_BLOCKS;
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel="Loading messages"
      className="gap-[18px]"
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      {blocks.map((block) =>
        block.kind === "user" ? (
          <View key={block.id} className="items-end">
            <Line
              width={block.width}
              height={PILL_HEIGHT}
              progress={progress}
              travel={travel}
              sweep={sweep}
            />
          </View>
        ) : (
          <View key={block.id} className="gap-[11px] py-[5px]">
            {block.lines.map((line) => (
              <Line
                key={line.id}
                width={line.width}
                height={LINE_HEIGHT}
                progress={progress}
                travel={travel}
                sweep={sweep}
              />
            ))}
          </View>
        ),
      )}
    </View>
  );
}
