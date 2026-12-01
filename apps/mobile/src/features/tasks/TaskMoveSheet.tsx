import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  homeForMove,
  isHomeAtTarget,
  type TaskMoveTarget,
} from "@t3tools/client-runtime/state/projects";
import type { Task } from "@t3tools/contracts";
import { useLayoutEffect, useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { moveSections, type MoveEntry } from "./taskMenus";
import { TaskDatePicker } from "./TaskDatePicker";
import { dateFromTaskDate } from "./TaskDatePicker.shared";
import { symbol } from "./taskUi";
import { useMobileTaskStore, useTaskToday } from "./useMobileTasks";

// Fork-owned. Moving between horizons without drag: a day, a commitment, or
// a backlog. One home per task.

type TaskMoveParams = {
  /** Comma-separated task ids; several when moving a selection. */
  readonly taskIds: string;
  /** Opens straight on the calendar (swipe left, Schedule). */
  readonly mode?: "schedule";
};

export function TaskMoveSheet({ route }: StaticScreenProps<TaskMoveParams>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const [more, setMore] = useState(false);
  const today = useTaskToday();
  const { tasks, actions } = useMobileTaskStore();
  const ids = new Set(route.params.taskIds.split(",").filter(Boolean));
  const moving = tasks.filter((task) => ids.has(task.id));
  const single: Task | undefined = moving.length === 1 ? moving[0] : undefined;
  const [picking, setPicking] = useState(route.params.mode === "schedule");
  const [pickedDate, setPickedDate] = useState(
    single?.home.kind === "date" ? single.home.date : today,
  );

  useLayoutEffect(() => {
    if (Platform.OS === "ios") {
      navigation.setOptions({ sheetAllowedDetents: [picking ? 0.49 : 0.56, 0.92] });
    }
  }, [navigation, picking]);

  const move = (target: TaskMoveTarget) => {
    for (const task of moving) {
      void actions.move(task, homeForMove(target, task.home, today));
    }
    navigation.goBack();
  };

  const entries = moveSections(today).flatMap((section) => section.entries);
  const shortcut = (entry: MoveEntry) =>
    entry.target.kind === "today" ||
    entry.target.kind === "tomorrow" ||
    entry.target.kind === "commit";
  const generalBacklog = (entry: MoveEntry) =>
    entry.target.kind === "backlog" && entry.target.horizon === null;
  const renderEntry = (entry: MoveEntry) => (
    <MoveRow
      key={entry.label}
      label={generalBacklog(entry) ? "Backlog" : entry.label}
      hint={
        entry.target.kind === "today"
          ? dateFromTaskDate(today).toLocaleDateString(undefined, { weekday: "short" })
          : entry.hint
      }
      checked={single !== undefined && isHomeAtTarget(single.home, entry.target, today)}
      onPress={() => move(entry.target)}
    />
  );
  return (
    <ScrollView
      className="flex-1 bg-card"
      contentContainerStyle={{
        paddingHorizontal: 12,
        paddingTop: 18,
        paddingBottom: insets.bottom + 12,
      }}
    >
      {picking ? (
        <>
          <TaskDatePicker
            value={pickedDate}
            onChange={(date) => {
              if (Platform.OS === "ios") setPickedDate(date);
              else move({ kind: "date", date });
            }}
            onDismiss={() => setPicking(false)}
          />
          <View className="flex-row flex-wrap items-center gap-3 px-2 pt-3">
            <Pressable
              accessibilityRole="button"
              onPress={() => move({ kind: "date", date: pickedDate })}
              className="min-h-10 items-center justify-center rounded-full bg-primary px-4"
            >
              <Text className="text-[15px] font-t3-medium text-primary-foreground">
                Move to{" "}
                {dateFromTaskDate(pickedDate).toLocaleDateString(undefined, {
                  weekday: "long",
                  month: "short",
                  day: "numeric",
                })}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => setPicking(false)}
              className="min-h-11 justify-center px-1"
            >
              <Text className="text-foreground-muted">Back</Text>
            </Pressable>
          </View>
        </>
      ) : (
        <>
          <View className="flex-row items-center px-2 pb-1">
            <Text
              accessibilityRole="header"
              className="flex-1 text-[13px] font-t3-semibold text-foreground-tertiary"
            >
              {moving.length > 1 ? `Move ${moving.length} tasks to` : "Move to"}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close"
              hitSlop={8}
              onPress={() => navigation.goBack()}
            >
              <SymbolView
                name={symbol("xmark", "close")}
                size={14}
                tintColorClassName="accent-icon-muted"
              />
            </Pressable>
          </View>
          <View className="overflow-hidden rounded-2xl bg-subtle">
            {entries.filter(shortcut).map(renderEntry)}
          </View>
          <View className="mt-2.5 overflow-hidden rounded-2xl bg-subtle">
            {entries.filter(generalBacklog).map(renderEntry)}
            <MoveRow label="Pick a date" chevron onPress={() => setPicking(true)} />
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: more }}
            onPress={() => setMore(!more)}
            className="min-h-11 justify-center px-3"
          >
            <Text className="text-[13px] font-t3-medium text-foreground-muted">
              {more ? "Fewer destinations" : "More destinations"}
            </Text>
          </Pressable>
          {more ? (
            <View className="overflow-hidden rounded-2xl bg-subtle">
              {entries
                .filter((entry) => !shortcut(entry) && !generalBacklog(entry))
                .map(renderEntry)}
            </View>
          ) : null}
        </>
      )}
    </ScrollView>
  );
}

function MoveRow(props: {
  readonly label: string;
  readonly hint?: string | undefined;
  readonly checked?: boolean;
  readonly chevron?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.checked }}
      onPress={props.onPress}
      className="min-h-[50px] flex-row items-center gap-3 border-b border-border px-3"
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <Text className="flex-1 text-[16px] text-foreground">{props.label}</Text>
      {props.hint ? (
        <Text className="text-[14.5px] text-foreground-tertiary">{props.hint}</Text>
      ) : null}
      {props.checked || props.chevron ? (
        <SymbolView
          name={symbol(props.checked ? "checkmark" : "chevron.right")}
          size={16}
          tintColorClassName="accent-icon"
        />
      ) : null}
    </Pressable>
  );
}
