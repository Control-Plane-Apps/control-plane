import { Platform, Pressable, View } from "react-native";

import { AppText } from "../../../../components/AppText";
import { SegmentedControl } from "../../../../components/SegmentedControl";
import { cn } from "../../../../lib/cn";
import type { UiFont } from "../../../../lib/uiFont";
import { SettingsGlyph } from "../../components/SettingsGlyph";
import { SettingsSection } from "../../components/SettingsSection";
import { useSettingsRowIsLast } from "../../components/settingsRowPosition";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";

const FONT_OPTIONS: ReadonlyArray<{ readonly value: UiFont; readonly label: string }> = [
  { value: "system", label: "System" },
  { value: "inter", label: "Inter" },
  { value: "dm-sans", label: "DM Sans" },
];

// Phone-Settings-Appearance lists Inter, System, DM Sans as check rows.
const IOS_FONT_OPTIONS: ReadonlyArray<{ readonly value: UiFont; readonly label: string }> = [
  { value: "inter", label: "Inter" },
  { value: "system", label: "System" },
  { value: "dm-sans", label: "DM Sans" },
];

const FONT_DESCRIPTIONS: Record<UiFont, string> = {
  inter: "Uses Inter.",
  system: "Uses the system font.",
  "dm-sans": "Uses DM Sans.",
};

function FontCheckRow(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const last = useSettingsRowIsLast();
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="radio"
      accessibilityState={{ checked: props.selected, disabled: props.disabled }}
      className={cn("h-[54px] flex-row items-center pl-4", props.disabled && "opacity-[0.45]")}
      disabled={props.disabled}
      onPress={props.onPress}
    >
      <View
        className={cn(
          "min-w-0 flex-1 flex-row items-center gap-2 self-stretch pr-[14px]",
          !last && "border-b border-separator",
        )}
      >
        <AppText className="min-w-0 flex-1 text-setting text-foreground" numberOfLines={1}>
          {props.label}
        </AppText>
        {props.selected ? (
          <SettingsGlyph name="check" size={19} colorClassName="accent-foreground" />
        ) : null}
      </View>
    </Pressable>
  );
}

export function FontAppearanceSection() {
  const { isReady, appearance, setUiFont } = useAppearancePreferences();

  if (Platform.OS === "ios") {
    return (
      <SettingsSection title="Font">
        {IOS_FONT_OPTIONS.map((option) => (
          <FontCheckRow
            key={option.value}
            disabled={!isReady}
            label={option.label}
            onPress={() => setUiFont(option.value)}
            selected={appearance.uiFont === option.value}
          />
        ))}
      </SettingsSection>
    );
  }

  return (
    <SettingsSection card title="Font">
      <View className="gap-3 p-4">
        <SegmentedControl
          options={FONT_OPTIONS}
          selected={appearance.uiFont}
          onSelect={(value) => {
            if (isReady) setUiFont(value);
          }}
        />
        <AppText className="text-sm text-foreground-muted">
          {FONT_DESCRIPTIONS[appearance.uiFont]}
        </AppText>
      </View>
    </SettingsSection>
  );
}
