import type { ComponentProps } from "react";

import { ThemedSwitch } from "../../../components/ThemedSwitch";
import { SettingsControlRow } from "./SettingsControlRow";

export function SettingsSwitchRow(
  props: Omit<ComponentProps<typeof SettingsControlRow>, "children"> & {
    readonly value: boolean;
    readonly onValueChange: (value: boolean) => void;
    /** Defaults to the label. */
    readonly accessibilityLabel?: string;
  },
) {
  return (
    <SettingsControlRow
      disabled={props.disabled}
      icon={props.icon}
      glyph={props.glyph}
      label={props.label}
      subtitle={props.subtitle}
    >
      <ThemedSwitch
        accessibilityLabel={props.accessibilityLabel ?? props.label}
        disabled={props.disabled}
        onValueChange={props.onValueChange}
        tone="settings"
        value={props.value}
      />
    </SettingsControlRow>
  );
}
