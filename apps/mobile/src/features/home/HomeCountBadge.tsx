import { cn } from "../../lib/cn";
import { View } from "react-native";

import { AppText } from "../../components/AppText";

export function HomeCountBadge({
  count,
  tone,
}: {
  readonly count: number;
  readonly tone?: "neutral" | "decide";
}) {
  if (count === 0) return null;
  return (
    <View
      className={cn(
        "min-h-[22px] min-w-[22px] items-center justify-center rounded-full px-1.5",
        tone === "neutral" ? "bg-subtle-strong" : tone === "decide" ? "bg-warning" : "bg-primary",
      )}
    >
      <AppText
        className={cn(
          "text-2xs font-semibold tabular-nums",
          tone === "neutral"
            ? "text-foreground-secondary"
            : tone === "decide"
              ? "text-warning-foreground"
              : "text-primary-foreground",
        )}
      >
        {count}
      </AppText>
    </View>
  );
}
