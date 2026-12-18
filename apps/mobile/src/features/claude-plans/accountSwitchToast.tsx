import { useEffect, useRef, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { OverlayPortal } from "../../components/OverlayPortal";

/**
 * "Now using Claude Personal · Undo" after an account switch. The switch can
 * come from a sheet or card that unmounts as soon as it succeeds, so the toast
 * lives in a module store and any mounted host shows it (the first one wins).
 */
type Toast = { readonly id: number; readonly message: string; readonly undo: () => void };

const TOAST_MS = 5000;
let current: Toast | null = null;
let nextId = 1;
let timer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();
const hosts: number[] = [];
let nextHost = 1;

function emit() {
  listeners.forEach((listener) => listener());
}

function dismiss(id?: number) {
  if (id !== undefined && current?.id !== id) return;
  current = null;
  if (timer) clearTimeout(timer);
  timer = null;
  emit();
}

export function showAccountSwitchToast(toast: Omit<Toast, "id">) {
  if (timer) clearTimeout(timer);
  const id = nextId++;
  current = { ...toast, id };
  timer = setTimeout(() => dismiss(id), TOAST_MS);
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Mount next to any control that can switch accounts. */
export function AccountSwitchToastHost(props: { readonly bottomOffset?: number }) {
  const hostRef = useRef<number | null>(null);
  hostRef.current ??= nextHost++;
  useEffect(() => {
    const host = hostRef.current!;
    hosts.push(host);
    emit();
    return () => {
      hosts.splice(hosts.indexOf(host), 1);
      emit();
    };
  }, []);
  const toast = useSyncExternalStore(subscribe, () => current);
  const isHost = useSyncExternalStore(subscribe, () => hosts[0] === hostRef.current);
  const insets = useSafeAreaInsets();
  if (!toast || !isHost) return null;
  return (
    <OverlayPortal>
      <View
        accessibilityRole="alert"
        accessibilityLiveRegion="polite"
        className="absolute h-[52px] flex-row items-center rounded-full bg-foreground pl-5 pr-2"
        style={{ left: 20, right: 20, bottom: insets.bottom + (props.bottomOffset ?? 104) }}
      >
        <Text className="flex-1 text-base text-screen" numberOfLines={1}>
          {toast.message}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Undo. ${toast.message}`}
          className="h-11 justify-center px-3.5 active:opacity-60"
          onPress={() => {
            dismiss(toast.id);
            toast.undo();
          }}
        >
          <Text className="text-base font-t3-medium text-screen">Undo</Text>
        </Pressable>
      </View>
    </OverlayPortal>
  );
}
