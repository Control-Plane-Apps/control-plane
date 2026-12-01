import type { ReactNode } from "react";
import { View, type ViewProps } from "react-native";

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
