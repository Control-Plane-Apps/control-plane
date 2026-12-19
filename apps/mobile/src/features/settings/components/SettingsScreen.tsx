import { useNavigation } from "@react-navigation/native";
import { HeaderHeightContext } from "@react-navigation/elements";
import { useContext, useMemo, type ComponentProps, type ReactNode } from "react";
import { Platform, View } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";

import { AndroidScreenHeader } from "../../../components/AndroidScreenHeader";
import { MaterialScreenContent as SettingsScreenContent } from "../../../components/MaterialScreenContent";
import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { PhoneTopBand } from "../../layout/PhoneTabBar";
import { AndroidWorkspaceSidebarButton } from "../../layout/workspace-sidebar-toolbar";

export { SettingsScreenContent };

export function SettingsScreen(
  props: Pick<ComponentProps<typeof AndroidScreenHeader>, "title" | "actions" | "trailing"> & {
    readonly children: ReactNode;
    /** A native form sheet already owns its rounded outer frame. */
    readonly formSheet?: boolean;
  },
) {
  const navigation = useNavigation();

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      {Platform.OS === "android" ? (
        <>
          <NativeStackScreenOptions options={{ headerShown: false }} />
          <AndroidScreenHeader
            title={props.title}
            leading={props.formSheet ? undefined : <AndroidWorkspaceSidebarButton />}
            actions={props.actions}
            trailing={props.trailing}
            onBack={() => navigation.goBack()}
            hideBottomBorder={!props.formSheet}
          />
        </>
      ) : null}
      {props.formSheet ? (
        props.children
      ) : (
        <SettingsScreenContent>{props.children}</SettingsScreenContent>
      )}
    </View>
  );
}

/**
 * The shared PhoneTopBand for a Settings sheet page: the page color stays solid to the middle of
 * the header buttons and fades out 16pt below them, so rows scroll away behind the buttons with no
 * divider. The sheet starts below the status bar, so its top inset is zeroed here. Place it after
 * the page's scroll view.
 */
export function SettingsTopBand() {
  const headerHeight = useContext(HeaderHeightContext) ?? 0;
  const insets = useSafeAreaInsets();
  const sheetInsets = useMemo(() => ({ ...insets, top: 0 }), [insets]);
  if (Platform.OS !== "ios" || headerHeight === 0) return null;
  return (
    <SafeAreaInsetsContext.Provider value={sheetInsets}>
      <PhoneTopBand headerHeight={headerHeight} surface="settings-page" />
    </SafeAreaInsetsContext.Provider>
  );
}
