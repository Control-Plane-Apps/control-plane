import { ActivityIndicator, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { RowPressable } from "../../components/RowPressable";
import { cn } from "../../lib/cn";
import { HomeCountBadge } from "../home/HomeCountBadge";
import { AssistantMark } from "./AssistantMark";
import type { AssistantEntry } from "./useAssistantEntry";

export function AssistantHomeRow({ entry }: { readonly entry: AssistantEntry }) {
  const count = entry.needsYouCount;
  return (
    <RowPressable
      accessibilityHint="Opens the Assistant"
      accessibilityLabel={count > 0 ? `Assistant, ${count} need you` : "Assistant"}
      accessibilityRole="button"
      accessibilityState={{ busy: entry.opening || entry.pending, disabled: entry.pending }}
      disabled={entry.pending}
      onPress={entry.open}
    >
      <View
        className={cn(
          "min-h-[52px] flex-row items-center gap-3 px-3.5 py-2",
          entry.pending && "opacity-50",
        )}
      >
        <AssistantMark size={30} />
        <Text className="flex-1 text-base font-t3-medium" numberOfLines={1}>
          Assistant
        </Text>
        {entry.opening ? <ActivityIndicator colorClassName="accent-icon-muted" /> : null}
        <HomeCountBadge count={count} tone={entry.hasDecisions ? "decide" : "neutral"} />
        <SymbolView
          name="chevron.right"
          size={16}
          tintColorClassName="accent-icon-subtle"
          type="monochrome"
        />
      </View>
    </RowPressable>
  );
}
