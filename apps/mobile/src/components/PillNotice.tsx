import { useEffect, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";
import Animated, { FadeInDown, FadeOutDown } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "./AppText";

/**
 * The phone's one toast: a centered white pill (Phone-Accounts-Switched board) with a short
 * line and an optional Undo. Hosts position it; this only draws it.
 */
export function PillNotice(props: {
  readonly text: string;
  readonly onUndo?: (() => void) | undefined;
  readonly onDismiss: () => void;
}) {
  return (
    <View
      accessibilityLiveRegion="polite"
      accessibilityRole="alert"
      className="h-11 flex-row items-center self-center rounded-full border-[0.5px] border-composer-border bg-card"
      style={{
        maxWidth: "100%",
        gap: 8,
        paddingLeft: 18,
        paddingRight: props.onUndo ? 6 : 18,
        shadowColor: "#000000",
        shadowOpacity: 0.1,
        shadowRadius: 8,
        shadowOffset: { width: 0, height: 4 },
        elevation: 4,
      }}
    >
      <Text className="shrink text-[16px] font-t3-medium text-foreground" numberOfLines={1}>
        {props.text}
      </Text>
      {props.onUndo ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Undo"
          hitSlop={4}
          onPress={() => {
            props.onUndo?.();
            props.onDismiss();
          }}
          className="h-9 justify-center px-2.5"
        >
          <Text className="text-[16px] font-t3-medium text-foreground">Undo</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

interface GlobalPill {
  readonly id: number;
  readonly text: string;
  readonly onUndo?: (() => void) | undefined;
}

const PILL_VISIBLE_MS = 6000;
let current: GlobalPill | null = null;
let counter = 0;
const listeners = new Set<() => void>();
function emit(next: GlobalPill | null) {
  current = next;
  for (const listener of listeners) listener();
}

/** Shows a pill above the tab bar from anywhere, replacing any pill already showing. */
export function showPillNotice(text: string, onUndo?: () => void) {
  counter += 1;
  emit({ id: counter, text, onUndo });
}

function dismissPillNotice() {
  emit(null);
}

/**
 * Mount once at the app root, next to the other hosts. A native sheet covers
 * the root host, so a sheet that can raise a pill mounts its own with a
 * smaller `bottomOffset` (no tab bar to clear).
 */
export function PillNoticeHost(props: { readonly bottomOffset?: number }) {
  const pill = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
  );
  const insets = useSafeAreaInsets();
  useEffect(() => {
    if (pill === null) return;
    const timeout = setTimeout(() => {
      if (current?.id === pill.id) dismissPillNotice();
    }, PILL_VISIBLE_MS);
    return () => clearTimeout(timeout);
  }, [pill]);
  if (pill === null) return null;
  return (
    <Animated.View
      key={pill.id}
      entering={FadeInDown.duration(180)}
      exiting={FadeOutDown.duration(140)}
      pointerEvents="box-none"
      style={{
        position: "absolute",
        left: 20,
        right: 20,
        // Clears the floating tab bar (Phone-Accounts-Switched sits the pill 140pt up).
        bottom: Math.max(insets.bottom, 12) + (props.bottomOffset ?? 106),
        alignItems: "center",
      }}
    >
      <PillNotice text={pill.text} onUndo={pill.onUndo} onDismiss={dismissPillNotice} />
    </Animated.View>
  );
}
