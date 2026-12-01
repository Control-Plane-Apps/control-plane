import { View } from "react-native";

import { AppText } from "../../../../components/AppText";
import { SegmentedControl } from "../../../../components/SegmentedControl";
import type { UiFont } from "../../../../lib/uiFont";
import { SettingsSection } from "../../components/SettingsSection";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";

const FONT_OPTIONS: ReadonlyArray<{ readonly value: UiFont; readonly label: string }> = [
  { value: "inter", label: "Inter" },
  { value: "system", label: "System" },
  { value: "dm-sans", label: "DM Sans" },
];

const FONT_DESCRIPTIONS: Record<UiFont, string> = {
  inter: "Uses Inter.",
  system: "Uses the system font.",
  "dm-sans": "Uses DM Sans.",
};

export function FontAppearanceSection() {
  const { isReady, appearance, setUiFont } = useAppearancePreferences();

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
