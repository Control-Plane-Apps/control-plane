import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ClaudePlanState,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import {
  enabledProviders,
  providerReadings,
  ringRemaining,
  usageLabel,
} from "./ProviderUsageShortcut";

const checkedAt = "2026-12-16T01:00:00Z";
const limits = {
  checkedAt,
  windows: [
    {
      id: "session",
      kind: "session",
      label: "5 hours",
      usedPercent: 100,
      resetsAt: "2026-12-16T03:00:00Z",
    },
    { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 0 },
  ],
} as const;
const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt,
  models: [],
  skills: [],
  slashCommands: [],
  usageLimits: limits,
};
it("keeps exhausted, unused and failed windows distinct and preserves resets", () => {
  expect(providerReadings(provider)[0]).toMatchObject({
    title: "Codex",
    windows: [
      { label: "5 hours", remaining: 0, reset: "2026-12-16T03:00:00Z" },
      { label: "Weekly", remaining: 100 },
    ],
  });
  expect(
    providerReadings({
      ...provider,
      usageLimits: { ...limits, unavailable: { reason: "probeFailed" } },
    })[0]?.windows,
  ).toEqual([]);
});
it("drops disabled instances even when the probe still says enabled", () => {
  expect(
    enabledProviders([provider], {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: { [provider.instanceId]: { driver: provider.driver, enabled: false } },
    }),
  ).toEqual([]);
});
it("follows both selected accounts without substituting another account's cached limits", () => {
  const claude = {
    ...provider,
    driver: ProviderDriverKind.make("claudeAgent"),
    instanceId: ProviderInstanceId.make("claudeAgent"),
  };
  const state: ClaudePlanState = {
    instanceId: claude.instanceId,
    ownerEnvironmentId: EnvironmentId.make("local"),
    machines: [],
    accounts: [
      { id: "a", label: "One", configDir: "", signInState: "signedIn", usageLimits: limits },
      { id: "b", label: "Two", configDir: "b", signInState: "signedIn" },
    ],
    assistant: { accountId: "a", revision: 1 },
    projects: { accountId: "b", revision: 1 },
  };
  expect(
    providerReadings(claude, { state, selectedAccountIds: { assistant: "a", projects: "b" } }),
  ).toMatchObject([
    { identity: "One", role: "Assistant" },
    { identity: "Two", role: "Projects", windows: [] },
  ]);
  expect(
    providerReadings(claude, { state, selectedAccountIds: { assistant: "b", projects: "b" } }),
  ).toMatchObject([{ identity: "Two", windows: [] }]);
});

it("names the first quota window and distinguishes exhaustion from missing usage for screen readers", () => {
  expect(usageLabel(providerReadings(provider))).toContain("Codex, 5 hours 0% left");
  expect(
    usageLabel(
      providerReadings({
        ...provider,
        auth: { status: "authenticated", label: "Studio" },
        usageLimits: { checkedAt, windows: [] },
      }),
    ),
  ).toContain("Studio, Usage unavailable");
  expect(usageLabel([])).toContain("No providers enabled.");
});

it("uses the selected custom Claude instance and rejects another instance's plans or stale data", () => {
  const custom = {
    ...provider,
    driver: ProviderDriverKind.make("claudeAgent"),
    instanceId: ProviderInstanceId.make("claude-work"),
  };
  const state: ClaudePlanState = {
    instanceId: custom.instanceId,
    ownerEnvironmentId: EnvironmentId.make("local"),
    machines: [],
    accounts: [
      { id: "a", label: "Personal", configDir: "", signInState: "signedIn" },
      {
        id: "b",
        label: "Studio",
        configDir: "/studio",
        signInState: "signedIn",
        usageLimits: {
          checkedAt,
          windows: [{ id: "week", kind: "weekly", label: "Weekly", usedPercent: 12 }],
        },
      },
    ],
    assistant: { accountId: "b", revision: 2 },
    projects: { accountId: "b", revision: 2 },
  };
  const plans = { state, selectedAccountIds: { assistant: "b", projects: "b" } };
  expect(providerReadings(custom, plans)).toMatchObject([
    { identity: "Studio", windows: [{ remaining: 88 }] },
  ]);
  expect(
    providerReadings(custom, {
      ...plans,
      state: { ...state, instanceId: ProviderInstanceId.make("claudeAgent") },
    })[0]?.windows,
  ).toEqual([]);
  expect(providerReadings(custom, { ...plans, error: "Offline" })).toMatchObject([
    { identity: "Account data out of date", windows: [] },
  ]);
  expect(
    providerReadings(custom, { ...plans, state: undefined, supported: true })[0]?.windows,
  ).toEqual([]);
});
it("fills the footer ring with the provider's tightest window", () => {
  expect(ringRemaining(providerReadings(provider))).toBe(0);
  expect(
    ringRemaining(
      providerReadings({
        ...provider,
        usageLimits: { ...limits, unavailable: { reason: "probeFailed" } },
      }),
    ),
  ).toBeUndefined();
});
