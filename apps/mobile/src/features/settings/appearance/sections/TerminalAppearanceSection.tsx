import { useCallback } from "react";
import { Platform } from "react-native";

import {
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  TERMINAL_FONT_SIZE_STEP,
} from "../../../../lib/appearancePreferences";
import { SettingsSection } from "../../components/SettingsSection";
import { SettingsSwitchRow } from "../../components/SettingsSwitchRow";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";
import {
  AppearancePreviewSeparator,
  TerminalAppearancePreview,
} from "../components/AppearancePreviews";
import { FontSizeSliderRow } from "../components/FontSizeSliderRow";

// The iPhone (Phone-Settings-Appearance) drops the preview and row icons.
const SHOWS_PREVIEW = Platform.OS === "android";

export function TerminalAppearanceSection() {
  const { isReady, appearance, setTerminalFontSize } = useAppearancePreferences();
  const custom = appearance.isTerminalFontSizeCustom;

  const handleToggleCustom = useCallback(
    (enabled: boolean) => {
      setTerminalFontSize(enabled ? appearance.terminalFontSize : null);
    },
    [appearance.terminalFontSize, setTerminalFontSize],
  );

  return (
    <SettingsSection card title="Terminal">
      {SHOWS_PREVIEW ? <TerminalAppearancePreview fontSize={appearance.terminalFontSize} /> : null}
      {SHOWS_PREVIEW ? <AppearancePreviewSeparator /> : null}
      <SettingsSwitchRow
        accessibilityLabel="Custom terminal font size"
        disabled={!isReady}
        icon={SHOWS_PREVIEW ? "terminal" : undefined}
        label="Custom font size"
        onValueChange={handleToggleCustom}
        value={custom}
      />
      {custom ? (
        <FontSizeSliderRow
          disabled={!isReady}
          icon={SHOWS_PREVIEW ? "textformat.size" : undefined}
          label="Font size"
          max={MAX_TERMINAL_FONT_SIZE}
          min={MIN_TERMINAL_FONT_SIZE}
          onChange={setTerminalFontSize}
          step={TERMINAL_FONT_SIZE_STEP}
          value={appearance.terminalFontSize}
          valueLabel={`${appearance.terminalFontSize.toFixed(1)} pt`}
          inlineValue={appearance.terminalFontSize.toFixed(1)}
        />
      ) : null}
    </SettingsSection>
  );
}
