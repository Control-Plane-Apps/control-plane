import { StackActions } from "@react-navigation/native";
import { useCallback } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { cn } from "../../lib/cn";
import { AssistantMark } from "../assistant/AssistantMark";
import { useOpenAssistant } from "../assistant/useAssistantEntry";
import { useAppNavigation } from "../threads/sidebar-navigation-shell";

// Fork-owned. The iPhone's two destinations, Assistant and Main screen, as a
// small centered pill row at the bottom of both screens (boards Main and
// Phone-Main-Tiles). The Assistant is a thread pushed over Home, so Main
// screen pops back to Home and Assistant opens (or creates) the coordinator.

/** Tab bar height plus its gap to the bottom edge, for content that sits above it. */
export const PHONE_TAB_BAR_HEIGHT = 44;

/** How far the thread composer sits above its usual iPhone spot when the tab bar is under it (boards Main, Phone-Assistant-Chat: composer at 80pt, bar at 22pt). */
export const PHONE_TAB_BAR_COMPOSER_LIFT = 46;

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
  readonly onPress: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.current, busy: props.busy === true }}
      onPress={props.current ? undefined : props.onPress}
      className={cn(
        "h-11 w-[72px] items-center justify-center rounded-full",
        props.current && "bg-thread-selected",
      )}
      style={({ pressed }) => ({ opacity: pressed && !props.current ? 0.6 : 1 })}
    >
      {props.children}
    </Pressable>
  );
}

export function PhoneTabBar({ current }: { readonly current: "assistant" | "main" }) {
  const insets = useSafeAreaInsets();
  const navigation = useAppNavigation();
  const openThread = useCallback(
    (thread: { environmentId: string; id: string }) =>
      navigation.dispatch(
        StackActions.push("Thread", {
          environmentId: String(thread.environmentId),
          threadId: String(thread.id),
        }),
      ),
    [navigation],
  );
  const assistant = useOpenAssistant({ onOpenThread: openThread });
  const openMain = useCallback(() => navigation.dispatch(StackActions.popToTop()), [navigation]);
  return (
    <View
      accessibilityRole="tablist"
      pointerEvents="box-none"
      className="absolute inset-x-0 flex-row items-center justify-center gap-5"
      style={{ bottom: phoneTabBarBottom(insets.bottom) }}
    >
      <TabButton
        label="Assistant"
        current={current === "assistant"}
        busy={assistant?.opening === true}
        onPress={() => assistant?.open()}
      >
        <AssistantGlyph current={current === "assistant"} />
      </TabButton>
      <TabButton label="Main screen" current={current === "main"} onPress={openMain}>
        <MainScreenGlyph current={current === "main"} />
      </TabButton>
    </View>
  );
}
