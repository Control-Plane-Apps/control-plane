import { taskCounts } from "@t3tools/client-runtime/state/projects";
import { type ReactNode } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { FoundationCard } from "../../components/FoundationSurfaces";
import { cn } from "../../lib/cn";
import { useAppNavigation } from "../threads/sidebar-navigation-shell";
import { symbol } from "./taskUi";
import { useMobileTasks, useTaskToday } from "./useMobileTasks";

export function PlanTasksEntryRow(props: {
  readonly pane: "screen" | "sidebar";
  /** The Assistant shares this card on iPhone. */
  readonly leadingRow?: ReactNode;
}) {
  const navigation = useAppNavigation();
  const { available, tasks } = useMobileTasks();
  const today = useTaskToday();
  const sidebar = props.pane === "sidebar";
  const grouped = props.leadingRow !== undefined;
  const count = taskCounts(tasks, today).today;
  const row = available ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={grouped || count > 0 ? `Tasks, ${count} open today` : "Tasks"}
      accessibilityHint="Opens your tasks"
      onPress={() => navigation.navigate("PlanTasks", { view: "today" })}
      className={cn(
        "flex-row items-center gap-3",
        sidebar ? "min-h-11 rounded-xl px-2.5" : "min-h-[52px] px-3.5 py-2",
      )}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <View className={sidebar ? "w-5 items-center" : "w-[30px] items-center"}>
        <SymbolView
          name={symbol("checklist", "check")}
          size={sidebar ? 17 : 22}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      </View>
      <Text className="flex-1 text-base font-t3-medium">Tasks</Text>
      {grouped || count > 0 ? (
        <Text className="text-xs font-semibold tabular-nums text-foreground-muted">{count}</Text>
      ) : null}
      {!sidebar ? (
        <SymbolView
          name="chevron.right"
          size={16}
          tintColorClassName="accent-icon-subtle"
          type="monochrome"
        />
      ) : null}
    </Pressable>
  ) : null;
  if (grouped) {
    if (!props.leadingRow && !row) return null;
    return (
      <FoundationCard className="mx-4 overflow-hidden p-0">
        {props.leadingRow}
        {props.leadingRow && row ? <View className="ml-14 h-px bg-border" /> : null}
        {row}
      </FoundationCard>
    );
  }
  return row === null ? null : <View className={sidebar ? "px-2 pt-2" : undefined}>{row}</View>;
}
