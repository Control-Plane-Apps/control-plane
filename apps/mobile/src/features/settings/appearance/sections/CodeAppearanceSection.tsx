import { useCallback } from "react";
import { Platform } from "react-native";

import {
  CODE_FONT_SIZE_STEP,
  MAX_CODE_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
} from "../../../../lib/appearancePreferences";
import { SettingsSection } from "../../components/SettingsSection";
import { SettingsSwitchRow } from "../../components/SettingsSwitchRow";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";
import {
  AppearancePreviewSeparator,
  CodeAppearancePreview,
} from "../components/AppearancePreviews";
import { FontSizeSliderRow } from "../components/FontSizeSliderRow";

// The iPhone (Phone-Settings-Appearance) drops the preview and row icons.
const SHOWS_PREVIEW = Platform.OS === "android";

export function CodeAppearanceSection() {
  const { isReady, appearance, setCodeFontSize, setCodeWordBreak } = useAppearancePreferences();
  const custom = appearance.isCodeFontSizeCustom;

  const handleToggleCustom = useCallback(
    (enabled: boolean) => {
      setCodeFontSize(enabled ? appearance.codeFontSize : null);
    },
    [appearance.codeFontSize, setCodeFontSize],
  );

  return (
    <SettingsSection card title="Code & Diffs">
      {SHOWS_PREVIEW ? (
        <CodeAppearancePreview
          fontSize={appearance.codeFontSize}
          wordBreak={appearance.codeWordBreak}
        />
      ) : null}
      {SHOWS_PREVIEW ? <AppearancePreviewSeparator /> : null}
      <SettingsSwitchRow
        accessibilityLabel="Custom code font size"
        disabled={!isReady}
        icon={SHOWS_PREVIEW ? "chevron.left.forwardslash.chevron.right" : undefined}
        label="Custom font size"
        onValueChange={handleToggleCustom}
        value={custom}
      />
      {custom ? (
        <FontSizeSliderRow
          disabled={!isReady}
          icon={SHOWS_PREVIEW ? "textformat.size" : undefined}
          label="Font size"
          max={MAX_CODE_FONT_SIZE}
          min={MIN_CODE_FONT_SIZE}
          onChange={setCodeFontSize}
          step={CODE_FONT_SIZE_STEP}
          value={appearance.codeFontSize}
          valueLabel={`${appearance.codeFontSize} pt`}
          inlineValue={`${appearance.codeFontSize}`}
        />
      ) : null}
      <SettingsSwitchRow
        disabled={!isReady}
        icon={SHOWS_PREVIEW ? "text.word.spacing" : undefined}
        label="Word break"
        onValueChange={setCodeWordBreak}
        value={appearance.codeWordBreak}
      />
    </SettingsSection>
  );
}
