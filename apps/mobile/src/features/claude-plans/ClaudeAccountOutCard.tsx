import { useState } from "react";
import { Pressable, View, type StyleProp, type ViewStyle } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { MOBILE_CARD_SHADOW } from "../../lib/typography";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { claudeOutSuggestion, shortDuration } from "../usage/usageMeter";
import { useMinuteClock, useUsageMeter } from "../usage/useUsageMeter";
import { AccountsSheet } from "./AccountsSheet";

/**
 * Shown above a Claude thread's composer while the Claude plan in use is out: when it comes back, a one-tap switch to the plan with the most left,
 * and the full Accounts sheet. Renders nothing otherwise, including for
 * threads on other providers and when there is only one Claude plan.
 */
export function ClaudeAccountOutCard(props: {
  /** The thread's provider driver; the card only appears for `claudeAgent`. */
  readonly providerDriver: string | null | undefined;
  readonly style?: StyleProp<ViewStyle>;
}) {
  const { providers, plans } = useUsageMeter();
  const now = useMinuteClock();
  const [sheetOpen, setSheetOpen] = useState(false);
  const { themeAppearance } = useAppearancePreferences();
  // Phone-Accounts-Chat: the raised card shadow (0 6 24 at 6%).
  const cardShadow = {
    shadowOffset: MOBILE_CARD_SHADOW.shadowOffset,
    shadowRadius: MOBILE_CARD_SHADOW.shadowRadius,
    ...MOBILE_CARD_SHADOW[themeAppearance === "dark" ? "dark" : "light"],
  };
  const suggestion = props.providerDriver === "claudeAgent" ? claudeOutSuggestion(providers) : null;
  const alternative = suggestion?.alternative ?? null;
  return (
    <>
      {suggestion ? (
        <View
          accessibilityRole="alert"
          className="gap-3.5 rounded-[28px] border border-hairline bg-card pt-[17px] pr-3 pb-3 pl-[18px]"
          style={[cardShadow, props.style]}
        >
          <View className="flex-row items-baseline gap-2 pr-2">
            <Text
              className="min-w-0 flex-1 text-[17px] leading-[23px] font-t3-semibold text-foreground"
              numberOfLines={2}
            >
              Claude {suggestion.out.label} is out
            </Text>
            {suggestion.out.resetsAt !== null ? (
              <Text
                className="shrink-0 text-right text-[15px] leading-[23px] text-foreground-muted"
                numberOfLines={1}
              >
                Resets in {shortDuration(suggestion.out.resetsAt - now)}
              </Text>
            ) : null}
          </View>
          <View className="flex-row flex-wrap items-center gap-1">
            {alternative?.planAccountId ? (
              <Pressable
                accessibilityRole="button"
                accessibilityHint="The Assistant and Projects switch to this Claude account"
                disabled={plans.pending}
                className="h-11 justify-center rounded-full bg-foreground px-[18px] active:opacity-80"
                onPress={() => plans.choose(alternative.planAccountId!)}
              >
                <Text className="text-base leading-5 font-t3-medium text-screen">
                  Use {alternative.label}, {alternative.remaining}% left
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              className="h-11 justify-center rounded-full px-3 active:opacity-60"
              onPress={() => setSheetOpen(true)}
            >
              <Text className="text-base leading-5 font-t3-medium text-foreground-secondary">
                All accounts
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}
      {sheetOpen ? (
        <AccountsSheet
          providers={providers}
          pending={plans.pending}
          accounts={plans.accounts}
          onChooseClaude={(accountId) => {
            plans.choose(accountId);
            setSheetOpen(false);
          }}
          onClose={() => setSheetOpen(false)}
        />
      ) : null}
    </>
  );
}
