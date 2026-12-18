import { Pressable, ScrollView, View, useWindowDimensions } from "react-native";
import Animated, { FadeIn, SlideInDown } from "react-native-reanimated";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { OverlayPortal } from "../../components/OverlayPortal";
import {
  accountsSections,
  type MeterAccount,
  type MeterProvider,
  shortDuration,
} from "../usage/usageMeter";
import { UsageRings } from "../usage/UsageRings";
import { useMeterColors, useMinuteClock } from "../usage/useUsageMeter";

/**
 * Every provider account with what it has left. Claude plans are switchable:
 * tapping one moves Projects to it (the Assistant keeps its own plan, chosen
 * in Settings > Claude plans). Rendered through the app-root overlay so it can
 * open from the main screen and from a thread alike; the caller owns the
 * plans hook, because the overlay sits outside the navigator.
 */
export function AccountsSheet(props: {
  readonly providers: readonly MeterProvider[];
  readonly pending: boolean;
  readonly onChooseClaude: (accountId: string) => void;
  readonly onClose: () => void;
}) {
  const { height } = useWindowDimensions();
  const sections = accountsSections(props.providers);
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
        className="absolute inset-x-0 bottom-0 rounded-t-[36px] bg-screen px-4 pt-4 pb-[34px]"
        style={{ maxHeight: height * 0.88 }}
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
            className="size-11 items-center justify-center rounded-full border border-border-subtle bg-card active:opacity-70"
            onPress={props.onClose}
          >
            <SymbolView name="xmark" size={16} tintColorClassName="accent-icon" type="monochrome" />
          </Pressable>
        </View>
        <ScrollView
          className="mt-5"
          contentContainerStyle={{ gap: 20 }}
          showsVerticalScrollIndicator={false}
        >
          {sections.length === 0 ? (
            <Text className="py-10 text-center text-base text-foreground-muted">
              No connected provider reports usage.
            </Text>
          ) : null}
          {sections.map((section) => (
            <View key={section.key}>
              {section.title ? (
                <Text
                  accessibilityRole="header"
                  className="px-4 pb-2 text-[15px] leading-5 text-foreground-muted"
                >
                  {section.title}
                </Text>
              ) : null}
              <View className="overflow-hidden rounded-[24px] border border-border-subtle bg-card">
                {section.rows.map((row) => (
                  <AccountRow
                    key={row.account.key}
                    provider={row.provider}
                    account={row.account}
                    label={row.label}
                    disabled={props.pending}
                    onChoose={props.onChooseClaude}
                  />
                ))}
              </View>
            </View>
          ))}
        </ScrollView>
      </Animated.View>
    </OverlayPortal>
  );
}

function AccountRow(props: {
  readonly provider: MeterProvider;
  readonly account: MeterAccount;
  readonly label: string;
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
      <View className="min-w-0 flex-1 flex-row items-center gap-2.5 pr-4">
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
            <SymbolView
              name="checkmark"
              size={16}
              tintColorClassName="accent-icon"
              type="monochrome"
              weight="semibold"
            />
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
