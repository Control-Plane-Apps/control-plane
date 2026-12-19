import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { PillNoticeHost } from "../../components/PillNotice";
import { ScreenScrollView as ScrollView } from "../../components/ScreenScrollView";
import { AccountsList } from "../claude-plans/AccountsSheet";
import { ClaudePlansSection } from "../claude-plans/ClaudePlansSection";
import { useUsageMeter } from "../usage/useUsageMeter";
import { SettingsScreen, SettingsTopBand } from "./components/SettingsScreen";

/**
 * Settings > Accounts: the Accounts sheet's list as a Settings page, because
 * the app-root overlay draws under the Settings form sheet. Choosing a Claude
 * plan moves Projects to it and shows the Undo pill here. "Claude account"
 * above it chooses the plan for the Assistant and for Projects separately.
 */
export function SettingsAccountsRouteScreen() {
  const insets = useSafeAreaInsets();
  const { providers, plans } = useUsageMeter();
  return (
    <SettingsScreen title="Accounts">
      <View className="flex-1 bg-settings-page">
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          className="flex-1"
          contentContainerClassName="gap-[22px] px-4 pt-4"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        >
          <ClaudePlansSection />
          <AccountsList
            providers={providers}
            pending={plans.pending}
            onChooseClaude={(accountId) => plans.choose("projects", accountId, true)}
          />
        </ScrollView>
        <SettingsTopBand />
        {/* The app-root pill host sits under this sheet; no tab bar to clear here. */}
        <PillNoticeHost bottomOffset={16} />
      </View>
    </SettingsScreen>
  );
}
