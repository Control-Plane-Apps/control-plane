import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { ShimmeringWorkContent } from "../threads/thread-work-log";
import { useTaskPalette } from "../tasks/taskUi";

// Fork-owned. Summary rows on the phone (design Phone-Status-Simple and the
// Open-Phone pages): a quiet heading with its count, 44pt rows, a muted
// trailing value and a View all row.

export function SummarySection(props: {
  readonly label: string;
  readonly count?: number;
  readonly children: ReactNode;
}) {
  return (
    <View>
      <View className="flex-row items-center gap-1.5 pb-0.5">
        <Text
          accessibilityRole="header"
          className="text-[15px] leading-[24px] text-foreground-muted"
        >
          {props.label}
        </Text>
        {props.count !== undefined ? (
          <Text className="text-[15px] leading-[24px] tabular-nums text-foreground-muted">
            {props.count}
          </Text>
        ) : null}
      </View>
      {props.children}
    </View>
  );
}

export function SummaryRow(props: {
  readonly label: string;
  readonly onPress?: (() => void) | undefined;
  readonly children: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole={props.onPress ? "button" : "text"}
      accessibilityLabel={props.label}
      disabled={props.onPress === undefined}
      onPress={props.onPress}
      className="min-h-11 w-full flex-row items-center gap-2.5"
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      {props.children}
    </Pressable>
  );
}

export function RowTitle(props: { readonly children: string }) {
  return (
    <Text className="min-w-0 flex-1 text-[17px] leading-[24px] text-foreground" numberOfLines={1}>
      {props.children}
    </Text>
  );
}

/** A title that shimmers while its work runs. */
export function WorkingRowTitle(props: { readonly children: string }) {
  const palette = useTaskPalette();
  return (
    <View className="min-w-0 flex-1">
      <ShimmeringWorkContent
        icon="clock"
        showIcon={false}
        iconSubtleColor={palette.mutedForeground}
        label={props.children}
        textClassName="text-[17px] leading-[24px] text-foreground-muted"
      />
    </View>
  );
}

export function RowTrailing(props: { readonly children: string }) {
  if (props.children === "") return null;
  return (
    <Text className="text-[15px] tabular-nums text-foreground-muted" numberOfLines={1}>
      {props.children}
    </Text>
  );
}

export function ViewAllRow(props: { readonly onPress: () => void; readonly label?: string }) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      className="min-h-11 w-full justify-center"
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <Text className="text-[17px] leading-[24px] text-foreground-muted">
        {props.label ?? "View all"}
      </Text>
    </Pressable>
  );
}
