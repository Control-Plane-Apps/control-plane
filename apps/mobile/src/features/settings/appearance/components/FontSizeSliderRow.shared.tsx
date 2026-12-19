import * as Haptics from "expo-haptics";
import type { SymbolView } from "../../../../components/AppSymbol";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { View, type AccessibilityActionEvent } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import type { ComponentProps } from "react";

import { AppText as Text } from "../../../../components/AppText";
import { cn } from "../../../../lib/cn";
import { useSettingsRowIsLast } from "../../components/settingsRowPosition";

type SymbolName = ComponentProps<typeof SymbolView>["name"];

// Phone-Settings-Appearance: a 150pt inline track, 28pt white thumb, blue fill.
const THUMB_SIZE = 28;
const TRACK_WIDTH = 150;
const TRACK_HEIGHT = 4;
const SNAP_ANIMATION = { duration: 120 } as const;

function clampFraction(value: number): number {
  "worklet";
  return Math.min(1, Math.max(0, value));
}

export function FontSizeSliderRow(props: {
  readonly disabled?: boolean;
  /** Android only; the iPhone row has no icon. */
  readonly icon?: SymbolName;
  readonly label: string;
  /** Spoken value, with its unit ("16 pt"). */
  readonly valueLabel: string;
  /** Shown value; defaults to `valueLabel`. The iPhone row shows the bare number. */
  readonly inlineValue?: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly value: number;
  readonly onChange: (value: number) => void;
}) {
  const last = useSettingsRowIsLast();
  const latest = useRef(props);
  latest.current = props;

  const { min, max, step, value, disabled } = props;
  const fraction = (value - min) / (max - min);

  const progress = useSharedValue(clampFraction(fraction));
  const trackWidth = useSharedValue(0);
  const dragging = useSharedValue(false);

  useEffect(() => {
    if (!dragging.value) {
      progress.value = withTiming(clampFraction(fraction), SNAP_ANIMATION);
    }
  }, [dragging, fraction, progress]);

  const commit = useCallback((next: number) => {
    const current = latest.current;
    if (current.disabled || next === current.value) {
      return;
    }
    Haptics.selectionAsync().catch(() => undefined);
    current.onChange(next);
  }, []);

  const gesture = useMemo(() => {
    const snapValue = (raw: number): number => {
      "worklet";
      const stepped = Math.round((raw - min) / step) * step + min;
      return Math.min(max, Math.max(min, stepped));
    };
    const fractionAt = (x: number): number => {
      "worklet";
      const usable = trackWidth.value - THUMB_SIZE;
      if (usable <= 0) {
        return 0;
      }
      return clampFraction((x - THUMB_SIZE / 2) / usable);
    };
    const valueAtFraction = (f: number): number => {
      "worklet";
      return snapValue(min + f * (max - min));
    };
    const fractionOfValue = (v: number): number => {
      "worklet";
      return clampFraction((v - min) / (max - min));
    };

    const pan = Gesture.Pan()
      .enabled(!disabled)
      .activeOffsetX([-8, 8])
      .failOffsetY([-12, 12])
      .onUpdate((event) => {
        dragging.value = true;
        const f = fractionAt(event.x);
        progress.value = f;
      })
      .onFinalize((_event, success) => {
        if (!dragging.value) {
          return;
        }
        dragging.value = false;
        if (!success) {
          progress.value = withTiming(fractionOfValue(value), SNAP_ANIMATION);
          return;
        }
        const next = valueAtFraction(progress.value);
        progress.value = withTiming(fractionOfValue(next), SNAP_ANIMATION);
        runOnJS(commit)(next);
      });

    const tap = Gesture.Tap()
      .enabled(!disabled)
      .onEnd((event) => {
        const next = valueAtFraction(fractionAt(event.x));
        progress.value = withTiming(fractionOfValue(next), SNAP_ANIMATION);
        runOnJS(commit)(next);
      });

    return Gesture.Race(pan, tap);
  }, [commit, disabled, dragging, max, min, progress, step, trackWidth, value]);

  const fillStyle = useAnimatedStyle(() => ({
    width: THUMB_SIZE / 2 + progress.value * Math.max(0, trackWidth.value - THUMB_SIZE),
  }));
  const thumbStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: progress.value * Math.max(0, trackWidth.value - THUMB_SIZE) }],
  }));

  const handleAccessibilityAction = (event: AccessibilityActionEvent) => {
    if (event.nativeEvent.actionName === "increment") {
      commit(Math.min(max, value + step));
    } else if (event.nativeEvent.actionName === "decrement") {
      commit(Math.max(min, value - step));
    }
  };

  return (
    <View className={cn("h-[54px] flex-row items-center pl-4", disabled && "opacity-[0.45]")}>
      <View
        className={cn(
          "min-w-0 flex-1 flex-row items-center gap-3 self-stretch pr-[14px]",
          !last && "border-b border-separator",
        )}
      >
        <Text className="min-w-0 flex-1 text-setting text-foreground" numberOfLines={1}>
          {props.label}
        </Text>
        <GestureDetector gesture={gesture}>
          <View
            accessible
            accessibilityActions={[
              { name: "increment", label: `Increase ${props.label}` },
              { name: "decrement", label: `Decrease ${props.label}` },
            ]}
            accessibilityLabel={props.label}
            accessibilityRole="adjustable"
            accessibilityState={{ disabled: Boolean(disabled) }}
            accessibilityValue={{ min, max, now: value, text: props.valueLabel }}
            className="h-11 justify-center"
            style={{ width: TRACK_WIDTH }}
            onAccessibilityAction={handleAccessibilityAction}
            onLayout={(event) => {
              trackWidth.value = event.nativeEvent.layout.width;
            }}
          >
            <View
              className="w-full rounded-full bg-settings-control-off"
              style={{ height: TRACK_HEIGHT }}
            >
              <Animated.View
                className="absolute inset-y-0 left-0 rounded-full bg-settings-accent"
                style={fillStyle}
              />
            </View>
            <Animated.View
              className="absolute left-0 rounded-full bg-white"
              style={[
                {
                  borderColor: "rgba(0,0,0,0.1)",
                  borderWidth: 0.5,
                  height: THUMB_SIZE,
                  marginTop: -THUMB_SIZE / 2,
                  shadowColor: "#000000",
                  shadowOffset: { height: 2, width: 0 },
                  shadowOpacity: 0.18,
                  shadowRadius: 3,
                  top: "50%",
                  width: THUMB_SIZE,
                },
                thumbStyle,
              ]}
            />
          </View>
        </GestureDetector>
        <Text
          className="min-w-6 text-right text-setting text-foreground-muted"
          numberOfLines={1}
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {props.inlineValue ?? props.valueLabel}
        </Text>
      </View>
    </View>
  );
}
