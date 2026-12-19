import { isIPhone } from "./lib/isIPhone";
import { useFonts } from "expo-font";
import * as Linking from "expo-linking";
import * as Notifications from "expo-notifications";
import * as SplashScreen from "expo-splash-screen";
import { useCallback, useEffect, useMemo, useState } from "react";
import { StatusBar, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { createStaticNavigation } from "@react-navigation/native";

import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useAtomValue, RegistryContext } from "@effect/atom-react";
import { ThreadArrangementHost } from "./features/threads/ThreadArrangementSheet";
import { ConfirmDialogHost } from "./components/ConfirmDialogHost";
import { PillNoticeHost } from "./components/PillNotice";
import { CloudAuthProvider } from "./features/cloud/CloudAuthProvider";
import { appNavigationRef, DemoModeFrame } from "./features/demo/DemoModeFrame";
import { restoreDemoMode } from "./features/demo/demoMode";
import { prepareNativeShowcaseCapture } from "./features/showcase/nativeShowcaseScene";
import { IncomingShareProvider } from "./features/sharing/IncomingShareProvider";
import {
  AppearancePreferencesProvider,
  useAppearancePreferences,
} from "./features/settings/appearance/AppearancePreferencesProvider";
import { RootStack } from "./Stack";
import { appAtomRegistry } from "./state/atom-registry";
import { OverlayPortalHost } from "./components/OverlayPortal";
import { useAssistantDestination } from "./features/assistant/useAssistantEntry";
import { AssistantMessageSync } from "./features/assistant/AssistantMessageSync";
import { environmentCatalog } from "./connection/catalog";
import { useEnvironmentThread } from "./state/threads";
import { useWorkspaceState } from "./state/workspace";
import {
  decideInitialLaunch,
  launchThread,
  launchCachePending,
  LAUNCH_CACHE_BUDGET_MS,
  LaunchFeedReady,
  InitialLaunchIntent,
  LAUNCH_SPLASH_CAP_MS,
  type InitialLaunch,
} from "./lib/initialLaunchIntent";
import { shouldHandleAppLink } from "./lib/appLinking";
import { useMobileNavigationTheme } from "./lib/useMobileNavigationTheme";
import { SubscriptionUsageCoordinator } from "./widgets/SubscriptionUsageCoordinator";

import { INTER_FAMILIES, MONO_FONT_FAMILY } from "./lib/uiFont";

import "../global.css";

const fonts = {
  [INTER_FAMILIES.regular]: require("../assets/fonts/Inter_400Regular.ttf"),
  [INTER_FAMILIES.medium]: require("../assets/fonts/Inter_500Medium.ttf"),
  [INTER_FAMILIES.bold]: require("../assets/fonts/Inter_700Bold.ttf"),
  [MONO_FONT_FAMILY]: require("../assets/fonts/GeistMono_400Regular.ttf"),
};

if (process.env.EXPO_PUBLIC_SHOWCASE === "1") {
  prepareNativeShowcaseCapture();
}

void SplashScreen.preventAutoHideAsync().catch(() => {
  // The native module can be unavailable in non-native test environments.
});

// Before the first render, so a relaunch in demo mode never flashes the real app.
restoreDemoMode();

const appLinking = {
  prefixes: [Linking.createURL("/"), "t3code://", "t3code-dev://", "t3code-preview://"],
  // Keep the compact thread list available beneath a directly opened thread.
  config: { initialRouteName: "Home" },
  filter: shouldHandleAppLink,
};

function ResolveIPhoneLaunch({
  onReady,
  resolved,
}: {
  readonly resolved: InitialLaunch | null;
  readonly onReady: (launch: InitialLaunch, waitForFeed: boolean) => void;
}) {
  const url = Linking.useLinkingURL();
  const response = Notifications.useLastNotificationResponse();
  const { state } = useWorkspaceState();
  const { picked, pending } = useAssistantDestination();
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setTimedOut(true), LAUNCH_SPLASH_CAP_MS);
    return () => clearTimeout(timer);
  }, []);
  const threadId = picked?.project?.assistant?.coordinatorThreadId;
  const launch =
    resolved ??
    decideInitialLaunch({
      url: Linking.getLinkingURL() ?? url,
      response,
      assistant: picked && threadId ? { environmentId: picked.environmentId, threadId } : null,
      localStateLoading: state.isLoadingConnections || state.hasPendingCachedShell,
      assistantMayArrive:
        state.networkStatus !== "offline" &&
        (pending || state.hasConnectingEnvironment || state.hasPendingShellSnapshot),
      timedOut,
    });
  const target = launchThread(launch?.url ?? null);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const environmentId = target ? EnvironmentId.make(target.environmentId) : null;
  const enabled = environmentId !== null && catalog.entries.get(environmentId)?.enabled === true;
  // Share the route's actual atom through navigation handoff. Its first
  // emission includes a cache miss, so offline opens never wait for live data.
  const detail = useEnvironmentThread(
    enabled ? environmentId : null,
    target && enabled ? ThreadId.make(target.threadId) : null,
  );
  const [expired, setExpired] = useState(false);
  const warming = launch !== null && (target !== null || launch.url === null);
  useEffect(() => {
    if (!warming) return;
    const timer = setTimeout(() => setExpired(true), LAUNCH_CACHE_BUDGET_MS);
    return () => clearTimeout(timer);
  }, [warming]);
  const waiting =
    warming &&
    launchCachePending({
      catalogPending: !catalog.isReady,
      shellPending: state.hasPendingCachedShell,
      hasShell: state.hasLoadedShellSnapshot,
      threadPending: enabled && detail === EMPTY_ENVIRONMENT_THREAD_STATE,
      expired: expired || timedOut,
    });
  const intent = launch?.intent;
  const destination = launch?.url;
  const waitForFeed = detail.data._tag === "Some" && !expired && !timedOut;
  useEffect(() => {
    if (!waiting && intent && destination !== undefined) {
      onReady({ intent, url: destination }, waitForFeed);
    }
  }, [waiting, intent, destination, onReady, waitForFeed]);
  return null;
}

const Navigation = createStaticNavigation(RootStack);

function SplashScreenCoordinator() {
  const { isReady } = useAppearancePreferences();

  useEffect(() => {
    if (isReady) void SplashScreen.hide();
  }, [isReady]);

  return null;
}

export default function App() {
  const [fontsLoaded, fontError] = useFonts(fonts);
  const fontsReady = fontsLoaded || Boolean(fontError);

  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <CloudAuthProvider>
        {fontsReady ? (
          <AppearancePreferencesProvider>
            {isIPhone ? <AssistantMessageSync /> : null}
            <AppContent />
          </AppearancePreferencesProvider>
        ) : null}
      </CloudAuthProvider>
    </RegistryContext.Provider>
  );
}

function AppNavigation({
  launch,
  onReady,
}: {
  readonly launch: InitialLaunch | null;
  readonly onReady: () => void;
}) {
  // DemoModeFrame remounts navigation when switching data sets. A launch link
  // (including a cached real Assistant) belongs only to the first navigator.
  const [firstLaunch] = useState(launch);
  const [ready, setReady] = useState(false);
  const navigationTheme = useMobileNavigationTheme();
  const linking = useMemo(
    () =>
      isIPhone
        ? {
            ...appLinking,
            getInitialURL: () => firstLaunch?.url ?? null,
          }
        : appLinking,
    [firstLaunch],
  );
  return (
    <InitialLaunchIntent.Provider value={ready ? (firstLaunch?.intent ?? "none") : "pending"}>
      <Navigation
        ref={appNavigationRef}
        linking={linking}
        theme={navigationTheme}
        onReady={() => {
          setReady(true);
          onReady();
        }}
      />
    </InitialLaunchIntent.Provider>
  );
}

function AppContent() {
  const { themeAppearance } = useAppearancePreferences();
  const [didStart, setDidStart] = useState(false);
  const [launch, setLaunch] = useState<InitialLaunch | null>(null);
  const [reveal, setReveal] = useState(!isIPhone);
  const resolve = useCallback((next: InitialLaunch, waitForFeed: boolean) => {
    setLaunch((current) => current ?? next);
    if (!waitForFeed) setReveal(true);
  }, []);
  const feedReady = useCallback(
    (environmentId: string, threadId: string) => {
      const target = launchThread(launch?.url ?? null);
      if (target?.environmentId === environmentId && target.threadId === threadId) setReveal(true);
    },
    [launch],
  );
  const resolver =
    isIPhone && (!didStart || !reveal) ? (
      <ResolveIPhoneLaunch resolved={launch} onReady={resolve} />
    ) : null;
  if (isIPhone && !launch) return <>{resolver}</>;

  return (
    <>
      {resolver}
      {reveal ? <SplashScreenCoordinator /> : null}
      <SubscriptionUsageCoordinator />
      <GestureHandlerRootView className="flex-1">
        <KeyboardProvider statusBarTranslucent>
          <SafeAreaProvider>
            <StatusBar
              barStyle={themeAppearance === "dark" ? "light-content" : "dark-content"}
              translucent
            />
            {/* The navigation theme drives the NATIVE header appearance: native-stack
                forwards `dark` as the nav bar's overrideUserInterfaceStyle. Without
                this, React Navigation defaults to its light theme and every native
                header (glass buttons, title, materials) is forced light even when
                the system is in dark mode. */}
            <View style={{ flex: 1 }}>
              <DemoModeFrame>
                <IncomingShareProvider>
                  <LaunchFeedReady.Provider value={reveal ? null : feedReady}>
                    <AppNavigation
                      launch={didStart ? null : launch}
                      onReady={() => setDidStart(true)}
                    />
                  </LaunchFeedReady.Provider>
                </IncomingShareProvider>
              </DemoModeFrame>
              <ConfirmDialogHost />
              <PillNoticeHost />
              <ThreadArrangementHost />
            </View>
            {/* Anchored-menu overlays render here — in-window, so the
                keyboard stays up while a dropdown is open. */}
            <OverlayPortalHost />
          </SafeAreaProvider>
        </KeyboardProvider>
      </GestureHandlerRootView>
    </>
  );
}
