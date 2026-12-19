import { Pressable, ScrollView, View, useWindowDimensions } from "react-native";
import Animated, { FadeIn, SlideInDown } from "react-native-reanimated";

import { AppGlyph } from "../../components/AppSymbolGlyph";
import { AppText as Text } from "../../components/AppText";
import { OverlayPortal } from "../../components/OverlayPortal";
import { cn } from "../../lib/cn";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import {
  accountsSections,
  type MeterAccount,
  type MeterProvider,
  shortDuration,
} from "../usage/usageMeter";
import { UsageRings } from "../usage/UsageRings";
import { useMeterColors, useMinuteClock, useUsageMeter } from "../usage/useUsageMeter";

/**
 * Every provider account with what it has left (Phone-Accounts): a titled
 * card per provider with several accounts, then one untitled card for the
 * rest. Claude plans are switchable: tapping one moves Projects to it (the
 * Assistant keeps its own plan, chosen under Claude account in Settings > Accounts). Codex and
 * other providers' accounts are read-only until the server can select them
 * (GAPS E3), so they show no check mark and do not press.
 *
 * Shared by the Accounts sheet and the Settings > Accounts page, which cannot
 * use the app-root overlay because the Settings form sheet covers it.
 */
export function AccountsList(props: {
  readonly providers: readonly MeterProvider[];
  readonly pending: boolean;
  readonly onChooseClaude: (accountId: string) => void;
}) {
  const sections = accountsSections(props.providers);
  if (sections.length === 0) {
    return (
      <Text className="py-10 text-center text-base text-foreground-muted">
        No connected provider reports usage.
      </Text>
    );
  }
  return (
    <View className="gap-[22px]">
      {sections.map((section) => (
        <View key={section.key}>
          {section.title ? (
            <Text
              accessibilityRole="header"
              className="px-4 pb-2 text-detail text-settings-section-title"
            >
              {section.title}
            </Text>
          ) : null}
          <View className="overflow-hidden rounded-[24px] border border-settings-card-border border-continuous bg-card">
            {section.rows.map((row, index) => (
              <AccountRow
                key={row.account.key}
                provider={row.provider}
                account={row.account}
                label={row.label}
                last={index === section.rows.length - 1}
                disabled={props.pending}
                onChoose={props.onChooseClaude}
              />
            ))}
          </View>
        </View>
      ))}
    </View>
  );
}

/**
 * The Accounts sheet over the Main screen or a thread. Rendered through the
 * app-root overlay so it can open from either; the caller owns the plans hook,
 * because the overlay sits outside the navigator.
 */
export function AccountsSheet(props: {
  readonly providers: readonly MeterProvider[];
  readonly pending: boolean;
  readonly onChooseClaude: (accountId: string) => void;
  readonly onClose: () => void;
}) {
  const { height } = useWindowDimensions();
  const { themeAppearance } = useAppearancePreferences();
  return (
    <OverlayPortal>
      <Animated.View entering={FadeIn.duration(160)} className="absolute inset-0">
        <Pressable
          accessibilityLabel="Close accounts"
          className="absolute inset-0"
          style={{ backgroundColor: "rgba(0,0,0,0.18)" }}
          onPress={props.onClose}
        />
      </Animated.View>
      <Animated.View
        entering={SlideInDown.duration(240)}
        accessibilityViewIsModal
        accessibilityLabel="Accounts"
        // Phone-Accounts: 36 top and 44 bottom corners, #f7f7f7, a soft upward shadow.
        className="absolute inset-x-0 bottom-0 rounded-t-[36px] rounded-b-[44px] border-continuous bg-settings-page px-4 pt-4 pb-[34px]"
        style={{
          maxHeight: height * 0.88,
          shadowColor: "#000000",
          shadowOpacity: themeAppearance === "dark" ? 0.4 : 0.1,
          shadowRadius: 16,
          shadowOffset: { width: 0, height: -8 },
          elevation: 12,
        }}
      >
        <View className="h-11 flex-row items-center">
          <View className="w-11" />
          <Text
            accessibilityRole="header"
            className="flex-1 text-center text-[17px] leading-[22px] font-t3-semibold text-foreground"
          >
            Accounts
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close"
            className="size-11 items-center justify-center rounded-full border border-hairline bg-card active:opacity-70"
            onPress={props.onClose}
          >
            <AppGlyph name="close" size={19} colorClassName="accent-icon" />
          </Pressable>
        </View>
        <ScrollView className="mt-5" showsVerticalScrollIndicator={false}>
          <AccountsList
            providers={props.providers}
            pending={props.pending}
            onChooseClaude={props.onChooseClaude}
          />
        </ScrollView>
      </Animated.View>
    </OverlayPortal>
  );
}

/**
 * The Accounts sheet with its own usage and plans: the Main screen's
 * Accounts tile opens this. Choosing a Claude plan moves Projects to it,
 * closes the sheet and shows the Undo pill (Phone-Accounts-Switched).
 */
export function UsageAccountsSheet(props: { readonly onClose: () => void }) {
  const { providers, plans } = useUsageMeter();
  return (
    <AccountsSheet
      providers={providers}
      pending={plans.pending}
      onChooseClaude={(accountId) => {
        plans.choose("projects", accountId, true);
        props.onClose();
      }}
      onClose={props.onClose}
    />
  );
}

function AccountRow(props: {
  readonly provider: MeterProvider;
  readonly account: MeterAccount;
  readonly label: string;
  readonly last: boolean;
  readonly disabled: boolean;
  readonly onChoose: (accountId: string) => void;
}) {
  const colors = useMeterColors();
  const now = useMinuteClock();
  const { account, provider } = props;
  const out = account.remaining === 0;
  const resets =
    account.resetsAt === null ? null : `Resets in ${shortDuration(account.resetsAt - now)}`;
  const switchable = provider.switchable && account.planAccountId !== null;
  const percent = account.remaining === null ? "–" : `${account.remaining}%`;
  const content = (
    <>
      <UsageRings
        size={26}
        rings={[{ driver: provider.driver, remaining: account.remaining, out }]}
      />
      {/* The separator runs under the text area only and stops on the last row. */}
      <View
        className={cn(
          "min-w-0 flex-1 flex-row items-center gap-2.5 self-stretch pr-4",
          !props.last && "border-b border-separator",
        )}
      >
        <View className="min-w-0 flex-1">
          <Text className="text-[17px] leading-[22px] text-foreground" numberOfLines={1}>
            {props.label}
          </Text>
          {resets ? (
            <Text className="text-sm leading-[18px] text-foreground-muted" numberOfLines={1}>
              {resets}
            </Text>
          ) : null}
        </View>
        <Text
          className="text-[17px] leading-[22px] tabular-nums text-foreground-secondary"
          style={out ? { color: colors.out } : undefined}
        >
          {percent}
        </Text>
        <View className="w-[19px] items-center">
          {switchable && account.selected ? (
            <AppGlyph name="done" size={19} colorClassName="accent-icon" />
          ) : null}
        </View>
      </View>
    </>
  );
  const label = `${props.label}, ${out ? "out" : `${percent} left`}${resets ? `, ${resets}` : ""}`;
  if (!switchable) {
    return (
      <View
        accessible
        accessibilityLabel={label}
        className="h-[62px] flex-row items-center gap-[13px] pl-4"
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityHint={account.selected ? undefined : "Projects switch to this account"}
      accessibilityState={{ checked: account.selected, disabled: props.disabled }}
      disabled={props.disabled}
      className="h-[62px] flex-row items-center gap-[13px] pl-4 active:bg-subtle"
      onPress={() => {
        if (!account.selected && account.planAccountId) props.onChoose(account.planAccountId);
      }}
    >
      {content}
    </Pressable>
  );
}
