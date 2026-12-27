import { NavigationContext, StackActions, useFocusEffect } from "@react-navigation/native";
import { use, useCallback, useLayoutEffect } from "react";
import { Platform, Pressable, View } from "react-native";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { cn } from "../../lib/cn";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import {
  nativeHeaderScrollEdgeEffects,
  PHONE_TOP_BAND_SCROLL_EDGE_EFFECTS,
} from "../../native/scrollEdgeEffects";
import { AssistantMark } from "../assistant/AssistantMark";
import { useOpenAssistant } from "../assistant/useAssistantEntry";
import { useAppNavigation } from "../threads/sidebar-navigation-shell";
import { phoneTopBandLayout } from "./phoneTopBand.logic";
import {
  PHONE_TAB_GAP,
  PHONE_TAB_PILL_SPRING,
  PHONE_TAB_WIDTH,
  lastShownPhoneTab,
  phoneTabPillStart,
  phoneTabPillX,
  rememberShownPhoneTab,
  type PhoneTab,
} from "./phoneTabPill.logic";

// Fork-owned. The iPhone's two destinations, Assistant and Main screen, as a
// tab bar at the bottom of both screens (boards Main and Phone-Main-Tiles).
// The Assistant is a thread pushed over Home without a transition, so the two
// read as tabs: Main screen pops back to Home and Assistant opens (or creates)
// the coordinator. Nothing shows behind the tabs (board Scroll-Spec): the page
// color runs from the middle of the composer or search pill to the bottom edge
// with a 40pt fade above it, and the top works the same way.

/** Tab bar height plus its gap to the bottom edge, for content that sits above it. */
export const PHONE_TAB_BAR_HEIGHT = 44;

/** How far the thread composer sits above its usual iPhone spot when the tab bar is under it (boards Main, Phone-Assistant-Chat: composer at 80pt, bar at 22pt). */
export const PHONE_TAB_BAR_COMPOSER_LIFT = 46;

/** Gap between the top of the tabs and the bottom of the composer or search pill above them. */
export const PHONE_TAB_BAR_PILL_GAP = 14;

/** Height of the fade above the solid page color behind the tabs and under the header. */
const BAND_FADE = 40;
const DEFAULT_HEADER_SCROLL_EDGE_EFFECTS = nativeHeaderScrollEdgeEffects(
  Platform.OS,
  Platform.Version,
);

/** Space the tab bar takes from the bottom of the screen, including the safe area. */
export function usePhoneTabBarInset(): number {
  return PHONE_TAB_BAR_HEIGHT + phoneTabBarBottom(useSafeAreaInsets().bottom);
}

function phoneTabBarBottom(safeAreaBottom: number): number {
  // The boards put the bar 22pt above an 874pt phone's edge, inside its 34pt home indicator inset.
  return Math.max(safeAreaBottom - 12, 12);
}

const DOT_COLORS = ["#3b82f6", "#f97316", "#22c55e", "#a855f7"] as const;

function MainScreenGlyph({ current }: { readonly current: boolean }) {
  return (
    <View className="size-6 flex-row flex-wrap justify-between content-between p-[1px]">
      {DOT_COLORS.map((color) => (
        <View
          key={color}
          className={cn("size-[8px] rounded-full", !current && "border-[1.6px] border-icon-subtle")}
          style={current ? { backgroundColor: color } : undefined}
        />
      ))}
    </View>
  );
}

function AssistantGlyph({ current }: { readonly current: boolean }) {
  if (current) return <AssistantMark size={27} />;
  return (
    <View className="h-[14px] w-[22px]">
      <View className="absolute left-0 top-0 size-[14px] rounded-full border-[1.3px] border-icon-subtle" />
      <View className="absolute right-0 top-0 size-[14px] rounded-full border-[1.3px] border-icon-subtle" />
    </View>
  );
}

function TabButton(props: {
  readonly label: string;
  readonly current: boolean;
  readonly busy?: boolean;
  /** Pressable even while current, e.g. Main screen from a page under it. */
  readonly pressable?: boolean;
  readonly onPress: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.current, busy: props.busy === true }}
      onPress={props.current && !props.pressable ? undefined : props.onPress}
      className="h-11 items-center justify-center rounded-full"
      style={({ pressed }) => ({
        width: PHONE_TAB_WIDTH,
        opacity: pressed && (!props.current || props.pressable) ? 0.6 : 1,
      })}
    >
      {props.children}
    </Pressable>
  );
}

export function PhoneTabBar({
  current,
  onMainRoot = true,
}: {
  readonly current: PhoneTab;
  /** False on pages under the Main screen (Tasks): Main stays highlighted and goes back to it. */
  readonly onMainRoot?: boolean;
}) {
  const insets = useSafeAreaInsets();
  const navigation = useAppNavigation();
  const openThread = useCallback(
    (thread: { environmentId: string; id: string }) =>
      navigation.dispatch(
        StackActions.push("Thread", {
          environmentId: String(thread.environmentId),
          threadId: String(thread.id),
          tab: "assistant",
        }),
      ),
    [navigation],
  );
  const assistant = useOpenAssistant({ onOpenThread: openThread });
  const openMain = useCallback(() => navigation.dispatch(StackActions.popToTop()), [navigation]);
  const bottom = phoneTabBarBottom(insets.bottom);
  const pill = useTabPill(current);
  return (
    <>
      {/* The tabs' own band: solid page color from the bottom edge up to the pill above them.
          The pill's half and the fade come from PhoneBottomBand or the composer's backdrop. */}
      <View
        pointerEvents="none"
        className="absolute inset-x-0 bottom-0 bg-screen"
        style={{ height: bottom + PHONE_TAB_BAR_HEIGHT + PHONE_TAB_BAR_PILL_GAP }}
      />
      <View
        accessibilityRole="tablist"
        pointerEvents="box-none"
        className="absolute inset-x-0 flex-row items-center justify-center"
        style={{ bottom }}
      >
        <View
          pointerEvents="box-none"
          className="flex-row items-center"
          style={{ gap: PHONE_TAB_GAP }}
        >
          {/* The highlight: one pill that springs to the current tab. The screens themselves snap. */}
          <Animated.View
            pointerEvents="none"
            className="absolute top-0 left-0 h-11 rounded-full bg-thread-selected"
            style={[{ width: PHONE_TAB_WIDTH }, pill]}
          />
          <TabButton
            label="Assistant"
            current={current === "assistant"}
            busy={assistant?.opening === true}
            onPress={() => assistant?.open()}
          >
            <AssistantGlyph current={current === "assistant"} />
          </TabButton>
          <TabButton
            label="Main screen"
            current={current === "main"}
            pressable={current === "main" && !onMainRoot}
            onPress={openMain}
          >
            <MainScreenGlyph current={current === "main"} />
          </TabButton>
        </View>
      </View>
    </>
  );
}

/**
 * The highlight pill's motion. Every tab screen draws its own bar and the old screen stays
 * mounted under the new one, so on focus the pill starts where the last shown bar had it and
 * springs to this bar's tab. Reduce Motion snaps it.
 */
function useTabPill(current: PhoneTab) {
  const reduceMotion = useReducedMotion();
  const x = useSharedValue(
    phoneTabPillX(phoneTabPillStart({ lastShown: lastShownPhoneTab(), current, reduceMotion })),
  );
  useFocusEffect(
    useCallback(() => {
      const start = phoneTabPillStart({ lastShown: lastShownPhoneTab(), current, reduceMotion });
      rememberShownPhoneTab(current);
      const target = phoneTabPillX(current);
      if (start === current) {
        x.set(target);
        return;
      }
      x.set(
        withSequence(
          withTiming(phoneTabPillX(start), { duration: 0 }),
          withSpring(target, PHONE_TAB_PILL_SPRING),
        ),
      );
    }, [current, reduceMotion, x]),
  );
  return useAnimatedStyle(() => ({ transform: [{ translateX: x.get() }] }));
}

/**
 * Page color behind a pill that sits above the tabs: solid from the pill's middle to the
 * bottom edge, with a 40pt fade above that starts 16pt above the pill. Render it under
 * the pill and over the scrolling content.
 */
export function PhoneBottomBand(props: {
  /** Distance from the bottom edge of the screen to the bottom of the pill. */
  readonly pillBottom: number;
  /** The pill's height. */
  readonly pillHeight: number;
}) {
  const solid = props.pillBottom + props.pillHeight / 2;
  return (
    <View
      pointerEvents="none"
      className="absolute inset-x-0 bottom-0"
      style={{ height: solid + BAND_FADE }}
    >
      <View className="bg-linear-to-b from-screen/0 to-screen" style={{ height: BAND_FADE }} />
      <View className="flex-1 bg-screen" />
    </View>
  );
}

/**
 * The one top band on every tab screen (Assistant, Main screen, Tasks, Settings): page color
 * opaque over the status bar and behind the header, easing out with no seam and gone 24pt below
 * the round buttons, no line. `headerHeight` includes the status bar, as the navigator reports
 * it; pages with their own header pass its bottom edge. While it is mounted it also turns off
 * the screen's native top scroll-edge effect, so content is never blurred twice under it.
 */
export function PhoneTopBand(props: {
  readonly headerHeight: number;
  /** The page color under it: `settings-page` for the Settings sheet's #f7f7f7. */
  readonly surface?: "screen" | "settings-page";
}) {
  const sheet = props.surface === "settings-page";
  const insets = useSafeAreaInsets();
  const themeVariables = useUniwindTheme();
  const navigation = use(NavigationContext);
  useLayoutEffect(() => {
    if (!NATIVE_LIQUID_GLASS_SUPPORTED || navigation === undefined) return;
    navigation.setOptions({ scrollEdgeEffects: PHONE_TOP_BAND_SCROLL_EDGE_EFFECTS });
    return () => navigation.setOptions({ scrollEdgeEffects: DEFAULT_HEADER_SCROLL_EDGE_EFFECTS });
  }, [navigation]);
  // Only a transparent glass header lets content run under it. An opaque native header already
  // covers the top, and the band would cover the first rows below it.
  if (!NATIVE_LIQUID_GLASS_SUPPORTED) return null;
  const band = phoneTopBandLayout({
    safeTop: insets.top,
    headerHeight: props.headerHeight,
    buttonHeight: PHONE_TAB_BAR_HEIGHT,
    color: themeVariables[sheet ? "--color-settings-page" : "--color-screen"],
  });
  return (
    <View
      pointerEvents="none"
      className="absolute inset-x-0 top-0"
      style={{ height: band.height, experimental_backgroundImage: band.backgroundImage }}
    />
  );
}
