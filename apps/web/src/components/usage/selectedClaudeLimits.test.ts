import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ClaudePlanState,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  claudePlanLimitAccounts,
  collectLimitAccounts,
  collectLimitPools,
} from "@t3tools/shared/usageLimits";
import { expect, it } from "vite-plus/test";

import { selectedClaudeLimitAccounts } from "./providerQuota";

const checkedAt = "2026-12-21T16:00:00Z";
const weekly = (usedPercent: number) => ({
  checkedAt,
  windows: [{ id: "seven_day", kind: "weekly" as const, label: "Weekly", usedPercent }],
});
const host = (driver: string, email: string | undefined, usedPercent: number): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", ...(email ? { email } : {}) },
  checkedAt,
  models: [],
  skills: [],
  slashCommands: [],
  usageLimits: weekly(usedPercent),
});
const instanceId = ProviderInstanceId.make("claudeAgent");
const plans = (selected: string): ClaudePlanState => ({
  instanceId,
  ownerEnvironmentId: EnvironmentId.make("mini"),
  accounts: [
    {
      id: "personal",
      label: "Personal",
      configDir: "~/.claude",
      signInState: "signedIn",
      email: "me@example.com",
      usageLimits: weekly(2),
    },
    {
      id: "hometrace",
      label: "Hometrace",
      configDir: "~/.claude-work",
      signInState: "signedIn",
      email: "me@hometrace.example",
      usageLimits: weekly(98),
    },
  ],
  assistant: { accountId: selected, revision: 3 },
  projects: { accountId: selected, revision: 3 },
  machines: [],
});
// The host's own Claude CLI login is the Personal account: the leak case.
const presentations = (claudeEmail: string | undefined) =>
  new Map([
    [
      EnvironmentId.make("mini"),
      {
        entry: { target: { label: "Mac mini" } },
        serverConfig: {
          providers: [host("codex", "me@codex.example", 40), host("claudeAgent", claudeEmail, 2)],
        },
      },
    ],
  ]);

/** The Usage page pipeline: pooled reads, then only the selected Claude plan. */
function usagePage(selected: string, claudeEmail: string | undefined = "me@example.com") {
  const state = plans(selected);
  const view = { supported: true, state, selectedAccountId: selected };
  const accounts = collectLimitAccounts(
    presentations(claudeEmail),
    claudePlanLimitAccounts(state, { assistant: selected, projects: selected }),
  );
  return collectLimitPools(selectedClaudeLimitAccounts(accounts, view), Date.parse(checkedAt)).map(
    (pool) => ({
      key: pool.key,
      plan: pool.planGroup?.label ?? null,
      left: pool.windows[0]?.remainingPercent,
    }),
  );
}

it("shows only the selected plan and drops the host's default login for another account", () => {
  expect(usagePage("hometrace")).toEqual([
    { key: "codex", plan: null, left: 60 },
    { key: "claudeAgent:plan:Hometrace", plan: "Hometrace", left: 2 },
  ]);
});

it("switching both ways replaces the Claude card without a stale one", () => {
  // Personal is also the host login: the two reads are one card, not two.
  expect(usagePage("personal")).toEqual([
    { key: "codex", plan: null, left: 60 },
    { key: "claudeAgent:plan:Personal", plan: "Personal", left: 98 },
  ]);
  expect(usagePage("hometrace").filter((pool) => pool.key.startsWith("claudeAgent"))).toEqual([
    { key: "claudeAgent:plan:Hometrace", plan: "Hometrace", left: 2 },
  ]);
});

it("drops a host Claude read that reports no email", () => {
  expect(usagePage("hometrace", undefined).map((pool) => pool.key)).toEqual([
    "codex",
    "claudeAgent:plan:Hometrace",
  ]);
});

it("leaves Claude out until supported plans load, and passes through without plans", () => {
  const accounts = collectLimitAccounts(presentations("me@example.com"));
  const drivers = (list: readonly { driver: string }[]) => list.map((account) => account.driver);
  expect(
    drivers(selectedClaudeLimitAccounts(accounts, { supported: true, selectedAccountId: null })),
  ).toEqual(["codex"]);
  expect(
    drivers(selectedClaudeLimitAccounts(accounts, { supported: false, selectedAccountId: null })),
  ).toEqual(["codex", "claudeAgent"]);
  const single = { ...plans("personal"), accounts: plans("personal").accounts.slice(0, 1) };
  expect(
    drivers(
      selectedClaudeLimitAccounts(accounts, {
        supported: true,
        state: single,
        selectedAccountId: "personal",
      }),
    ),
  ).toEqual(["codex", "claudeAgent"]);
});
