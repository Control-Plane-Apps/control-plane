import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { ShimmeringWorkContent } from "../threads/thread-work-log";
import type { ChatConnectionLine } from "./chatLoadingPresentation";

/**
 * The chat's connection line (Phone-Load-Offline). On the phone it takes the
 * composer placeholder's place, so it is centered and sized like that text.
 * A line with `retry` is a button that reconnects now.
 */
export function ConnectionStatusLine(props: {
  readonly line: ChatConnectionLine;
  readonly onRetry: () => void;
  readonly className?: string;
}) {
  const content = props.line.shimmer ? (
    <View className="flex-row justify-center">
      <ShimmeringWorkContent
        className="flex-none"
        textClassName="text-[17px] leading-[22px]"
        icon="clock"
        iconSubtleColor="transparent"
        label={props.line.label}
        showIcon={false}
      />
    </View>
  ) : (
    <Text
      className="text-center text-[17px] leading-[22px] text-foreground-muted"
      numberOfLines={1}
    >
      {props.line.label}
    </Text>
  );

  if (!props.line.retry) {
    return (
      <View
        accessible
        accessibilityRole="text"
        accessibilityLabel={props.line.accessibilityLabel}
        accessibilityLiveRegion="polite"
        className={props.className ?? "min-h-11 flex-1 justify-center"}
      >
        {content}
      </View>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.line.accessibilityLabel}
      accessibilityLiveRegion="polite"
      className={props.className ?? "min-h-11 flex-1 justify-center active:opacity-60"}
      hitSlop={6}
      onPress={props.onRetry}
    >
      {content}
    </Pressable>
  );
}
