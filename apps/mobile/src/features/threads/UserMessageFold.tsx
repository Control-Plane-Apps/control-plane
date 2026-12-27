import { useState, type ReactNode } from "react";
import { Pressable, View, type LayoutChangeEvent } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { StrokeIcon } from "../../components/StrokeIcon";
import { nextUserMessageFoldMeasurement, userMessageFolds } from "./userMessageFold.logic";

// Fork-owned. Long messages (board Long-Phone): the phone folds a sent message after 6 lines.
// Show more sits inside the bubble, bottom left, as plain text and a caret, and the cut line
// ends in an ellipsis. Markdown can't be clamped by lines, so the fold clips the measured
// content to 6 line heights.

export const USER_MESSAGE_FOLD_LINES = 6;

export function UserMessageFold(props: {
  readonly lineHeight: number;
  readonly resetKey?: string;
  readonly children: ReactNode;
}) {
  const measurementKey = `${props.lineHeight}:${props.resetKey ?? ""}`;
  const [measurement, setMeasurement] = useState({ key: measurementKey, height: 0 });
  const [open, setOpen] = useState(false);
  const contentHeight = measurement.key === measurementKey ? measurement.height : 0;
  const limit = props.lineHeight * USER_MESSAGE_FOLD_LINES;
  const folds = userMessageFolds(contentHeight, props.lineHeight, USER_MESSAGE_FOLD_LINES);
  const clipped = folds && !open;

  const handleContentLayout = (event: LayoutChangeEvent) => {
    const measuredHeight = event.nativeEvent.layout.height;
    setMeasurement((current) =>
      nextUserMessageFoldMeasurement(current, {
        key: measurementKey,
        measuredHeight,
        clipped,
      }),
    );
  };

  return (
    <View>
      <View style={clipped ? { maxHeight: limit, overflow: "hidden" } : undefined}>
        <View onLayout={handleContentLayout}>{props.children}</View>
        {clipped ? (
          <View
            pointerEvents="none"
            className="absolute bottom-0 right-0 bg-user-bubble pl-1"
            style={{ height: props.lineHeight }}
          >
            <Text
              className="text-[17px] text-user-bubble-foreground"
              style={{ lineHeight: props.lineHeight }}
            >
              …
            </Text>
          </View>
        ) : null}
      </View>
      {folds ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          hitSlop={8}
          onPress={() => setOpen((current) => !current)}
          className="mt-1 flex-row items-center gap-1 self-start"
        >
          <Text className="text-[15px] leading-5 text-user-bubble-foreground-muted">
            {open ? "Show less" : "Show more"}
          </Text>
          <StrokeIcon
            d={open ? "M6 15 12 9 18 15" : "M6 9 12 15 18 9"}
            size={14}
            strokeWidth={2}
            colorClassName="accent-user-bubble-foreground-muted"
          />
        </Pressable>
      ) : null}
    </View>
  );
}
