import { MaterialListRow } from "../../../components/MaterialListRow";
import { useNavigation } from "@react-navigation/native";
import type { ComponentProps } from "react";
import { Platform, Pressable, View } from "react-native";

import { SymbolView } from "../../../components/AppSymbol";
import { AppText as Text } from "../../../components/AppText";
import type { SettingsLegalDocumentTarget, SettingsSheetTarget } from "./settings-sheet-targets";
import { cn } from "../../../lib/cn";
import { SettingsGlyph, type SettingsGlyphName } from "./SettingsGlyph";
import { useSettingsRowIsLast } from "./settingsRowPosition";

type SymbolName = ComponentProps<typeof SymbolView>["name"];

/** The leading icon: a Phone-Settings glyph, or a platform symbol where the set has none. */
export function SettingsRowIcon(props: {
  readonly icon?: SymbolName;
  readonly glyph?: SettingsGlyphName;
  readonly size: number;
}) {
  if (props.glyph) {
    return (
      <SettingsGlyph
        name={props.glyph}
        size={props.size}
        colorClassName="accent-foreground"
        strokeWidth={Platform.OS === "android" ? undefined : 1.36}
      />
    );
  }
  if (!props.icon) return null;
  return (
    <SymbolView
      name={props.icon}
      size={props.size}
      tintColorClassName={Platform.OS === "android" ? "accent-icon" : "accent-foreground"}
      type="monochrome"
      weight="regular"
    />
  );
}

/** The trailing chevron of a Settings row: 16pt, 2.4 pen, light grey. */
export function SettingsChevron() {
  return (
    <SettingsGlyph
      name="chevron"
      size={16}
      strokeWidth={2.4}
      colorClassName="accent-settings-chevron"
    />
  );
}

export function SettingsRow(props: {
  readonly disabled?: boolean;
  readonly icon?: SymbolName;
  /** Phone-Settings glyph; wins over `icon`. */
  readonly glyph?: SettingsGlyphName;
  readonly label: string;
  readonly value?: string;
  readonly valuePosition?: "below" | "trailing";
  readonly target?: SettingsSheetTarget;
  readonly fullScreenTarget?: SettingsLegalDocumentTarget;
  readonly onPress?: () => void;
}) {
  const navigation = useNavigation();
  const last = useSettingsRowIsLast();
  if (Platform.OS === "android") {
    return (
      <MaterialListRow
        title={props.label}
        subtitle={props.valuePosition === "trailing" ? undefined : props.value}
        accessibilityLabel={[props.label, props.value].filter(Boolean).join(", ")}
        trailing={
          props.valuePosition === "trailing" && props.value ? (
            <View className="flex-row items-center gap-3">
              <Text className="text-sm text-foreground-muted">{props.value}</Text>
              <SymbolView name="chevron.right" size={16} tintColorClassName="accent-chevron" />
            </View>
          ) : undefined
        }
        disabled={props.disabled}
        leading={<SettingsRowIcon icon={props.icon} glyph={props.glyph} size={24} />}
        onPress={() => {
          if (props.target)
            navigation.navigate("SettingsSheet", {
              screen: "SettingsContent",
              params: { screen: props.target },
            });
          else if (props.fullScreenTarget) navigation.navigate(props.fullScreenTarget);
          else props.onPress?.();
        }}
      />
    );
  }
  // Phone-Settings row: 54pt, icon slot 24 wide, 13 gap, the separator runs
  // under the text area only and stops on the last row.
  const hasIcon = props.glyph !== undefined || props.icon !== undefined;
  const content = (
    <View
      className={cn(
        "h-[54px] flex-row items-center gap-[13px] pl-4",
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
          "min-w-0 flex-1 flex-row items-center gap-2 self-stretch pr-[14px]",
          !last && "border-b border-separator",
        )}
      >
        <Text className="min-w-0 flex-1 text-setting text-foreground" numberOfLines={1}>
          {props.label}
        </Text>
        {props.value ? (
          <Text
            className="max-w-[180px] text-right text-setting text-foreground-muted"
            ellipsizeMode="middle"
            numberOfLines={1}
          >
            {props.value}
          </Text>
        ) : null}
        <SettingsChevron />
      </View>
    </View>
  );

  const target = props.target;
  if (target) {
    return (
      <Pressable
        accessibilityLabel={props.label}
        accessibilityRole="button"
        disabled={props.disabled}
        onPress={() =>
          navigation.navigate("SettingsSheet", {
            screen: "SettingsContent",
            params: { screen: target },
          })
        }
      >
        {content}
      </Pressable>
    );
  }

  const fullScreenTarget = props.fullScreenTarget;
  if (fullScreenTarget) {
    return (
      <Pressable
        accessibilityLabel={props.label}
        accessibilityRole="button"
        disabled={props.disabled}
        onPress={() => navigation.navigate(fullScreenTarget)}
      >
        {content}
      </Pressable>
    );
  }

  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="button"
      disabled={props.disabled}
      onPress={props.onPress}
    >
      {content}
    </Pressable>
  );
}
