import type { ReactNode } from "react";
import { Platform, View } from "react-native";

import { AppText as Text } from "../../../components/AppText";
import { SettingsRowPositions } from "./settingsRowPosition";

export function SettingsSection(props: {
  readonly title?: string;
  readonly trailing?: ReactNode;
  readonly children: ReactNode;
  /** Force the grouped card background; Android otherwise lists options flat. */
  readonly card?: boolean;
}) {
  if (Platform.OS === "android") {
    return (
      <View className="gap-2">
        {props.title ? (
          <View className="flex-row items-center justify-between gap-3">
            <Text className="px-4 text-sm font-t3-medium text-primary">{props.title}</Text>
            {props.trailing}
          </View>
        ) : null}
        <View className="overflow-hidden rounded-[28px] bg-card">{props.children}</View>
      </View>
    );
  }
  // Phone-Settings: a 15/20 regular heading inset 16 above a white card with
  // a 0.07 border; rows draw inset separators except the last.
  return (
    <View>
      {props.title ? (
        <View className="flex-row items-center justify-between gap-3 px-4 pb-2">
          <Text className="text-detail text-settings-section-title">{props.title}</Text>
          {props.trailing}
        </View>
      ) : null}
      <View className="overflow-hidden rounded-[24px] border border-settings-card-border border-continuous bg-card">
        <SettingsRowPositions>{props.children}</SettingsRowPositions>
      </View>
    </View>
  );
}
