import { ActionSheetIOS, View } from "react-native";
import { claudePlanStatusText } from "@t3tools/client-runtime/claude-plans";
import { AppText } from "../../components/AppText";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import { useMobileClaudePlans } from "./useMobileClaudePlans";

export function ClaudePlansSection() {
  const plans = useMobileClaudePlans(true);
  if (!plans.accounts.length) return null;
  return (
    <SettingsSection title="Claude plans">
      {(["assistant", "projects"] as const).map((role) => {
        const title = role === "assistant" ? "Assistant" : "Projects";
        const account = plans.accounts.find((entry) => entry.id === plans.state?.[role].accountId);
        return (
          <View key={role}>
            <SettingsRow
              label={title}
              icon={role === "assistant" ? "text.bubble" : "folder"}
              value={account?.label ?? (plans.state ? "Default" : "Unavailable")}
              disabled={plans.pending}
              onPress={() =>
                ActionSheetIOS.showActionSheetWithOptions(
                  {
                    title,
                    options: [...plans.accounts.map((entry) => entry.label), "Cancel"],
                    cancelButtonIndex: plans.accounts.length,
                  },
                  (index) => {
                    const choice = plans.accounts[index];
                    if (choice) plans.choose(role, choice.id);
                  },
                )
              }
            />
            {plans.state?.machines
              .filter((machine) => machine.role === role)
              .map((machine) => (
                <AppText
                  key={machine.environmentId}
                  className="px-4 pb-2 text-sm text-foreground-muted"
                >
                  {plans.machineLabel(machine.environmentId)} ·{" "}
                  {claudePlanStatusText(machine.status)}
                </AppText>
              ))}
          </View>
        );
      })}
      {plans.error ? (
        <AppText className="px-4 pb-3 text-sm text-foreground-muted">{plans.error}</AppText>
      ) : null}
    </SettingsSection>
  );
}
