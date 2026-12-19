import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { NavigationState } from "@react-navigation/native";
import { useCallback, useEffect, useRef } from "react";
import { AppState } from "react-native";

import { appNavigationRef } from "../demo/DemoModeFrame";
import { isIPhone } from "../../lib/isIPhone";
import { useInitialLaunchIntent } from "../../lib/initialLaunchIntent";
import { useIncomingShare } from "../sharing/IncomingShareProvider";
import { useOpenAssistant } from "./useAssistantEntry";

/** Only the untouched initial Home may be replaced by an automatic selection.
 * A later foreground, back gesture or reconnection must preserve the user's route. */
export function DefaultAssistantLaunch({ state }: { readonly state: NavigationState }) {
  const intent = useInitialLaunchIntent();
  const { pendingShare, isLoading } = useIncomingShare();
  const initialHomeKey = useRef(
    state.routes.length === 1 && state.routes[0]?.name === "Home" ? state.routes[0].key : null,
  );
  const cancelled = useRef(false);
  const attempted = useRef(false);
  const openThread = useCallback((thread: { environmentId: EnvironmentId; id: ThreadId }) => {
    const current = appNavigationRef.getRootState();
    if (!cancelled.current && current?.routes[current.index]?.key === initialHomeKey.current) {
      appNavigationRef.navigate("Thread", {
        environmentId: thread.environmentId,
        threadId: thread.id,
        // On iPhone the Assistant is a tab: launch lands on it without a push slide.
        ...(isIPhone ? { tab: "assistant" as const } : {}),
      });
    }
  }, []);
  const assistant = useOpenAssistant({ onOpenThread: openThread, quiet: true });

  useEffect(() => {
    const sub = AppState.addEventListener("change", (status) => {
      if (status === "background") cancelled.current = true;
    });
    return () => sub.remove();
  }, []);
  useEffect(() => {
    if (
      intent === "target" ||
      pendingShare ||
      !initialHomeKey.current ||
      state.routes[state.index]?.key !== initialHomeKey.current
    ) {
      cancelled.current = true;
    }
    if (
      cancelled.current ||
      attempted.current ||
      intent !== "default" ||
      isLoading ||
      !assistant ||
      assistant.pending
    )
      return;
    attempted.current = true;
    assistant.open();
  }, [assistant, intent, isLoading, pendingShare, state]);
  return null;
}
