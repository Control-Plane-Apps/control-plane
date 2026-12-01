import { View } from "react-native";

import { cn } from "../lib/cn";
import { AppText as Text } from "./AppText";

export interface StatusTone {
  readonly label: string;
  readonly pillClassName: string;
  readonly textClassName: string;
}

const tones = {
  you: { pillClassName: "bg-you-surface", textClassName: "text-you-text" },
  agent: { pillClassName: "bg-agent-surface", textClassName: "text-agent-text" },
  ok: { pillClassName: "bg-ok-surface", textClassName: "text-ok-text" },
  bad: { pillClassName: "bg-bad-surface", textClassName: "text-bad-text" },
} as const;

export function StatusPill(
  props: (StatusTone | { readonly tone: keyof typeof tones; readonly label: string }) & {
    readonly size?: "default" | "compact";
  },
) {
  const { pillClassName, textClassName } = "tone" in props ? tones[props.tone] : props;
  return (
    <View className={cn("self-start rounded-full px-2 py-1", pillClassName)}>
      <Text
        className={cn(
          "font-t3-medium",
          props.size === "compact" ? "text-xs" : "text-[13.5px]",
          textClassName,
        )}
      >
        {props.label}
      </Text>
    </View>
  );
}
