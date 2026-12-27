import { useEffect, useState } from "react";
import { AppState } from "react-native";
import { startConnectionStatusGrace } from "./connection-status-grace";

/** Every foreground launch gets quiet time; explicit failures can bypass the delay. */
export function useConnectionStatusVisible(
  pending: boolean,
  immediate: boolean,
  scope: string | null = null,
): boolean {
  const [status, setStatus] = useState({ scope, immediate, visible: false });
  useEffect(() => {
    const grace = startConnectionStatusGrace({
      pending,
      immediate,
      show: (visible) => setStatus({ scope, immediate, visible }),
    });
    grace.setActive(AppState.currentState === "active");
    const subscription = AppState.addEventListener("change", (state) =>
      grace.setActive(state === "active"),
    );
    return () => {
      grace.dispose();
      subscription.remove();
    };
  }, [pending, immediate, scope]);
  return (
    pending &&
    (immediate || (status.scope === scope && status.immediate === immediate && status.visible))
  );
}
