import { EnvironmentId, ThreadId } from "@cp/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useCallback } from "react";
import { Platform, View } from "react-native";

import { AndroidScreenHeader } from "../../components/AndroidScreenHeader";
import { EmptyState } from "../../components/EmptyState";
import { LoadingScreen } from "../../components/LoadingScreen";
import { MaterialScreenContent } from "../../components/MaterialScreenContent";
import { environmentCatalog } from "../../connection/catalog";
import { NativeHeaderToolbar, NativeStackScreenOptions } from "../../native/StackHeader";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { EnvironmentConnectionNotice } from "../connection/EnvironmentConnectionNotice";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { AndroidWorkspaceSidebarButton } from "../layout/workspace-sidebar-toolbar";
import { browserSupport } from "./browserSupport";
import { LiveBrowserView } from "./LiveBrowserView";

type Props = StaticScreenProps<{ readonly environmentId: string; readonly threadId: string }>;

export function ThreadBrowserRouteScreen({ route }: Props) {
  const navigation = useNavigation();
  const { layout } = useAdaptiveWorkspaceLayout();
  const { params } = route;

  const close = useCallback(() => {
    if (navigation.canGoBack()) return navigation.goBack();
    navigation.dispatch(StackActions.replace("Thread", params));
  }, [navigation, params]);

  return (
    <>
      <NativeStackScreenOptions
        options={{ headerShown: Platform.OS !== "android", title: "Browser" }}
      />
      {Platform.OS === "android" ? (
        <AndroidScreenHeader
          title="Browser"
          leading={<AndroidWorkspaceSidebarButton />}
          onBack={close}
        />
      ) : null}
      {layout.usesSplitView ? (
        <NativeHeaderToolbar placement="left">
          <NativeHeaderToolbar.Button
            accessibilityLabel="Close browser"
            icon="xmark"
            onPress={close}
            separateBackground
          />
        </NativeHeaderToolbar>
      ) : null}
      <MaterialScreenContent>
        <View className="flex-1 bg-screen">
          <BrowserContent
            // Another thread is another page: never show one thread's picture in the other.
            key={`${params.environmentId}/${params.threadId}`}
            environmentId={EnvironmentId.make(params.environmentId)}
            threadId={ThreadId.make(params.threadId)}
          />
        </View>
      </MaterialScreenContent>
    </>
  );
}

function BrowserContent(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId } = props;
  const { isReady, presentation } = useEnvironmentPresentation(environmentId);
  const retry = useAtomCommand(environmentCatalog.retryNow, "environment retry");

  if (!isReady && presentation === null) return <LoadingScreen message="Opening browser..." />;
  const machine = presentation?.entry.target.label ?? "this machine";
  const support = browserSupport(presentation?.serverConfig);

  // The live page reconnects by itself, so a short break must not close it.
  if (support === "ready" && presentation?.connection.signInEnded !== true) {
    return <LiveBrowserView environmentId={environmentId} threadId={threadId} machine={machine} />;
  }
  if (presentation?.connection.phase !== "connected") {
    return (
      <EnvironmentConnectionNotice
        environmentLabel={machine}
        connection={presentation?.connection ?? { phase: "available", error: null, traceId: null }}
        resourceName="browser"
        onRetry={() => void retry(environmentId)}
      />
    );
  }
  if (presentation.serverConfig === null) return <LoadingScreen message="Opening browser..." />;
  return (
    <View className="flex-1 justify-center">
      {support === "update" ? (
        <EmptyState
          variant="plain"
          title={`Update Control Plane on ${machine}`}
          detail="Seeing this thread's browser here needs a newer version there."
        />
      ) : (
        <EmptyState
          variant="plain"
          title="No browser on this machine"
          detail={`${machine} has no Control Plane desktop app to show pages with.`}
        />
      )}
    </View>
  );
}
