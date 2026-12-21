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
import { UsageLimitsPooled } from "../src/components/usage/UsageLimitsPooled";
import { selectedClaudeLimitAccounts } from "../src/components/usage/providerQuota";
import { claudePlanLimitAccounts } from "@t3tools/shared/usageLimits";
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
  // The leak case: the host's own Claude CLI login is Personal, whatever plan is selected.
  ...(driver === "claudeAgent"
    ? {
        auth: { status: "authenticated" as const, label: "Pro", email: "me@personal.example" },
        usageLimits: limits(15),
      }
    : {}),
}));
const accounts: ClaudePlanState["accounts"] = ["Personal", "Studio"]
  .slice(0, query.has("single") ? 1 : 2)
  .map((label, index) => ({
    id: label,
    label,
    configDir: "",
    signInState: "signedIn",
    email: `me@${label.toLowerCase()}.example`,
    usageLimits: limits(index ? 80 : 15),
  }));

function Fixture() {
  const [selected, setSelected] = useState(query.get("selected") ?? "Studio");
  const [disabled, setDisabled] = useState<string[]>(query.has("disabled") ? ["claudeAgent"] : []);
  const [expanded, setExpanded] = useState("");
  const state: ClaudePlanState = {
    accounts,
    ownerEnvironmentId: EnvironmentId.make("fixture"),
    instanceId: ProviderInstanceId.make("claudeAgent"),
    assistant: { accountId: selected, revision: 1 },
    projects: { accountId: selected, revision: 1 },
    machines: [],
  };
  const plans = {
    state,
    selectedAccountId: selected,
    supported: true,
    error: null,
    pending: false,
    refresh: async () => {},
    select: async (id: string) => setSelected(id),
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
      {query.has("usage") && (
        <section className="mx-auto w-full max-w-3xl pt-6">
          <h2 className="pb-3 text-sm font-medium">Usage page</h2>
          <UsageLimitsPooled
            presentations={
              new Map([
                [
                  EnvironmentId.make("fixture"),
                  { entry: { target: { label: "Fixture" } }, serverConfig: { providers } },
                ],
              ])
            }
            planAccounts={claudePlanLimitAccounts(state, {
              assistant: selected,
              projects: selected,
            })}
            selectAccounts={(pooled) => selectedClaudeLimitAccounts(pooled, plans)}
            now={Date.parse(checkedAt)}
          />
        </section>
      )}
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
