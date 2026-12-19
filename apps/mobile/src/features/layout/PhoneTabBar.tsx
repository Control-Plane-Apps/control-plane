import { StackActions } from "@react-navigation/native";
import { useCallback } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { cn } from "../../lib/cn";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { AssistantMark } from "../assistant/AssistantMark";
import { useOpenAssistant } from "../assistant/useAssistantEntry";
import { useAppNavigation } from "../threads/sidebar-navigation-shell";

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
      className={cn(
        "h-11 w-[72px] items-center justify-center rounded-full",
        props.current && "bg-thread-selected",
      )}
      style={({ pressed }) => ({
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
  readonly current: "assistant" | "main";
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
        className="absolute inset-x-0 flex-row items-center justify-center gap-5"
        style={{ bottom }}
      >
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
    </>
  );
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
 * Page color under the header's round buttons. `band` (Assistant, Main screen): solid to their
 * middle, gone 16pt below them. `fade` (board Parts-Spec, Tasks and Settings): no band, the
 * content fades out behind the buttons, clear 16pt below them. `headerHeight` includes the
 * status bar, as the navigator reports it; pages with their own header pass its bottom edge.
 */
export function PhoneTopBand(props: {
  readonly headerHeight: number;
  readonly variant?: "band" | "fade";
  /** The page color under it: `settings-page` for the Settings sheet's #f7f7f7. */
  readonly surface?: "screen" | "settings-page";
}) {
  const sheet = props.surface === "settings-page";
  const insets = useSafeAreaInsets();
  // Only a transparent glass header lets content run under it. An opaque native header already
  // covers the top, and the band would cover the first rows below it. `fade` is for pages
  // that draw their own buttons over the content, so it always shows.
  if (props.variant !== "fade" && !NATIVE_LIQUID_GLASS_SUPPORTED) return null;
  const bar = Math.max(props.headerHeight - insets.top, PHONE_TAB_BAR_HEIGHT);
  const buttonMiddle = insets.top + bar / 2;
  const fadeEnd = buttonMiddle + PHONE_TAB_BAR_HEIGHT / 2 + 16;
  return (
    <View pointerEvents="none" className="absolute inset-x-0 top-0" style={{ height: fadeEnd }}>
      {props.variant === "fade" ? null : (
        <View
          className={sheet ? "bg-settings-page" : "bg-screen"}
          style={{ height: buttonMiddle }}
        />
      )}
      <View
        className={
          sheet
            ? "flex-1 bg-linear-to-b from-settings-page to-settings-page/0"
            : "flex-1 bg-linear-to-b from-screen to-screen/0"
        }
      />
    </View>
  );
}
