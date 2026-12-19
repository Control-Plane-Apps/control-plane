import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { ScopedSwitch } from "./ScopedSwitch";
import { DeviceHostsSettings } from "./DeviceHostsSettings";
/**
 * Integrations settings: preferences for surfaces Control Plane embeds rather
 * than owns (devices, Creator Micro, agent access). The in-app browser has its
 * own page, Settings > Browser (`BrowserSettingsPanel`).
 *
 * @module IntegrationsSettings
 */
import { type EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import { AnimatedHeight } from "~/components/AnimatedHeight";
import { deviceEnvironment, useDeviceState } from "~/state/device";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  AgentDeviceSetupStatus,
  DeviceHubSetupStatus,
  PlatformStatus,
  platformSetupStatus,
  deviceHubDescription,
  agentDeviceDescription,
} from "~/components/device/DeviceSetup";

import { toastManager } from "../ui/toast";
import { Button } from "../ui/button";
import { CreatorMicroSettings } from "./CreatorMicroSettings";

import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import { ProjectDefaultsSettings } from "./ProjectDefaultsSettings";
import { useSettingsScope } from "./SettingsScopeContext";

function DeviceIntegrationSettings() {
  const { search, environment: selected } = useSettingsScope();
  const settings = useScopedSettings();
  const connected = selected?.connection.phase === "connected" && selected.serverConfig !== null;
  const environmentId = connected ? selected.environmentId : null;

  return (
    <SettingsSection id="devices" title="Devices">
      <DeviceIntegrationControls
        key={`${environmentId}:${JSON.stringify(search)}`}
        environmentId={environmentId}
        enabled={settings.enableDeviceSupport}
        agentAccessEnabled={settings.enableAgentDeviceAccess}
      />
    </SettingsSection>
  );
}

function DeviceIntegrationControls({
  environmentId,
  enabled,
  agentAccessEnabled,
}: {
  environmentId: EnvironmentId | null;
  enabled: boolean;
  agentAccessEnabled: boolean;
}) {
  const { state, loaded } = useDeviceState(environmentId);
  const { scope, environments, connectedEnvironments } = useSettingsScope();
  const updateSettings = useUpdateScopedSettings();
  const projectScope = scope.kind === "project" || scope.kind === "checkout";
  const anyHubEnabled = connectedEnvironments.some(
    (environment) => environment.serverConfig?.settings.enableDeviceSupport,
  );
  const configure = useAtomCommand(deviceEnvironment.configure, { reportFailure: false });
  const list = useAtomCommand(deviceEnvironment.list, { reportFailure: false });
  const [pending, setPending] = useState<"hub" | "check" | "agent" | null>(null);
  const busy = state.hostStatus === "installing" || state.hostStatus === "starting";
  const [platformsRevealed, setPlatformsRevealed] = useState(false);
  // Keep diagnostics visible through subsequent agent setup and refresh phases.
  if (platformsRevealed && !enabled) setPlatformsRevealed(false);
  if (enabled && !platformsRevealed && state.hostStatus === "ready" && pending !== "hub") {
    setPlatformsRevealed(true);
  }

  const update = async (
    kind: NonNullable<typeof pending>,
    input: { enabled?: boolean; agentAccessEnabled?: boolean },
  ) => {
    if (!environmentId) return;
    setPending(kind);
    try {
      const results = await Promise.allSettled(
        environments.map(async (environment) => {
          if (environment.connection.phase !== "connected" || !environment.serverConfig) {
            throw new Error("Environment disconnected");
          }
          return configure({
            environmentId: environment.environmentId,
            input: { ...input, ...(input.enabled ? { onboardingCompleted: true } : {}) },
          });
        }),
      );
      const failed = environments.filter((_, index) => {
        const result = results[index];
        return result?.status !== "fulfilled" || result.value._tag === "Failure";
      });
      if (failed.length > 0) {
        toastManager.add({
          type: "error",
          title: "Device settings not saved on all environments",
          description: `Could not update ${failed.map((environment) => environment.label).join(", ")}.`,
        });
      }
    } finally {
      setPending(null);
    }
  };

  return (
    <>
      <SettingsRow
        {...searchableSetting("device-hub")}
        serverScoped
        settingKeys={["enableDeviceSupport"]}
        description={deviceHubDescription}
        control={
          <>
            {pending === "hub" ? <DeviceHubSetupStatus state={state} pending compact /> : null}
            <ScopedSwitch
              settingKeys={["enableDeviceSupport"]}
              checked={enabled}
              disabled={projectScope || !loaded || !environmentId || busy || pending !== null}
              aria-label="Device hub"
              onCheckedChange={(checked) =>
                void update("hub", {
                  enabled: Boolean(checked),
                  ...(checked ? {} : { agentAccessEnabled: false }),
                })
              }
            />
          </>
        }
      />
      <AnimatedHeight>
        {platformsRevealed ? (
          <SettingsRow
            {...searchableSetting("device-platform-support")}
            description={
              connectedEnvironments.length > 1
                ? `Status for ${connectedEnvironments.find((environment) => environment.environmentId === environmentId)?.label}. Select an environment to inspect its simulator support.`
                : undefined
            }
            status={
              <div className="flex flex-wrap gap-x-5 gap-y-2">
                <PlatformStatus compact platform="iOS" status={platformSetupStatus(state, "ios")} />
                <PlatformStatus
                  compact
                  platform="Android"
                  status={platformSetupStatus(state, "android")}
                />
              </div>
            }
            control={
              <Button
                size="sm"
                variant="outline"
                disabled={!environmentId || !enabled || busy || pending !== null}
                onClick={() => {
                  if (!environmentId) return;
                  setPending("check");
                  void list({ environmentId, input: {} }).finally(() => setPending(null));
                }}
              >
                {pending === "check" ? "Checking…" : "Refresh"}
              </Button>
            }
          />
        ) : null}
      </AnimatedHeight>
      <SettingsRow
        {...searchableSetting("agent-device-access")}
        serverScoped
        settingKeys={["enableAgentDeviceAccess"]}
        description={agentDeviceDescription}
        control={
          <>
            {pending === "agent" ? <AgentDeviceSetupStatus state={state} pending compact /> : null}
            <ScopedSwitch
              settingKeys={["enableAgentDeviceAccess"]}
              checked={agentAccessEnabled}
              disabled={
                connectedEnvironments.length === 0 ||
                (!projectScope && (!loaded || !anyHubEnabled || busy)) ||
                pending !== null
              }
              aria-label="Agent device access"
              onCheckedChange={(checked) =>
                projectScope
                  ? updateSettings({ enableAgentDeviceAccess: Boolean(checked) })
                  : void update("agent", { agentAccessEnabled: Boolean(checked) })
              }
            />
          </>
        }
      />
      {state.hostStatus === "failed" && state.hostStatusDetail ? (
        <p role="alert" className="px-4 py-3 text-xs text-destructive">
          {state.hostStatusDetail}
        </p>
      ) : null}
      <DeviceHostsSettings environmentId={environmentId} />
    </>
  );
}

export function IntegrationsSettingsPanel() {
  return (
    <SettingsPageContainer>
      {/* Server-authoritative agent access is scoped by the header selection.
          Browser defaults live on Settings > Browser. */}
      <ProjectDefaultsSettings category="integrations" />
      <DeviceIntegrationSettings />
      <CreatorMicroSettings />
    </SettingsPageContainer>
  );
}
