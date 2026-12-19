import {
  Outlet,
  createFileRoute,
  redirect,
  useCanGoBack,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import { SettingsScopePickers } from "../components/settings/SettingsScopePickers";
import {
  SettingsPageChromeProvider,
  SettingsPageContainer,
} from "../components/settings/settingsLayout";
import { SidebarInset } from "../components/ui/sidebar";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import {
  SettingsScopeProvider,
  useSettingsScope,
} from "../components/settings/SettingsScopeContext";
import { useSettingsProjectGroups } from "../components/settings/useSettingsProjectGroups";
import { useEnvironments } from "../state/environments";
import { SettingsScopeNotice } from "../components/settings/SettingsScopeNotice";
import {
  retainSettingsScope,
  validateSettingsRouteSearch,
} from "../components/settings/settingsScopeNavigation";
import {
  getSettingsSearchTargetScope,
  getThreadAutoSettlementSearchAvailability,
  isSettingsSearchScopeAvailable,
  SETTINGS_SECTION_LABELS,
  type SettingsPath,
} from "../components/settings/settingsSearch";

/** Pages whose every row is saved on this client; the scope selects are hidden there. */
const DEVICE_ONLY_PATHS = new Set([
  "/settings/appearance",
  "/settings/browser",
  "/settings/snap-shot",
  "/settings/connections",
]);

/**
 * Pages that show no scope pickers in their header: device-only pages, and
 * the Project page, whose header is the Project itself (Settings-Project).
 */
const UNSCOPED_HEADER_PATHS = new Set([...DEVICE_ONLY_PATHS, "/settings/projects"]);

const SETTINGS_PAGE_TITLES: Readonly<Record<string, string>> = {
  ...SETTINGS_SECTION_LABELS,
  "/settings/diagnostics": "Diagnostics",
  "/settings/open-source-licenses": "Open source licenses",
};

function settingsPageTitle(pathname: string): string | null {
  const normalizedPathname = (pathname.replace(/\/+$/, "") || "/") as SettingsPath;
  return SETTINGS_PAGE_TITLES[normalizedPathname] ?? null;
}

function SettingsScopeBoundary({ pathname, children }: { pathname: string; children: ReactNode }) {
  const { scope, connectedEnvironments } = useSettingsScope();
  const { environments } = useEnvironments();
  const hash = useLocation({ select: (location) => location.hash });
  const searchTarget = getSettingsSearchTargetScope(hash);
  const autoSettlementAvailability = searchTarget?.requiresThreadAutoSettlement
    ? getThreadAutoSettlementSearchAvailability(environments, scope)
    : null;
  if (
    scope.kind !== "unavailable" &&
    searchTarget &&
    autoSettlementAvailability &&
    !autoSettlementAvailability.isTargetAvailable
  ) {
    return (
      <SettingsScopeNotice
        target="environment"
        targetId={hash}
        eligibleEnvironmentIds={autoSettlementAvailability.eligibleEnvironmentIds}
      >
        {autoSettlementAvailability.eligibleEnvironmentIds.length > 0
          ? `${searchTarget.title} requires a supporting environment. Choose one to continue.`
          : `${searchTarget.title} requires a supporting environment. Connect or update an environment to continue.`}
      </SettingsScopeNotice>
    );
  }
  if (
    scope.kind !== "unavailable" &&
    searchTarget &&
    !isSettingsSearchScopeAvailable(searchTarget.scope, scope.kind)
  ) {
    const target =
      searchTarget.scope === "environment" ||
      searchTarget.scope === "project" ||
      searchTarget.scope === "checkout"
        ? searchTarget.scope
        : "all";
    return (
      <SettingsScopeNotice target={target} targetId={hash}>
        {`${searchTarget.title} is not available for the selected target. Choose its owning scope to continue.`}
      </SettingsScopeNotice>
    );
  }
  // Device-local pages ignore the scope entirely; the project page follows
  // remembered members while a grouping change replaces its URL key.
  if (DEVICE_ONLY_PATHS.has(pathname) || pathname === "/settings/projects") {
    return children;
  }
  if (scope.kind === "unavailable")
    return (
      <SettingsPageContainer>
        <p className="text-sm text-settings-muted">{scope.message}</p>
      </SettingsPageContainer>
    );
  if (scope.kind === "environment" && connectedEnvironments.length === 0) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-settings-muted">
          Reconnect {scope.label} to change its settings.
        </p>
      </SettingsPageContainer>
    );
  }
  return children;
}

function SettingsContentLayout() {
  const location = useLocation();
  const navigate = useNavigate();
  const canGoBack = useCanGoBack();
  const { search, selectScope } = useSettingsScope();
  const groups = useSettingsProjectGroups();
  const { environments } = useEnvironments();
  const [restoreSignal, setRestoreSignal] = useState(0);
  const showScope = !UNSCOPED_HEADER_PATHS.has(location.pathname);
  const navigateBackWithinApp = useCallback(() => {
    if (canGoBack) {
      window.history.back();
      return;
    }
    void navigate({ to: "/" });
  }, [canGoBack, navigate]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();

        const activeElement = document.activeElement;
        if (activeElement instanceof HTMLElement) {
          activeElement.blur();
        }

        navigateBackWithinApp();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [navigateBackWithinApp]);

  const onDeviceDefaultsRestored = useCallback(() => setRestoreSignal((value) => value + 1), []);
  const scopeControls = useMemo(
    () =>
      showScope ? (
        <SettingsScopePickers
          value={search}
          groups={groups}
          environments={environments}
          onChange={selectScope}
        />
      ) : null,
    [environments, groups, search, selectScope, showScope],
  );
  // The Project page is titled with the Project itself (Settings-Project).
  const projectTitle =
    location.pathname === "/settings/projects"
      ? (groups.find((group) => group.projectKey === search.project)?.displayName ?? null)
      : null;
  const chrome = useMemo(
    () => ({
      title: projectTitle ?? settingsPageTitle(location.pathname),
      scopeControls,
      onDeviceDefaultsRestored,
    }),
    [location.pathname, onDeviceDefaultsRestored, projectTitle, scopeControls],
  );

  // No top bar (Settings-*.dc.html): the page title and scope pickers live in
  // each page's header. A transparent strip keeps the window draggable and
  // clear of native controls in the desktop app.
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground isolate">
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
        {isElectron ? (
          <WorkspacePageHeader electron aria-hidden className="absolute inset-x-0 top-0 z-10" />
        ) : null}
        <SettingsPageChromeProvider value={chrome}>
          <div
            key={`${JSON.stringify(search)}:${restoreSignal}`}
            className="min-h-0 flex flex-1 flex-col"
          >
            <SettingsScopeBoundary pathname={location.pathname}>
              <Outlet />
            </SettingsScopeBoundary>
          </div>
        </SettingsPageChromeProvider>
      </div>
    </SidebarInset>
  );
}

function SettingsRouteLayout() {
  const rawSearch = Route.useSearch();
  const navigate = Route.useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  return (
    <SettingsScopeProvider
      search={rawSearch}
      onChange={(next) => {
        // Send every axis so the retain middleware sees an explicit target
        // even when the choice is "all", which is the absence of a key.
        void navigate({
          to: pathname,
          search: () => ({
            project: next.project,
            machine: next.machine,
            checkout: next.checkout,
          }),
          hash: "",
          resetScroll: false,
        });
      }}
    >
      <SettingsContentLayout />
    </SettingsScopeProvider>
  );
}

export const Route = createFileRoute("/settings")({
  validateSearch: validateSettingsRouteSearch,
  search: { middlewares: [retainSettingsScope] },
  beforeLoad: async ({ context, location }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }

    if (location.pathname === "/settings") {
      throw redirect({ to: "/settings/general", replace: true });
    }
  },
  component: SettingsRouteLayout,
});
