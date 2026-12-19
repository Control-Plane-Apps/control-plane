import { ActionSheetIOS } from "react-native";
import { AppText } from "../../components/AppText";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import { claudePlanMachinesLine } from "./mobileClaudePlans";
import { useMobileClaudePlans } from "./useMobileClaudePlans";

/**
 * Settings > Accounts, "Claude account": which Claude plan the Assistant and
 * Projects run on. Machines show in one line only while one is still behind.
 */
export function ClaudePlansSection() {
  const plans = useMobileClaudePlans(true);
  if (!plans.accounts.length) return null;
  const machinesLine = plans.state
    ? claudePlanMachinesLine(plans.state.machines, plans.machineLabel)
    : null;
  const note = plans.error || machinesLine;
  return (
    <>
      <SettingsSection title="Claude account">
        {(["assistant", "projects"] as const).map((role) => {
          const title = role === "assistant" ? "Assistant" : "Projects";
          const account = plans.accounts.find(
            (entry) => entry.id === plans.state?.[role].accountId,
          );
          return (
            <SettingsRow
              key={role}
              label={title}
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
          );
        })}
      </SettingsSection>
      {note ? (
        <AppText className="-mt-[14px] px-4 text-detail text-settings-section-title">
          {note}
        </AppText>
      ) : null}
    </>
  );
}

/** The Accounts row's value on Settings: the plan Projects run on, when there is a choice. */
export function useClaudeProjectsPlanLabel(): string | undefined {
  const plans = useMobileClaudePlans();
  if (!plans.accounts.length) return undefined;
  return plans.accounts.find((entry) => entry.id === plans.state?.projects.accountId)?.label;
}
