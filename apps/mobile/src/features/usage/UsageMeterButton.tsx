import { useState } from "react";
import { SegmentedControl } from "../../components/SegmentedControl";
import { MachinesTable } from "./MachinesTable";
import type { useMobileFleet } from "./useMobileFleet";
import { Pressable, ScrollView, View } from "react-native";
import { Circle, Svg } from "react-native-svg";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { MOBILE_CARD_SHADOW } from "../../lib/typography";
import { type MeterProvider, shortDuration } from "./usageMeter";
import { useMeterColors, useMinuteClock } from "./useUsageMeter";

const RING_RADIUS = 7.6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export interface UsageRingColors {
  readonly track: string;
  readonly fill: string;
  readonly out: string;
}

/**
 * One ring in a 20 unit box (boards Phone-Main-Tiles, Dark-Main-Tiles): the
 * provider's colour over a track, filled clockwise from the top by the share
 * left; a full red ring when it is out. No number.
 */
export function UsageRing(props: {
  readonly size: number;
  readonly remaining: number;
  readonly out: boolean;
  readonly colors: UsageRingColors;
}) {
  const filled = (RING_CIRCUMFERENCE * Math.max(0, Math.min(100, props.remaining))) / 100;
  return (
    <Svg width={props.size} height={props.size} viewBox="0 0 20 20" accessible={false}>
      <Circle
        cx={10}
        cy={10}
        r={RING_RADIUS}
        fill="none"
        stroke={props.out ? props.colors.out : props.colors.track}
        strokeWidth={2.2}
      />
      {!props.out && filled > 0 ? (
        <Circle
          cx={10}
          cy={10}
          r={RING_RADIUS}
          fill="none"
          stroke={props.colors.fill}
          strokeWidth={2.2}
          strokeLinecap="round"
          strokeDasharray={`${filled} ${RING_CIRCUMFERENCE}`}
          transform="rotate(-90 10 10)"
        />
      ) : null}
    </Svg>
  );
}

/**
 * The round usage button in the iPhone Main screen header. Presentational, so
 * it can render as a native header item: the screen reads the meter, passes
 * the colours in, and opens the Usage card.
 */
export function UsageRingButton(props: {
  readonly label: string;
  readonly remaining: number;
  readonly out: boolean;
  readonly colors: UsageRingColors;
  readonly dark: boolean;
  readonly expanded: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ expanded: props.expanded }}
      className="size-11 items-center justify-center rounded-full border border-hairline bg-card active:opacity-70"
      style={{
        shadowOffset: MOBILE_CARD_SHADOW.shadowOffset,
        shadowRadius: MOBILE_CARD_SHADOW.shadowRadius,
        ...MOBILE_CARD_SHADOW[props.dark ? "dark" : "light"],
      }}
      onPress={props.onPress}
    >
      <UsageRing size={24} remaining={props.remaining} out={props.out} colors={props.colors} />
    </Pressable>
  );
}

/** Usage left per provider and window, with when each comes back. */
export function UsageCard(props: {
  readonly fleet: ReturnType<typeof useMobileFleet>;
  readonly providers: readonly MeterProvider[];
  readonly onClose: () => void;
}) {
  const [tab, setTab] = useState<"usage" | "machines">("usage");
  const insets = useSafeAreaInsets();
  const colors = useMeterColors();
  const now = useMinuteClock();
  return (
    <View className="absolute inset-0">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Close usage and machines"
        className="absolute inset-0"
        onPress={props.onClose}
      />
      <View
        accessibilityViewIsModal
        accessibilityLabel="Usage and machines"
        className="gap-[18px] rounded-[28px] border border-hairline bg-card px-5 py-[18px]"
        style={{
          marginHorizontal: 16,
          marginTop: insets.top + 56,
          marginBottom: insets.bottom + 16,
          flexShrink: 1,
          shadowColor: "#000",
          shadowOpacity: 0.12,
          shadowRadius: 16,
          shadowOffset: { width: 0, height: 10 },
          elevation: 8,
        }}
      >
        <SegmentedControl<"usage" | "machines">
          inset
          selected={tab}
          onSelect={setTab}
          options={[
            { value: "usage", label: "Usage" },
            {
              value: "machines",
              label: "Machines",
              warning: props.fleet.attention,
              accessibilityLabel: props.fleet.attention ? "Machines, capacity warning" : "Machines",
            },
          ]}
        />
        <ScrollView key={tab} style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 18 }}>
          {tab === "machines" ? (
            <>
              {props.fleet.notice && (
                <View className="flex-row items-center gap-3">
                  <Text
                    accessibilityLiveRegion="polite"
                    className="flex-1 text-sm text-foreground-muted"
                  >
                    {props.fleet.notice}
                  </Text>
                  {props.fleet.retry && (
                    <Pressable
                      accessibilityRole="button"
                      className="min-h-11 justify-center px-2"
                      onPress={props.fleet.retry}
                    >
                      <Text className="text-sm font-t3-medium text-foreground">Retry</Text>
                    </Pressable>
                  )}
                </View>
              )}
              {props.fleet.rows.length > 0 && <MachinesTable rows={props.fleet.rows} />}
            </>
          ) : (
            <>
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
                                window.remaining === 0
                                  ? colors.out
                                  : colors.provider(provider.driver),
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
            </>
          )}
        </ScrollView>
      </View>
    </View>
  );
}
