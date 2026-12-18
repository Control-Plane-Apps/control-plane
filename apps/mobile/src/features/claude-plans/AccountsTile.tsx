import { useState } from "react";
import { Pressable, View, type StyleProp, type ViewStyle } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { MOBILE_CARD_SHADOW } from "../../lib/typography";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { meterSummary } from "../usage/usageMeter";
import { UsageRings } from "../usage/UsageRings";
import { useMeterColors, useUsageMeter } from "../usage/useUsageMeter";
import { AccountSwitchToastHost } from "./accountSwitchToast";
import { AccountsSheet } from "./AccountsSheet";

const MAX_RINGS = 4;

/**
 * Main screen tile: every provider's rings and, when a provider is out, its
 * name in red. Opens the Accounts sheet. Renders nothing when no provider
 * reports usage.
 */
export function AccountsTile(props: { readonly style?: StyleProp<ViewStyle> }) {
  const { providers, plans } = useUsageMeter();
  const colors = useMeterColors();
  const [open, setOpen] = useState(false);
  const { themeAppearance } = useAppearancePreferences();
  const cardShadow = {
    shadowOffset: MOBILE_CARD_SHADOW.shadowOffset,
    shadowRadius: MOBILE_CARD_SHADOW.shadowRadius,
    ...MOBILE_CARD_SHADOW[themeAppearance === "dark" ? "dark" : "light"],
  };
  if (providers.length === 0) return null;
  const rings = providers.slice(0, MAX_RINGS);
  const outProvider = providers.find((provider) => provider.out);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Accounts. ${meterSummary(providers)}`}
        className="h-[118px] justify-between rounded-[28px] border border-hairline bg-card px-[18px] pt-[18px] pb-4 active:opacity-70"
        style={[cardShadow, props.style]}
        onPress={() => setOpen(true)}
      >
        <Text className="text-row text-foreground" numberOfLines={1}>
          Accounts
        </Text>
        <View className="h-8 w-full flex-row items-center gap-2">
          <UsageRings size={32} rings={rings} />
          <View className="flex-1" />
          {outProvider ? (
            <Text className="text-detail" numberOfLines={1} style={{ color: colors.out }}>
              {outProvider.label} out
            </Text>
          ) : null}
        </View>
      </Pressable>
      {open ? (
        <AccountsSheet
          providers={providers}
          pending={plans.pending}
          onChooseClaude={(accountId) => {
            plans.choose("projects", accountId, true);
            setOpen(false);
          }}
          onClose={() => setOpen(false)}
        />
      ) : null}
      <AccountSwitchToastHost />
    </>
  );
}
