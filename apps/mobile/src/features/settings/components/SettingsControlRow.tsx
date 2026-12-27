import type { ComponentProps, ReactNode } from "react";
import { Platform, View } from "react-native";

import { SymbolView } from "../../../components/AppSymbol";
import { AppText as Text } from "../../../components/AppText";
import { cn } from "../../../lib/cn";
import type { SettingsGlyphName } from "./SettingsGlyph";
import { SettingsRowIcon } from "./SettingsRow";
import { useSettingsRowIsLast } from "./settingsRowPosition";

export function SettingsControlRow(props: {
  readonly disabled?: boolean;
  /** Leading platform symbol. Phone-Settings control rows usually have none. */
  readonly icon?: ComponentProps<typeof SymbolView>["name"];
  readonly glyph?: SettingsGlyphName;
  readonly label: string;
  readonly subtitle?: string;
  readonly children: ReactNode;
}) {
  const last = useSettingsRowIsLast();
  const hasIcon = props.glyph !== undefined || props.icon !== undefined;
  if (Platform.OS === "android") {
    return (
      <View
        className={cn(
          "flex-row items-center gap-4 p-4 min-h-14 py-3",
          props.subtitle && "min-h-18",
          props.disabled && "opacity-[0.45]",
        )}
      >
        {hasIcon ? <SettingsRowIcon icon={props.icon} glyph={props.glyph} size={24} /> : null}
        <View className="min-w-0 flex-1 gap-1">
          <Text className="text-base text-foreground">{props.label}</Text>
          {props.subtitle ? (
            <Text className="text-sm text-foreground-muted">{props.subtitle}</Text>
          ) : null}
        </View>
        {props.children}
      </View>
    );
  }
  // Phone-Settings control row: 54pt, the same inset separator as SettingsRow,
  // the label straight after the 16pt inset when there is no icon.
  return (
    <View
      className={cn(
        "min-h-[54px] flex-row items-center gap-[13px] pl-4",
        props.disabled && "opacity-[0.45]",
      )}
    >
      {hasIcon ? (
        <View className="w-6 items-center">
          <SettingsRowIcon icon={props.icon} glyph={props.glyph} size={23} />
        </View>
      ) : null}
      <View
        className={cn(
          "min-w-0 flex-1 flex-row items-center gap-2 self-stretch py-2 pr-[14px]",
          !last && "border-b border-separator",
        )}
      >
        <View className="min-w-0 flex-1">
          <Text className="text-setting text-foreground">{props.label}</Text>
          {props.subtitle ? (
            <Text className="text-sm text-foreground-muted">{props.subtitle}</Text>
          ) : null}
        </View>
        {props.children}
      </View>
    </View>
  );
}
