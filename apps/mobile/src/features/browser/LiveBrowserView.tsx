import type { EnvironmentId, ThreadId } from "@cp/contracts";
import { useIsFocused } from "@react-navigation/native";
import Constants from "expo-constants";
import * as Network from "expo-network";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, AppState, Platform, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { LoadingScreen } from "../../components/LoadingScreen";
import { environmentCatalog } from "../../connection/catalog";
import { isIPhone } from "../../lib/isIPhone";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { browserAddressAnswer, browserAddressCommand } from "./browserAddress";
import { BrowserDownloads } from "./browserDownloads";
import livePage from "./livePage.generated.json";
import { parsePageMessage, type AppToPage } from "./page/hostMessages";

/** A made-up origin, so the page may use the clipboard. Nothing is ever loaded from it. */
const PAGE_ORIGIN = "http://localhost/";
const PAGE_SOURCE = { html: livePage.html, baseUrl: PAGE_ORIGIN };

const device = isIPhone ? "iPhone" : Platform.OS === "ios" ? "iPad" : "device";

type Presence = Extract<AppToPage, { type: "presence" }>["presence"];

/**
 * "inactive" is a password sheet, a call or the app switcher: hide the picture and
 * stay connected. The background ends the connection.
 */
function usePresence(): Presence {
  const focused = useIsFocused();
  const [state, setState] = useState(AppState.currentState);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", setState);
    return () => subscription.remove();
  }, []);
  if (!focused || state === "background") return "stopped";
  return state === "active" ? "active" : "covered";
}

function useCellular(): boolean {
  const [cellular, setCellular] = useState(false);
  useEffect(() => {
    let current = true;
    const apply = ({ type }: Network.NetworkState) => {
      if (current) setCellular(type === Network.NetworkStateType.CELLULAR);
    };
    void Network.getNetworkStateAsync().then(apply, () => undefined);
    const subscription = Network.addNetworkStateListener(apply);
    return () => {
      current = false;
      subscription.remove();
    };
  }, []);
  return cellular;
}

/**
 * The live page and everything it needs from the app. The page has its own
 * connection: pictures and typing never pass through here.
 */
export function LiveBrowserView(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly machine: string;
}) {
  const { environmentId, threadId, machine } = props;
  const webView = useRef<WebView>(null);
  // Raised when iOS ends the page's process to free memory.
  const [round, setRound] = useState(0);
  const [readyRound, setReadyRound] = useState(-1);
  const isReady = readyRound === round;
  const presence = usePresence();
  const cellular = useCellular();
  const { themeAppearance } = useAppearancePreferences();
  const colors = useUniwindTheme();
  // Keeps the connection's address known while this screen is open.
  usePreparedConnection(environmentId);
  const getAddress = useAtomCommand(browserAddressCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const renewConnection = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });

  const post = useCallback((message: AppToPage) => {
    webView.current?.postMessage(JSON.stringify(message));
  }, []);

  const downloads = useRef<BrowserDownloads | null>(null);
  useEffect(() => {
    const current = new BrowserDownloads(
      (transferId, ok) => post({ type: "file-written", transferId, ok }),
      () => Alert.alert("Could not save the file", "The share sheet did not open. Try again."),
    );
    downloads.current = current;
    return () => current.dispose();
  }, [post]);

  const theme = useMemo(
    (): AppToPage => ({
      type: "theme",
      dark: themeAppearance === "dark",
      colors: {
        screen: colors["--color-screen"],
        card: colors["--color-card"],
        subtle: colors["--color-subtle-strong"],
        foreground: colors["--color-foreground"],
        muted: colors["--color-foreground-muted"],
        border: colors["--color-border-subtle"],
        primary: colors["--color-primary"],
        "primary-foreground": colors["--color-primary-foreground"],
        backdrop: colors["--color-backdrop"],
        agent: colors["--color-info-accent"],
      },
    }),
    [colors, themeAppearance],
  );

  // The page starts connecting at "setup", so it must know the rest first.
  useEffect(() => {
    if (isReady) post(theme);
  }, [isReady, post, theme]);
  useEffect(() => {
    if (isReady) post({ type: "network", cellular });
  }, [cellular, isReady, post]);
  useEffect(() => {
    if (isReady) post({ type: "presence", presence });
  }, [isReady, post, presence]);
  useEffect(() => {
    if (!isReady) return;
    post({
      type: "setup",
      threadId,
      label: device === "device" ? "Phone" : device,
      device,
      machine,
      appVersion: Constants.expoConfig?.version ?? "0.0.0",
      platform: Platform.OS === "android" ? "android" : "ios",
    });
  }, [isReady, machine, post, threadId]);

  const sendAddress = useCallback(
    async (request: number, renew: boolean) => {
      if (renew) await renewConnection(environmentId);
      const answer = browserAddressAnswer(await getAddress(environmentId));
      post(
        "address" in answer
          ? { type: "address", request, address: answer.address }
          : { type: "address-failed", request, reason: answer.reason },
      );
    },
    [environmentId, getAddress, post, renewConnection],
  );

  const onMessage = (event: WebViewMessageEvent) => {
    const message = parsePageMessage(event.nativeEvent.data);
    if (message === null) return;
    switch (message.type) {
      case "ready":
        return setReadyRound(round);
      case "need-address":
        return void sendAddress(message.request, message.renew);
      default:
        return downloads.current?.receive(message);
    }
  };

  return (
    <View className="flex-1 bg-screen">
      <WebView
        key={round}
        ref={webView}
        source={PAGE_SOURCE}
        style={{ flex: 1, backgroundColor: colors["--color-screen"] }}
        // Every address is asked about below. One missing here would open outside the app.
        originWhitelist={["*"]}
        onShouldStartLoadWithRequest={({ url }) => url === PAGE_ORIGIN || url === "about:blank"}
        onMessage={onMessage}
        onContentProcessDidTerminate={() => setRound(round + 1)}
        onRenderProcessGone={() => setRound(round + 1)}
        incognito
        cacheEnabled={false}
        domStorageEnabled={false}
        setSupportMultipleWindows={false}
        webviewDebuggingEnabled={false}
        keyboardDisplayRequiresUserAction={false}
        hideKeyboardAccessoryView
        allowsLinkPreview={false}
        dataDetectorTypes="none"
        scrollEnabled={false}
        bounces={false}
        overScrollMode="never"
        automaticallyAdjustContentInsets={false}
        contentInsetAdjustmentBehavior="never"
      />
      {isReady && presence === "active" ? null : (
        // Drawn by the app, so the picture is gone before iOS takes its app switcher image.
        <View className="absolute inset-0 bg-screen">
          {isReady ? null : <LoadingScreen message="Opening browser..." />}
        </View>
      )}
    </View>
  );
}
