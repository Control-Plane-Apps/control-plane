import { isIPhone } from "../../../lib/isIPhone";
import { useNavigation } from "@react-navigation/native";
import { Platform, Pressable, View } from "react-native";

import { AppText as Text } from "../../../components/AppText";
import { ControlPillMenu } from "../../../components/ControlPill";
import { SymbolView } from "../../../components/AppSymbol";
import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { withNativeGlassHeaderItem } from "../../layout/native-glass-header-items";
import { useSettingsEnvironmentFilter } from "../settings-environment-filter";

/**
 * The Settings header. On the Settings page itself, one round close button
 * (the scope menu sits beside "Server settings"); pages under it keep the
 * scope filter in their header.
 */
export function SettingsEnvironmentFilterHeader(props: { readonly closeSettings?: boolean }) {
  if (Platform.OS !== "ios") return null;
  return props.closeSettings ? <SettingsCloseHeader /> : <SettingsSubpageFilterHeader />;
}

function SettingsCloseHeader() {
  const navigation = useNavigation();
  return (
    <NativeStackScreenOptions
      options={{
        unstable_headerRightItems: () => [
          withNativeGlassHeaderItem({
            accessibilityLabel: "Close settings",
            icon: { name: "xmark", type: "sfSymbol" },
            identifier: "settings-close",
            label: "",
            onPress: () => navigation.goBack(),
            type: "button",
          }),
        ],
      }}
    />
  );
}

function SettingsSubpageFilterHeader() {
  const {
    availableTargets,
    selectedTargets,
    selectedIds,
    selectAll,
    toggleEnvironment,
    selectableProjectGroups,
    selectedProjectKey,
    selectProject,
  } = useSettingsEnvironmentFilter();

  const filterIcon =
    selectedIds === null && selectedProjectKey === null
      ? "line.3.horizontal.decrease"
      : "line.3.horizontal.decrease.circle.fill";
  const filterVersion = JSON.stringify({
    selection: selectedIds === null ? null : [...selectedIds].sort(),
    targets: availableTargets.map((entry) => [entry.environmentId, entry.label, entry.displayUrl]),
    project: selectedProjectKey,
    projects: selectableProjectGroups.map((group) => [group.key, group.label]),
  });

  return (
    <NativeStackScreenOptions
      optionsVersion={filterVersion}
      options={{
        unstable_headerRightItems: () => [
          withNativeGlassHeaderItem({
            accessibilityLabel: isIPhone
              ? "Filter settings environments and Projects"
              : "Filter settings environments and workspaces",
            icon: { name: filterIcon, type: "sfSymbol" },
            label: "",
            type: "menu",
            menu: {
              title: "Settings scope",
              items: [
                {
                  type: "submenu",
                  label:
                    selectedIds === null
                      ? "All environments"
                      : `${selectedTargets.length} ${selectedTargets.length === 1 ? "environment" : "environments"}`,
                  items: [
                    {
                      type: "action",
                      label: "All connected environments",
                      state: selectedIds === null ? "on" : undefined,
                      onPress: selectAll,
                    },
                    ...availableTargets.map((entry) => ({
                      type: "action" as const,
                      label: entry.label,
                      description: entry.displayUrl ?? undefined,
                      state:
                        selectedIds === null || selectedIds.has(entry.environmentId)
                          ? ("on" as const)
                          : undefined,
                      onPress: () => toggleEnvironment(entry.environmentId),
                    })),
                  ],
                },
                {
                  type: "submenu",
                  label:
                    selectableProjectGroups.find((group) => group.key === selectedProjectKey)
                      ?.label ??
                    (selectedProjectKey === null
                      ? isIPhone
                        ? "Environment defaults"
                        : "All workspaces"
                      : isIPhone
                        ? "Unavailable Project"
                        : "Unavailable workspace"),
                  items: [
                    {
                      type: "action",
                      label: isIPhone ? "Environment defaults" : "All workspaces",
                      state: selectedProjectKey === null ? "on" : undefined,
                      onPress: () => selectProject(null),
                    },
                    ...selectableProjectGroups.map((group) => ({
                      type: "action" as const,
                      label: group.label,
                      state: selectedProjectKey === group.key ? ("on" as const) : undefined,
                      onPress: () => selectProject(group.key),
                    })),
                  ],
                },
              ],
            },
          }),
        ],
      }}
    />
  );
}

/**
 * Set-Main: the scope menu beside "Server settings", the only section it
 * changes. Chooses the environments and the Project those settings apply to.
 */
export function ServerSettingsScopeMenu() {
  const {
    availableTargets,
    selectedTargets,
    selectedIds,
    selectAll,
    toggleEnvironment,
    selectableProjectGroups,
    selectedProjectKey,
    selectProject,
  } = useSettingsEnvironmentFilter();
  const environmentsLabel =
    selectedIds === null
      ? "All environments"
      : `${selectedTargets.length} ${selectedTargets.length === 1 ? "environment" : "environments"}`;
  const selectedProject = selectableProjectGroups.find((group) => group.key === selectedProjectKey);
  const projectLabel =
    selectedProject?.label ??
    (selectedProjectKey === null
      ? isIPhone
        ? "Environment defaults"
        : "All workspaces"
      : isIPhone
        ? "Unavailable Project"
        : "Unavailable workspace");
  const label = selectedProjectKey === null ? environmentsLabel : projectLabel;
  return (
    <ControlPillMenu
      accessible
      accessibilityRole="button"
      accessibilityLabel={`Server settings scope, ${label}`}
      title="Server settings apply to"
      actions={[
        {
          id: "environments",
          title: environmentsLabel,
          subactions: [
            {
              id: "all",
              title: "All connected environments",
              state: selectedIds === null ? ("on" as const) : ("off" as const),
            },
            ...availableTargets.map((entry) => ({
              id: `environment:${entry.environmentId}`,
              title: entry.label,
              subtitle: entry.displayUrl ?? undefined,
              state:
                selectedIds === null || selectedIds.has(entry.environmentId)
                  ? ("on" as const)
                  : ("off" as const),
            })),
          ],
        },
        {
          id: "projects",
          title: projectLabel,
          subactions: [
            {
              id: "project:all",
              title: isIPhone ? "Environment defaults" : "All workspaces",
              state: selectedProjectKey === null ? ("on" as const) : ("off" as const),
            },
            ...selectableProjectGroups.map((group) => ({
              id: `project:${group.key}`,
              title: group.label,
              state: selectedProjectKey === group.key ? ("on" as const) : ("off" as const),
            })),
          ],
        },
      ]}
      onPressAction={({ nativeEvent }) => {
        const event = nativeEvent.event;
        if (event === "all") selectAll();
        else if (event === "project:all") selectProject(null);
        else if (event.startsWith("project:")) {
          const group = selectableProjectGroups.find((entry) => `project:${entry.key}` === event);
          if (group) selectProject(group.key);
        } else if (event.startsWith("environment:")) {
          const target = availableTargets.find(
            (entry) => `environment:${entry.environmentId}` === event,
          );
          if (target) toggleEnvironment(target.environmentId);
        }
      }}
    >
      <View className="min-h-8 flex-row items-center gap-[3px]">
        <Text className="text-detail text-foreground" numberOfLines={1}>
          {label}
        </Text>
        <SymbolView
          name="chevron.down"
          size={12}
          tintColorClassName="accent-foreground"
          type="monochrome"
          weight="semibold"
        />
      </View>
    </ControlPillMenu>
  );
}

export function AndroidSettingsEnvironmentFilter() {
  const {
    availableTargets,
    selectedIds,
    selectAll,
    toggleEnvironment,
    selectableProjectGroups,
    selectedProjectKey,
    selectProject,
  } = useSettingsEnvironmentFilter();
  const filterIcon =
    selectedIds === null && selectedProjectKey === null
      ? "line.3.horizontal.decrease"
      : "line.3.horizontal.decrease.circle.fill";

  return (
    <ControlPillMenu
      accessible
      accessibilityRole="button"
      accessibilityLabel="Filter settings environments and workspaces"
      title="Settings scope"
      actions={[
        {
          id: "all",
          title: "All connected environments",
          state: selectedIds === null ? ("on" as const) : ("off" as const),
        },
        ...availableTargets.map((entry) => ({
          id: `environment:${entry.environmentId}`,
          title: `Environment · ${entry.label}`,
          subtitle: entry.displayUrl ?? undefined,
          state:
            selectedIds === null || selectedIds.has(entry.environmentId)
              ? ("on" as const)
              : ("off" as const),
        })),
        {
          id: "project:all",
          title: "All workspaces",
          state: selectedProjectKey === null ? ("on" as const) : ("off" as const),
        },
        ...selectableProjectGroups.map((group) => ({
          id: `project:${group.key}`,
          title: `Workspace · ${group.label}`,
          state: selectedProjectKey === group.key ? ("on" as const) : ("off" as const),
        })),
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "all") selectAll();
        else if (nativeEvent.event === "project:all") selectProject(null);
        else if (nativeEvent.event.startsWith("project:")) {
          const group = selectableProjectGroups.find(
            (entry) => `project:${entry.key}` === nativeEvent.event,
          );
          if (group) selectProject(group.key);
        } else {
          const target = availableTargets.find(
            (entry) => `environment:${entry.environmentId}` === nativeEvent.event,
          );
          if (target) toggleEnvironment(target.environmentId);
        }
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Filter settings environments and workspaces"
        className="size-11 items-center justify-center rounded-full"
      >
        <SymbolView name={filterIcon} size={22} tintColorClassName="accent-icon" />
      </Pressable>
    </ControlPillMenu>
  );
}
