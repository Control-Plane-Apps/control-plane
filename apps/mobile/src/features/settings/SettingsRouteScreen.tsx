import { useClaudeProjectsPlanLabel } from "../claude-plans/ClaudePlansSection";
import { isIPhone } from "../../lib/isIPhone";
import { ScreenScrollView as ScrollView } from "../../components/ScreenScrollView";
import { useAuth, useUser } from "@clerk/expo";
import { useNavigation } from "@react-navigation/native";
import { Platform, View } from "react-native";
import { deriveProjectGroupLabel } from "@t3tools/client-runtime/state/project-grouping";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { WorkspaceSidebarToolbar } from "../layout/workspace-sidebar-toolbar";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { SettingsRow } from "./components/SettingsRow";
import { TaskSyncSettingsRow } from "../tasks/TaskSyncSettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsScreen, SettingsTopBand } from "./components/SettingsScreen";
import {
  AndroidSettingsEnvironmentFilter,
  ServerSettingsScopeMenu,
  SettingsEnvironmentFilterHeader,
} from "./components/SettingsEnvironmentFilterHeader";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

// Phone-Settings: a #f7f7f7 page, 16pt side inset, 22pt between sections.
const SETTINGS_PAGE_CLASS = Platform.OS === "ios" ? "flex-1 bg-settings-page" : "flex-1 bg-sheet";
const SETTINGS_CONTENT_CLASS = Platform.OS === "ios" ? "gap-[22px] px-4 pt-4" : "gap-4 px-5 pt-4";

export function SettingsRouteScreen() {
  const content = hasCloudPublicConfig() ? (
    <ConfiguredSettingsRouteScreen />
  ) : (
    <LocalSettingsRouteScreen />
  );

  return (
    <>
      <WorkspaceSidebarToolbar />
      <SettingsEnvironmentFilterHeader closeSettings />
      {Platform.OS === "android" ? (
        <SettingsScreen title="Settings" trailing={<AndroidSettingsEnvironmentFilter />}>
          {content}
        </SettingsScreen>
      ) : (
        content
      )}
    </>
  );
}

function ConfiguredSettingsRouteScreen() {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const { user } = useUser();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const accountLabel = !isLoaded
    ? "Checking"
    : !isSignedIn
      ? "Sign in"
      : (user?.primaryEmailAddress?.emailAddress ?? "Signed in");

  return (
    <View collapsable={false} className={SETTINGS_PAGE_CLASS}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName={SETTINGS_CONTENT_CLASS}
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection title="Connections">
          {/* Phone-Settings: Accounts leads Connections and opens the Accounts list (N7 default). */}
          {isIPhone ? <AccountsSettingsRow /> : null}
          <SettingsRow
            glyph="account"
            icon="person.crop.circle"
            label="T3 Account"
            value={accountLabel}
            disabled={!isLoaded}
            onPress={() => navigation.navigate("SettingsSheet", { screen: "SettingsAuth" })}
          />
          <SettingsRow
            glyph="environments"
            icon="desktopcomputer"
            label="Environments"
            value={`${Object.keys(savedConnectionsById).length}`}
            valuePosition="trailing"
            target="SettingsEnvironments"
          />
          <SettingsRow
            glyph="notifications"
            icon="bell.badge"
            label="Notifications"
            target="SettingsNotifications"
          />
          <TaskSyncSettingsRow />
          <SettingsRow glyph="schedule" icon="clock" label="Schedules" target="SettingsSchedules" />
        </SettingsSection>

        <SettingsIndexSections />
      </ScrollView>
      <SettingsTopBand />
    </View>
  );
}

function LocalSettingsRouteScreen() {
  const insets = useSafeAreaInsets();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const environmentCount = Object.keys(savedConnectionsById).length;

  return (
    <View collapsable={false} className={SETTINGS_PAGE_CLASS}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName={SETTINGS_CONTENT_CLASS}
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        <SettingsSection title="Connections">
          {/* Phone-Settings: Accounts leads Connections and opens the Accounts list (N7 default). */}
          {isIPhone ? <AccountsSettingsRow /> : null}
          <SettingsRow
            glyph="environments"
            icon="desktopcomputer"
            label="Environments"
            value={`${environmentCount}`}
            valuePosition="trailing"
            target="SettingsEnvironments"
          />
          {Platform.OS === "ios" ? (
            <SettingsRow
              glyph="notifications"
              icon="bell.badge"
              label="Notifications"
              target="SettingsNotifications"
            />
          ) : null}
          <TaskSyncSettingsRow />
          <SettingsRow glyph="schedule" icon="clock" label="Schedules" target="SettingsSchedules" />
        </SettingsSection>

        <SettingsIndexSections />
      </ScrollView>
      <SettingsTopBand />
    </View>
  );
}

/** Accounts leads Connections; it names the Claude plan Projects run on (Set-Main). */
function AccountsSettingsRow() {
  const planLabel = useClaudeProjectsPlanLabel();
  return (
    <SettingsRow
      glyph="account"
      icon="person.crop.circle"
      label="Accounts"
      value={planLabel}
      valuePosition="trailing"
      target="SettingsAccounts"
    />
  );
}

function SettingsIndexSections() {
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const noServerTargets = selectedTargets.length === 0;
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const scopedProjectMembers =
    selectedProject?.members
      .map((member) => member.project)
      .filter((project) =>
        selectedTargets.some((target) => target.environmentId === project.environmentId),
      ) ?? [];
  const projectLabel =
    scopedProjectMembers.length > 0
      ? deriveProjectGroupLabel({
          representative: scopedProjectMembers[0]!,
          members: scopedProjectMembers,
        })
      : (selectedProject?.label ?? (isIPhone ? "Unavailable Project" : "Unavailable workspace"));
  return (
    <>
      <SettingsSection title="Interface">
        <SettingsRow
          glyph="appearance"
          icon="paintbrush"
          label="Appearance"
          target="SettingsAppearance"
        />
        {Platform.OS === "ios" ? (
          <SettingsRow
            glyph="keyboard"
            icon="keyboard"
            label="Keyboard"
            target="SettingsKeyboard"
          />
        ) : null}
      </SettingsSection>

      <SettingsSection title={isIPhone ? "Projects and threads" : "Workspaces & threads"}>
        {selectedProjectKey !== null ? (
          <SettingsRow
            icon="folder"
            label="Overview"
            value={projectLabel}
            target="SettingsProjectOverview"
          />
        ) : null}
        {!isIPhone && (
          <SettingsRow icon="folder" label="Organization" target="SettingsOrganization" />
        )}
        <SettingsRow
          glyph="thread"
          icon="text.bubble"
          label="Thread behavior"
          target="SettingsThreads"
        />
        <SettingsRow glyph="archive" icon="archivebox" label="Archived" target="SettingsArchive" />
      </SettingsSection>

      <SettingsSection
        title="Server settings"
        trailing={Platform.OS === "ios" ? <ServerSettingsScopeMenu /> : undefined}
      >
        <SettingsRow
          glyph="thread"
          icon="text.bubble"
          label="New threads"
          target="SettingsEnvironmentNewThreads"
          disabled={noServerTargets}
        />
        <SettingsRow
          glyph="source-control"
          icon="arrow.triangle.branch"
          label="Source control"
          target="SettingsEnvironmentSourceControl"
          disabled={noServerTargets}
        />
        <SettingsRow
          glyph="agent-behavior"
          icon="text.alignleft"
          label="Agent behavior"
          target="SettingsEnvironmentAgentBehavior"
          disabled={noServerTargets}
        />
        <SettingsRow
          glyph="sync"
          icon="arrow.clockwise"
          label="Maintenance"
          target="SettingsEnvironmentMaintenance"
          disabled={noServerTargets}
        />
      </SettingsSection>

      <SettingsSection title="App">
        <SettingsRow icon="chart.bar.xaxis" label="Usage" target="SettingsUsage" />
        <SettingsRow icon="info.circle" label="About Control Plane" target="SettingsAbout" />
      </SettingsSection>
    </>
  );
}
