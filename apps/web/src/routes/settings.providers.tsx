import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";

import { useMemo, type ReactNode } from "react";

import { ProviderSettingsPanel } from "../components/settings/ProviderSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { EnvironmentScopeMenu } from "../components/settings/SettingsScopePickers";
import {
  SettingsPageChromeProvider,
  SettingsPageContainer,
  useSettingsPageChrome,
} from "../components/settings/settingsLayout";
import { useSettingsProjectGroups } from "../components/settings/useSettingsProjectGroups";
import { useEnvironments } from "../state/environments";

/**
 * Settings-Providers.dc.html shows one environment pill ("This Mac ⌄") in the
 * header instead of the environment and Project text pickers: providers are
 * machine state, so the Project axis does not apply here.
 */
function ProvidersPageChrome({ children }: { children: ReactNode }) {
  const chrome = useSettingsPageChrome();
  const { search, selectScope } = useSettingsScope();
  const groups = useSettingsProjectGroups();
  const { environments } = useEnvironments();
  const value = useMemo(
    () =>
      chrome
        ? {
            ...chrome,
            scopeControls: (
              <EnvironmentScopeMenu
                appearance="pill"
                value={search}
                groups={groups}
                environments={environments}
                onChange={selectScope}
              />
            ),
          }
        : null,
    [chrome, environments, groups, search, selectScope],
  );
  if (!value) return children;
  return <SettingsPageChromeProvider value={value}>{children}</SettingsPageChromeProvider>;
}

/**
 * Providers are machine state, so the page shows one environment at a time:
 * the chosen one, or the representative of the selection. A project crumb
 * narrows the candidates to the environments that project is registered on.
 */
function SettingsProvidersRoute() {
  const target = Route.useSearch();
  const { environment, scope } = useSettingsScope();
  if (!environment) {
    return (
      <ProvidersPageChrome>
        <SettingsPageContainer>
          <p className="text-sm text-settings-muted">
            {scope.kind === "environment"
              ? `Reconnect ${scope.label} to set up its providers.`
              : "Connect an environment to set up its providers."}
          </p>
        </SettingsPageContainer>
      </ProvidersPageChrome>
    );
  }
  return (
    <ProvidersPageChrome>
      <ProviderSettingsPanel
        environmentId={environment.environmentId}
        {...(target.instanceId ? { instanceId: target.instanceId } : {})}
        scoped
      />
    </ProvidersPageChrome>
  );
}

export const Route = createFileRoute("/settings/providers")({
  validateSearch: (raw: Record<string, unknown>) => ({
    ...(typeof raw.environmentId === "string" && raw.environmentId.trim()
      ? { environmentId: EnvironmentId.make(raw.environmentId) }
      : {}),
    ...(typeof raw.instanceId === "string" && raw.instanceId.trim()
      ? { instanceId: ProviderInstanceId.make(raw.instanceId) }
      : {}),
  }),
  component: SettingsProvidersRoute,
});
