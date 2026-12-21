import { ActionSheetIOS } from "react-native";
import { AppText } from "../../components/AppText";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import { claudePlanMachinesLine } from "./mobileClaudePlans";
import { useMobileClaudePlans } from "./useMobileClaudePlans";

/**
 * Settings > Accounts, "Claude account": the one Claude plan the Assistant and
 * Projects run on. Machines show in one line only while one is still behind.
 */
export function ClaudePlansSection() {
  const plans = useMobileClaudePlans(true);
  if (!plans.accounts.length) return null;
  const machinesLine = plans.state
    ? claudePlanMachinesLine(plans.state.machines, plans.machineLabel)
    : null;
  const splitLine = plans.split
    ? "The Assistant still uses another account. Choose an account to use it everywhere."
    : null;
  const note = plans.error || splitLine || machinesLine;
  const account = plans.accounts.find((entry) => entry.id === plans.activeAccountId);
  return (
    <>
      <SettingsSection title="Claude account">
        <SettingsRow
          label="Claude"
          value={account?.label ?? (plans.state ? "Default" : "Unavailable")}
          disabled={plans.pending}
          onPress={() => showClaudeAccountPicker(plans.accounts, plans.choose)}
        />
      </SettingsSection>
      {note ? (
        <AppText className="-mt-[14px] px-4 text-detail text-settings-section-title">
          {note}
        </AppText>
      ) : null}
    </>
  );
}

/** The Claude account picker: every plan, including the ones not in use. */
export function showClaudeAccountPicker(
  accounts: ReadonlyArray<{ readonly id: string; readonly label: string }>,
  choose: (accountId: string) => void,
) {
  ActionSheetIOS.showActionSheetWithOptions(
    {
      title: "Claude account",
      message: "The Assistant and Projects use this account on every machine.",
      options: [...accounts.map((entry) => entry.label), "Cancel"],
      cancelButtonIndex: accounts.length,
    },
    (index) => {
      const choice = accounts[index];
      if (choice) choose(choice.id);
    },
  );
}

/** The Accounts row's value on Settings: the Claude plan in use, when there is a choice. */
export function useClaudePlanLabel(): string | undefined {
  const plans = useMobileClaudePlans();
  if (!plans.accounts.length) return undefined;
  return plans.accounts.find((entry) => entry.id === plans.activeAccountId)?.label;
}
