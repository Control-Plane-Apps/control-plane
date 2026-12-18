import { useState } from "react";
import { Pressable, View, type StyleProp, type ViewStyle } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { MOBILE_CARD_SHADOW } from "../../lib/typography";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { OverlayPortal } from "../../components/OverlayPortal";
import { type MeterProvider, meterSummary, shortDuration } from "./usageMeter";
import { UsageRings } from "./UsageRings";
import { useMeterColors, useMinuteClock, useUsageMeter } from "./useUsageMeter";

const MAX_RINGS = 4;

/**
 * The round usage meter in the main screen header: one ring per provider.
 * Tapping it opens the Usage card over the screen; tapping anywhere closes it.
 * Renders nothing when no provider reports limits.
 */
export function UsageMeterButton(props: { readonly style?: StyleProp<ViewStyle> }) {
  const { providers } = useUsageMeter();
  const [open, setOpen] = useState(false);
  const { themeAppearance } = useAppearancePreferences();
  const cardShadow = {
    shadowOffset: MOBILE_CARD_SHADOW.shadowOffset,
    shadowRadius: MOBILE_CARD_SHADOW.shadowRadius,
    ...MOBILE_CARD_SHADOW[themeAppearance === "dark" ? "dark" : "light"],
  };
  if (providers.length === 0) return null;
  const rings = providers.slice(0, MAX_RINGS);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Usage. ${meterSummary(rings)}`}
        accessibilityState={{ expanded: open }}
        className="size-11 items-center justify-center rounded-full border border-hairline bg-card active:opacity-70"
        style={[cardShadow, props.style]}
        onPress={() => setOpen(true)}
      >
        <UsageRings size={24} rings={rings} />
      </Pressable>
      {open ? (
        <OverlayPortal>
          <UsageCard providers={providers} onClose={() => setOpen(false)} />
        </OverlayPortal>
      ) : null}
    </>
  );
}

/** Usage left per provider and window, with when each comes back. */
export function UsageCard(props: {
  readonly providers: readonly MeterProvider[];
  readonly onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const colors = useMeterColors();
  const now = useMinuteClock();
  return (
    <Pressable
      accessibilityLabel="Close usage"
      className="absolute inset-0"
      onPress={props.onClose}
    >
      <View
        accessibilityViewIsModal
        accessibilityLabel="Usage"
        className="absolute gap-[18px] rounded-[28px] border border-hairline bg-card px-5 py-[18px]"
        style={{
          left: 16,
          right: 16,
          top: insets.top + 56,
          shadowColor: "#000",
          shadowOpacity: 0.12,
          shadowRadius: 16,
          shadowOffset: { width: 0, height: 10 },
          elevation: 8,
        }}
        onStartShouldSetResponder={() => true}
      >
        <View className="flex-row items-center justify-between">
          <Text className="text-[15px] text-foreground-muted">Usage left</Text>
          <Text className="text-[15px] text-foreground-muted">Resets in</Text>
        </View>
        {props.providers.map((provider) => (
          <View key={provider.driver}>
            <Text className="text-base leading-[30px] font-t3-medium text-foreground">
              {provider.label}
              {provider.switchable ? ` ${provider.primary.label}` : ""}
            </Text>
            {provider.primary.windows.length === 0 ? (
              <Text className="h-[30px] text-[15px] leading-[30px] text-foreground-muted">
                No limits reported
              </Text>
            ) : (
              provider.primary.windows.map((window) => (
                <View
                  key={window.key}
                  accessible
                  accessibilityLabel={`${window.label}, ${window.remaining}% left${
                    window.resetsAt === null
                      ? ""
                      : `, resets in ${shortDuration(window.resetsAt - now)}`
                  }`}
                  className="h-[30px] flex-row items-center gap-2"
                >
                  <Text
                    className="w-[74px] text-[15px] text-foreground-secondary"
                    numberOfLines={1}
                  >
                    {window.label}
                  </Text>
                  <View
                    className="h-[5px] flex-1 overflow-hidden rounded-full"
                    style={{ backgroundColor: colors.track }}
                  >
                    <View
                      className="h-full rounded-full"
                      style={{
                        width: `${window.remaining}%`,
                        backgroundColor:
                          window.remaining === 0 ? colors.out : colors.provider(provider.driver),
                      }}
                    />
                  </View>
                  <Text
                    className="w-[46px] text-right text-[15px] tabular-nums"
                    style={window.remaining === 0 ? { color: colors.out } : undefined}
                  >
                    {window.remaining}%
                  </Text>
                  <Text
                    className="w-[62px] text-right text-[15px] tabular-nums text-foreground-muted"
                    numberOfLines={1}
                  >
                    {window.resetsAt === null ? "" : shortDuration(window.resetsAt - now)}
                  </Text>
                </View>
              ))
            )}
          </View>
        ))}
      </View>
    </Pressable>
  );
}
