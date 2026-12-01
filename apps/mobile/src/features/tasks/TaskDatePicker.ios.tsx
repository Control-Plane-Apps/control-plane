import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import {
  dateFromTaskDate,
  taskDateFromDate,
  type TaskDatePickerProps,
} from "./TaskDatePicker.shared";
import { symbol } from "./taskUi";

export function TaskDatePicker(props: TaskDatePickerProps) {
  const [month, setMonth] = useState(() => {
    const date = dateFromTaskDate(props.value);
    return new Date(date.getFullYear(), date.getMonth(), 1, 12);
  });
  const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const offset = month.getDay();
  return (
    <View className="px-2">
      <View className="flex-row items-center justify-between">
        <View className="absolute inset-0 items-center justify-center" pointerEvents="none">
          <Text
            accessibilityRole="header"
            className="text-center text-[16px] font-t3-semibold text-foreground"
          >
            {month.toLocaleDateString(undefined, { month: "long", year: "numeric" })}
          </Text>
        </View>
        {[-1, 1].map((direction) => (
          <Pressable
            key={direction}
            accessibilityRole="button"
            accessibilityLabel={direction < 0 ? "Previous month" : "Next month"}
            className="size-11 items-center justify-center"
            onPress={() =>
              setMonth(new Date(month.getFullYear(), month.getMonth() + direction, 1, 12))
            }
          >
            <SymbolView
              name={symbol(direction < 0 ? "chevron.left" : "chevron.right")}
              size={16}
              tintColorClassName="accent-icon"
            />
          </Pressable>
        ))}
      </View>
      <View className="flex-row">
        {Array.from({ length: 7 }, (_, day) => (
          <Text key={day} className="flex-1 py-2 text-center text-[13px] text-foreground-tertiary">
            {new Date(2023, 0, day + 1, 12).toLocaleDateString(undefined, { weekday: "narrow" })}
          </Text>
        ))}
      </View>
      {Array.from({ length: Math.ceil((offset + days) / 7) }, (_, week) => (
        <View key={week} className="flex-row">
          {Array.from({ length: 7 }, (_, weekday) => {
            const day = week * 7 + weekday - offset + 1;
            if (day < 1 || day > days) return <View key={weekday} className="flex-1" />;
            const date = new Date(month.getFullYear(), month.getMonth(), day, 12);
            const value = taskDateFromDate(date);
            const selected = props.value === value;
            return (
              <Pressable
                key={weekday}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                accessibilityLabel={date.toLocaleDateString(undefined, { dateStyle: "full" })}
                className="h-[44px] flex-1 justify-center"
                onPress={() => props.onChange(value)}
              >
                <View
                  className={`h-[40px] items-center justify-center rounded-full ${selected ? "bg-primary" : ""}`}
                >
                  <Text
                    className={`text-[16px] ${selected ? "text-primary-foreground" : "text-foreground"}`}
                  >
                    {day}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </View>
      ))}
    </View>
  );
}
