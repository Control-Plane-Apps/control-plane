import { Platform, Switch, type SwitchProps } from "react-native";

import { MaterialSwitch } from "./MaterialSwitch";

export type ThemedSwitchProps = Pick<
  SwitchProps,
  | "accessibilityHint"
  | "accessibilityLabel"
  | "disabled"
  | "onValueChange"
  | "style"
  | "testID"
  | "value"
>;

export function ThemedSwitch(
  props: ThemedSwitchProps & {
    /** `settings`: the Phone-Settings blue track. iOS only; Android keeps Material. */
    readonly tone?: "default" | "settings";
  },
) {
  const { tone, ...switchProps } = props;
  if (Platform.OS === "android") {
    return <MaterialSwitch {...switchProps} />;
  }
  const settings = tone === "settings";
  return (
    <Switch
      {...switchProps}
      ios_backgroundColorClassName={
        settings ? "accent-settings-control-off" : "accent-switch-inactive-track"
      }
      trackColorOffClassName={
        settings ? "accent-settings-control-off" : "accent-switch-inactive-track"
      }
      trackColorOnClassName={settings ? "accent-settings-accent" : "accent-switch-active-track"}
    />
  );
}
