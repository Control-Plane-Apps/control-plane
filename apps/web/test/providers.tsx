import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ClaudePlanState,
  type ServerProvider,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { accountStatus, ClaudeAccountChoice } from "../src/components/settings/ClaudePlansSettings";
import { ProviderInstanceCard } from "../src/components/settings/ProviderInstanceCard";
import { getDriverOption } from "../src/components/settings/providerDriverMeta";
import { pickMeterProvider } from "@t3tools/shared/usageMeterPick";
import {
  ProviderUsageButton,
  UsageReading,
  meterCandidate,
  providerReadings,
} from "../src/components/sidebar/ProviderUsageShortcut";
import { SidebarMenu, SidebarProvider } from "../src/components/ui/sidebar";
import "../src/index.css";

const query = new URLSearchParams(location.search);
const checkedAt = "2026-12-16T04:00:00Z";
function limits(usedPercent: number): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [
      {
        id: "session",
        kind: "session",
        label: "5 hours",
        usedPercent,
        resetsAt: "2026-12-16T09:00:00Z",
      },
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 38,
        resetsAt: "2026-12-21T09:00:00Z",
      },
    ],
  };
}
const providers: ServerProvider[] = ["codex", "claudeAgent", "grok"].map((driver) => ({
  driver: ProviderDriverKind.make(driver),
  instanceId: ProviderInstanceId.make(driver),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", label: "Pro" },
  checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  ...(driver === "codex" ? { usageLimits: limits(100) } : {}),
}));
const accounts: ClaudePlanState["accounts"] = ["Personal", "Studio"]
  .slice(0, query.has("single") ? 1 : 2)
  .map((label, index) => ({
    id: label,
    label,
    configDir: "",
    signInState: "signedIn",
    usageLimits: limits(index ? 80 : 15),
  }));

function Fixture() {
  const [selected, setSelected] = useState({
    assistant: "Personal",
    projects: query.has("split") ? "Studio" : "Personal",
  });
  const [disabled, setDisabled] = useState<string[]>(query.has("disabled") ? ["claudeAgent"] : []);
  const [expanded, setExpanded] = useState("");
  const state: ClaudePlanState = {
    accounts,
    ownerEnvironmentId: EnvironmentId.make("fixture"),
    instanceId: ProviderInstanceId.make("claudeAgent"),
    assistant: { accountId: selected.assistant, revision: 1 },
    projects: { accountId: selected.projects, revision: 1 },
    machines: [],
  };
  const plans = {
    state,
    selectedAccountIds: selected,
    supported: true,
    error: null,
    pending: false,
    refresh: async () => {},
    select: async (id: string) => setSelected({ assistant: id, projects: id }),
  };
  const readings = providers
    .filter((provider) => !disabled.includes(provider.instanceId))
    .map((provider) =>
      providerReadings(provider, provider.driver === "claudeAgent" ? plans : undefined),
    );
  return (
    <SidebarProvider>
      <main className="@container/providers mx-auto w-full max-w-3xl divide-y divide-border self-start">
        {providers.map((provider) => {
          const { instanceId, driver } = provider;
          const enabled = !disabled.includes(instanceId);
          const props = {
            instanceId,
            instance: { driver, enabled },
            driverOption: getDriverOption(driver),
            liveProvider: provider,
            hiddenModels: [],
            favoriteModels: [],
            modelOrder: [],
            onHiddenModelsChange: () => {},
            onFavoriteModelsChange: () => {},
            onModelOrderChange: () => {},
            onUpdate: (next: { enabled?: boolean }) =>
              setDisabled(
                next.enabled
                  ? disabled.filter((id) => id !== instanceId)
                  : [...disabled, instanceId],
              ),
          };
          return (
            <div key={instanceId}>
              <ProviderInstanceCard
                {...props}
                mode="list"
                selected={expanded === instanceId}
                onSelect={() => setExpanded(expanded === instanceId ? "" : instanceId)}
                accountStatus={driver === "claudeAgent" ? accountStatus(plans) : undefined}
                accountChoice={
                  driver === "claudeAgent" ? (
                    <ClaudeAccountChoice plans={plans} readOnly={false} />
                  ) : null
                }
              />
              {expanded === instanceId && <ProviderInstanceCard {...props} mode="editor" />}
            </div>
          );
        })}
      </main>
      <SidebarMenu className="fixed bottom-1 left-[46px] w-auto">
        <ProviderUsageButton
          empty={!readings.length}
          label="Usage"
          ring={pickMeterProvider(null, readings.map(meterCandidate))}
        >
          {(now) =>
            readings.map((group) => <UsageReading key={group[0]?.key} readings={group} now={now} />)
          }
        </ProviderUsageButton>
      </SidebarMenu>
    </SidebarProvider>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
