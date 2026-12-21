import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ClaudePlanState,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { pickMeterProvider } from "@t3tools/shared/usageMeterPick";
import {
  enabledProviders,
  meterCandidate,
  providerReadings,
  ringLabel,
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
it("shows one Claude row for the selected account without another account's cached limits", () => {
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
  const selected = providerReadings(claude, { state, selectedAccountId: "b" });
  expect(selected).toEqual([expect.objectContaining({ identity: "Two", windows: [] })]);
  expect(selected[0]).not.toHaveProperty("role");
  // Switching the other way replaces the row; the deselected account is not listed.
  expect(providerReadings(claude, { state, selectedAccountId: "a" })).toEqual([
    expect.objectContaining({ identity: "One", windows: [expect.anything(), expect.anything()] }),
  ]);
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
  const plans = { state, selectedAccountId: "b" };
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
it("rings the most used provider's tightest window and labels it like the board", () => {
  const claude = {
    ...provider,
    driver: ProviderDriverKind.make("claudeAgent"),
    instanceId: ProviderInstanceId.make("claudeAgent"),
    usageLimits: {
      checkedAt,
      windows: [
        { id: "five_hour", kind: "session", label: "5 hours", usedPercent: 20 },
        { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 59 },
      ],
    },
  } satisfies ServerProvider;
  const candidates = [claude, provider].map((entry) => meterCandidate(providerReadings(entry)));
  const fallback = pickMeterProvider(null, candidates);
  expect(fallback).toMatchObject({ driver: "claudeAgent", remainingPct: 41, windowKind: "weekly" });
  expect(ringLabel(fallback, 2)).toBe("Usage, Claude 41% left");
  const codex = pickMeterProvider([{ provider: "codex", totalTokens: 10 }], candidates);
  expect(codex).toMatchObject({ driver: "codex", out: true, windowKind: "session" });
  expect(ringLabel(codex, 2)).toBe("Usage, Codex out");
  expect(ringLabel(null, 0)).toBe("Usage. No providers enabled.");
  expect(
    ringLabel(
      pickMeterProvider(null, [
        meterCandidate(providerReadings({ ...provider, usageLimits: undefined })),
      ]),
      1,
    ),
  ).toBe("Usage. No limits reported.");
});
it("rings the selected plan when Claude has two plans", () => {
  const claude = {
    ...provider,
    driver: ProviderDriverKind.make("claudeAgent"),
    instanceId: ProviderInstanceId.make("claudeAgent"),
  };
  const weekly = (usedPercent: number) => ({
    checkedAt,
    windows: [{ id: "week", kind: "weekly" as const, label: "Weekly", usedPercent }],
  });
  const state: ClaudePlanState = {
    instanceId: claude.instanceId,
    ownerEnvironmentId: EnvironmentId.make("local"),
    machines: [],
    accounts: [
      {
        id: "a",
        label: "Personal",
        configDir: "",
        signInState: "signedIn",
        usageLimits: weekly(90),
      },
      { id: "b", label: "Work", configDir: "b", signInState: "signedIn", usageLimits: weekly(12) },
    ],
    assistant: { accountId: "a", revision: 1 },
    projects: { accountId: "b", revision: 1 },
  };
  const readings = providerReadings(claude, { state, selectedAccountId: "b" });
  expect(pickMeterProvider(null, [meterCandidate(readings)])).toMatchObject({
    remainingPct: 88,
  });
});

it("never shows the host's default Claude login for another account in the popover", () => {
  const weekly = (usedPercent: number) => ({
    checkedAt,
    windows: [{ id: "week", kind: "weekly" as const, label: "Weekly", usedPercent }],
  });
  // The host CLI is signed in to Personal (2% used); every thread runs on Hometrace.
  const claude = {
    ...provider,
    driver: ProviderDriverKind.make("claudeAgent"),
    instanceId: ProviderInstanceId.make("claudeAgent"),
    auth: { status: "authenticated" as const, email: "me@example.com" },
    usageLimits: weekly(2),
  };
  const state: ClaudePlanState = {
    instanceId: claude.instanceId,
    ownerEnvironmentId: EnvironmentId.make("local"),
    machines: [],
    accounts: [
      {
        id: "personal",
        label: "Personal",
        configDir: "",
        signInState: "signedIn",
        usageLimits: weekly(2),
      },
      {
        id: "hometrace",
        label: "Hometrace",
        configDir: "w",
        signInState: "signedIn",
        usageLimits: weekly(98),
      },
    ],
    assistant: { accountId: "hometrace", revision: 4 },
    projects: { accountId: "hometrace", revision: 4 },
  };
  const readings = providerReadings(claude, { state, selectedAccountId: "hometrace" });
  expect(readings).toHaveLength(1);
  expect(readings[0]).toMatchObject({ identity: "Hometrace", windows: [{ remaining: 2 }] });
  expect(meterCandidate(readings).windows).toEqual(readings[0]!.windows);
  // While supported plans load, the host login is not shown in their place.
  expect(
    providerReadings(claude, { state: undefined, selectedAccountId: null, supported: true }),
  ).toEqual([expect.objectContaining({ identity: "Checking account", windows: [] })]);
});
