import { claudePlanUsageText } from "@t3tools/client-runtime/claude-plans";
import { useMobileClaudePlans } from "../claude-plans/useMobileClaudePlans";
import type { EnvironmentId } from "@t3tools/contracts";
import type { MenuAction } from "@react-native-menu/menu";

import { NativeStackScreenOptions } from "../../native/StackHeader";
import { createElement, useCallback, useMemo, useState } from "react";
import { Platform } from "react-native";

import { OverlayPortal } from "../../components/OverlayPortal";
import { isIPhone } from "../../lib/isIPhone";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { withNativeGlassHeaderItem } from "../layout/native-glass-header-items";
import { useHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands";
import {
  createClearFilterHeaderItem,
  createHomeListHeaderItems,
} from "../threads/sidebar-native-header-items";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { UsageCard, UsageRingButton, type UsageRingColors } from "../usage/UsageMeterButton";
import { useMobileFleet } from "../usage/useMobileFleet";
import { useMeterColors, useUsageRing } from "../usage/useUsageMeter";
import { useWorkspaceConnectionStatus } from "./WorkspaceConnectionTitle";
import { MaterialThreadListToolbar } from "./MaterialThreadListToolbar";
import {
  buildHomeListFilterMenu,
  type HomeListFilterMenuEnvironment,
  type HomeListFilterMenuProject,
} from "./home-list-filter-menu";

export type HomeHeaderEnvironment = HomeListFilterMenuEnvironment;

export function HomeHeader(props: {
  readonly environments: ReadonlyArray<HomeHeaderEnvironment>;
  readonly projects: ReadonlyArray<HomeListFilterMenuProject>;
  readonly searchQuery: string;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectKey: string | null;
  readonly onSearchQueryChange: (query: string) => void;
  readonly onEnvironmentChange: (environmentId: EnvironmentId | null) => void;
  readonly onProjectChange: (projectKey: string | null) => void;
  readonly onOpenEnvironments: () => void;
  readonly onOpenSettings: () => void;
  /** iPhone Main screen: the leading Usage button. */
  readonly onOpenUsage?: () => void;
  /** Adds View Settled to the overflow menu. */
  readonly onOpenSettled?: () => void;
  readonly onStartNewTask: () => void;
  readonly onStartSearch: () => void;
  readonly searchOpen?: boolean;
  /** Set while the Environment or Workspace filter is active; clears both. */
  readonly onClearFilter?: () => void;
  /** Header title while filtered: the workspace, else the environment. */
  readonly filterTitle?: string;
}) {
  if (Platform.OS === "android") {
    return <AndroidHomeHeader {...props} />;
  }

  return <IosHomeHeader {...props} />;
}

type HomeHeaderProps = Parameters<typeof HomeHeader>[0];

function checkedMenuState(checked: boolean) {
  return checked ? ("on" as const) : undefined;
}

function AndroidHomeHeader(props: HomeHeaderProps) {
  // The list uses a fixed creation order and ignores sort/group options, so
  // the filter menu only carries the filters and the "customized" icon state
  // keys off those alone.
  const hasCustomListOptions =
    props.selectedEnvironmentId !== null || props.selectedProjectKey !== null;
  const menuActions = useMemo<MenuAction[]>(
    () => [
      {
        id: "environment",
        title: "Environment",
        subactions: [
          {
            id: "environment:all",
            title: "All environments",
            state: checkedMenuState(props.selectedEnvironmentId === null),
          },
          ...props.environments.map((environment) => ({
            id: `environment:${environment.environmentId}`,
            title: environment.label,
            state: checkedMenuState(props.selectedEnvironmentId === environment.environmentId),
          })),
        ],
      },
      ...(props.projects.length === 0
        ? []
        : ([
            {
              id: "project",
              title: "Workspace",
              subactions: [
                {
                  id: "project:all",
                  title: "All workspaces",
                  state: checkedMenuState(props.selectedProjectKey === null),
                },
                ...props.projects.map((project) => ({
                  id: `project:${project.key}`,
                  title: project.label,
                  state: checkedMenuState(props.selectedProjectKey === project.key),
                })),
              ],
            },
          ] satisfies MenuAction[])),
      ...(props.onOpenSettled ? [{ id: "settled", title: "View Settled" }] : []),
    ],
    [
      props.environments,
      props.onOpenSettled,
      props.projects,
      props.selectedEnvironmentId,
      props.selectedProjectKey,
    ],
  );
  const handleMenuAction = useCallback(
    (event: { nativeEvent: { event: string } }) => {
      const id = event.nativeEvent.event;
      if (id === "settled") {
        props.onOpenSettled?.();
        return;
      }

      if (id === "environment:all") {
        props.onEnvironmentChange(null);
        return;
      }

      if (id.startsWith("environment:")) {
        const environmentId = id.slice("environment:".length);
        const environment = props.environments.find(
          (candidate) => candidate.environmentId === environmentId,
        );
        if (environment) {
          props.onEnvironmentChange(environment.environmentId);
        }
        return;
      }

      if (id === "project:all") {
        props.onProjectChange(null);
        return;
      }

      if (id.startsWith("project:")) {
        const projectKey = id.slice("project:".length);
        if (props.projects.some((project) => project.key === projectKey)) {
          props.onProjectChange(projectKey);
        }
        return;
      }
    },
    [props],
  );

  return (
    <>
      <NativeStackScreenOptions options={{ headerShown: false }} />
      <MaterialThreadListToolbar
        searchQuery={props.searchQuery}
        onSearchQueryChange={props.onSearchQueryChange}
        filterActions={menuActions}
        filterCustomized={hasCustomListOptions}
        onFilterAction={handleMenuAction}
        onOpenSettings={props.onOpenSettings}
        onOpenEnvironments={props.onOpenEnvironments}
        onBack={props.onClearFilter}
      />
    </>
  );
}

/** The iPhone header ring's state, read by the screen and drawn as a custom header item. */
interface HomeUsageRing {
  readonly label: string;
  readonly remaining: number;
  readonly out: boolean;
  readonly colors: UsageRingColors;
  readonly dark: boolean;
  readonly expanded: boolean;
  readonly onPress: () => void;
}

function IosHomeHeader(props: HomeHeaderProps) {
  // Constant per device, so the hook order never changes.
  return isIPhone && props.onOpenUsage ? (
    <IphoneHomeHeader {...props} />
  ) : (
    <IosHomeHeaderView {...props} usageRing={null} />
  );
}

/** iPhone Main screen: one usage ring, no number, for the provider used most this week (H2). */
function IphoneHomeHeader(props: HomeHeaderProps) {
  const { providers, pick, label } = useUsageRing();
  const colors = useMeterColors();
  const { themeAppearance } = useAppearancePreferences();
  const [open, setOpen] = useState(false);
  const fleet = useMobileFleet(open);
  const usageRing: HomeUsageRing | null = pick
    ? {
        label: `${label}, Usage and Machines`,
        remaining: pick.remainingPct,
        out: pick.out,
        colors: { track: colors.ringTrack, fill: colors.provider(pick.driver), out: colors.out },
        dark: themeAppearance === "dark",
        expanded: open,
        onPress: () => setOpen(true),
      }
    : null;
  return (
    <>
      <IosHomeHeaderView {...props} onOpenUsage={() => setOpen(true)} usageRing={usageRing} />
      {open ? (
        <OverlayPortal>
          <UsageCard fleet={fleet} providers={providers} onClose={() => setOpen(false)} />
        </OverlayPortal>
      ) : null}
    </>
  );
}

function IosHomeHeaderView(props: HomeHeaderProps & { readonly usageRing: HomeUsageRing | null }) {
  const plans = useMobileClaudePlans();
  const claudePlans = plans.accounts.map((account) => {
    const details = plans.state?.accounts.find((entry) => entry.id === account.id);
    const description = details && claudePlanUsageText(details);
    return {
      type: "action" as const,
      label: account.label,
      ...(description ? { description } : {}),
      ...(plans.activeAccountId === account.id && !plans.split ? { state: "on" as const } : {}),
      disabled: plans.pending,
      onPress: () => plans.choose(account.id),
    };
  });
  const connectionStatus = useWorkspaceConnectionStatus();
  const iconColor = useUniwindTheme()["--color-icon"];
  // The list uses a fixed creation order and ignores sort/group options, so
  // the filter menu only carries the filters and the "customized" icon state
  // keys off those alone.
  const hasCustomListOptions =
    props.selectedEnvironmentId !== null || props.selectedProjectKey !== null;
  const focusSearch = useCallback(() => {
    props.onStartSearch();
    return true;
  }, [props]);
  useHardwareKeyboardCommand("focusSearch", focusSearch);
  const filterMenu = buildHomeListFilterMenu(props);

  const usageRing = props.usageRing;
  const usageRingElement = usageRing ? createElement(UsageRingButton, usageRing) : null;
  const backTitle = props.filterTitle ?? "";
  const showBack = props.onClearFilter !== undefined;
  const searchOpen = props.searchOpen === true;

  return (
    <NativeStackScreenOptions
      optionsVersion={[
        claudePlans,
        plans.state?.projects.revision,
        plans.state?.assistant.revision,
        filterMenu.items,
        showBack,
        backTitle,
        searchOpen,
        connectionStatus?.label,
        usageRing && {
          label: usageRing.label,
          remaining: usageRing.remaining,
          out: usageRing.out,
          colors: usageRing.colors,
          dark: usageRing.dark,
          expanded: usageRing.expanded,
        },
      ]}
      options={{
        headerShown: !searchOpen,
        headerTintColor: iconColor,
        headerBackVisible: false,
        headerTitle: showBack && backTitle.length > 0 ? backTitle : (connectionStatus?.label ?? ""),
        title: showBack ? backTitle : "",
        unstable_headerLeftItems: () =>
          showBack && props.onClearFilter
            ? [createClearFilterHeaderItem({ onPress: props.onClearFilter })]
            : usageRing
              ? [
                  {
                    type: "custom",
                    identifier: "home-usage",
                    hidesSharedBackground: true,
                    element: usageRingElement,
                  },
                ]
              : isIPhone && props.onOpenUsage
                ? [
                    withNativeGlassHeaderItem({
                      type: "button",
                      label: "",
                      accessibilityLabel: "Usage and Machines",
                      icon: { type: "sfSymbol", name: "gauge.with.dots.needle.33percent" },
                      identifier: "home-usage",
                      onPress: props.onOpenUsage,
                    }),
                  ]
                : [],
        unstable_headerRightItems: () =>
          // The iPhone Main screen searches from its bottom pill, so its header keeps More only.
          createHomeListHeaderItems({
            claudePlans,
            filterIcon: hasCustomListOptions
              ? "line.3.horizontal.decrease.circle.fill"
              : "line.3.horizontal.decrease",
            filterMenu,
            onFocusSearch: props.onStartSearch,
            onOpenSettings: props.onOpenSettings,
            ...(props.onOpenSettled ? { onOpenSettled: props.onOpenSettled } : {}),
          }).slice(0, isIPhone ? 1 : undefined),
      }}
    />
  );
}
