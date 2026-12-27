import { Platform } from "react-native";

import {
  BASE_FONT_SIZE_STEP,
  MAX_BASE_FONT_SIZE,
  MIN_BASE_FONT_SIZE,
} from "../../../../lib/appearancePreferences";
import { SettingsSection } from "../../components/SettingsSection";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";
import {
  AppearancePreviewSeparator,
  TextAppearancePreview,
} from "../components/AppearancePreviews";
import { FontSizeSliderRow } from "../components/FontSizeSliderRow";

// The iPhone (Phone-Settings-Appearance) drops the preview: one inline row.
const SHOWS_PREVIEW = Platform.OS === "android";

export function TextAppearanceSection() {
  const { isReady, appearance, setBaseFontSize } = useAppearancePreferences();

  return (
    <SettingsSection card title="Text">
      {SHOWS_PREVIEW ? <TextAppearancePreview fontSize={appearance.baseFontSize} /> : null}
      {SHOWS_PREVIEW ? <AppearancePreviewSeparator /> : null}
      <FontSizeSliderRow
        disabled={!isReady}
        icon={SHOWS_PREVIEW ? "textformat.size" : undefined}
        label="Text size"
        max={MAX_BASE_FONT_SIZE}
        min={MIN_BASE_FONT_SIZE}
        onChange={setBaseFontSize}
        step={BASE_FONT_SIZE_STEP}
        value={appearance.baseFontSize}
        valueLabel={`${appearance.baseFontSize} pt`}
        inlineValue={`${appearance.baseFontSize}`}
      />
    </SettingsSection>
  );
}
