import {
  EnvironmentId,
  ProviderInstanceId,
  type ClaudePlanState,
  type ServerConfig,
  type SetClaudePlanInput,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { makeDemoServerConfig } from "../demo/demoFixtures";
import {
  activePlanAccountId,
  claudePlanMachinesLine,
  findPlanTarget,
  isPlanSplit,
  MobilePlanSelection,
  planInput,
  rolesToSwitch,
  selectedClaudeLimitAccounts,
} from "./mobileClaudePlans";

const base = makeDemoServerConfig(0);
const ownerId = base.environment.environmentId;
const accounts = ["first", "second"].map((id) => ({
  id,
  label: id,
  configDir: "",
  signInState: "signedIn" as const,
}));
const config: ServerConfig = {
  ...base,
  environment: {
    ...base.environment,
    capabilities: { ...base.environment.capabilities, claudePlanSelection: true },
  },
  settings: {
    ...base.settings,
    providers: {
      ...base.settings.providers,
      claudeAgent: { ...base.settings.providers.claudeAgent, accounts },
    },
  },
};
const state: ClaudePlanState = {
  ownerEnvironmentId: ownerId,
  instanceId: ProviderInstanceId.make("claudeAgent"),
  accounts,
  machines: [],
  projects: { revision: 3, accountId: "first" },
  assistant: { revision: 7, accountId: "first" },
};
const input = planInput(state, "projects", "second");
/** A 0.0.138 owner: one choice reported under both roles. */
const next = {
  ...state,
  projects: { revision: 8, accountId: "second" },
  assistant: { revision: 8, accountId: "second" },
};
const undo = { ...input, accountId: "first", expectedRevision: 8 };

it("hides controls for old servers and fewer than two accounts", () => {
  const target = (server: ServerConfig) => findPlanTarget(new Map([[ownerId, server]]));
  expect(target(config)?.owner).toBe(config);
  expect(target({ ...config, environment: base.environment })).toBeNull();
  expect(target({ ...config, settings: base.settings })).toBeNull();
});

it("targets the owner and never substitutes a peer for a missing or older owner", () => {
  const peerId = EnvironmentId.make("peer");
  const peer = {
    ...config,
    environment: {
      ...config.environment,
      environmentId: peerId,
      claudePlanOwnerEnvironmentId: ownerId,
    },
  };
  const configs = new Map([[peerId, peer]]);
  expect(findPlanTarget(configs)).toMatchObject({ ownerId, owner: undefined });
  configs.set(ownerId, {
    ...config,
    environment: { ...base.environment, claudePlanOwnerEnvironmentId: ownerId },
  });
  expect(findPlanTarget(configs)).toBeNull();
});

it("moves a 0.0.138 owner with one write and keeps the returned Undo", async () => {
  const selection = new MobilePlanSelection();
  const read = vi.fn(async () => state);
  await selection.refresh(read);
  const write = vi.fn(async () => ({ state: next, undo }));
  const roles = rolesToSwitch(state, "second");
  const first = selection.change("second", roles, write, read);
  expect(selection.getSnapshot().pending).toBe(true);
  const second = selection.change("second", roles, write, read);
  expect(await first).toEqual({ state: next, undo: [undo] });
  expect(await second).toBeUndefined();
  expect(write).toHaveBeenCalledExactlyOnceWith(input);
  expect(selection.getSnapshot()).toMatchObject({ pending: false, state: next });
});

/** An owner from before 0.0.138: each role answers for itself. */
function oldOwner(initial: ClaudePlanState, failAssistant?: string) {
  let current = initial;
  const write = vi.fn(async (value: SetClaudePlanInput) => {
    if (value.role === "assistant" && failAssistant) throw new Error(failAssistant);
    const previous = current[value.role];
    if (value.expectedRevision !== previous.revision) throw new Error("The choice changed.");
    current = {
      ...current,
      [value.role]: { accountId: value.accountId, revision: previous.revision + 1 },
    };
    return {
      state: current,
      undo: { ...value, accountId: previous.accountId, expectedRevision: previous.revision + 1 },
    };
  });
  return { write, read: vi.fn(async () => current), current: () => current };
}

it("moves both roles on an older owner, Projects first, and undoes both", async () => {
  const selection = new MobilePlanSelection();
  const owner = oldOwner(state);
  await selection.refresh(owner.read);
  const result = await selection.change(
    "second",
    rolesToSwitch(state, "second"),
    owner.write,
    owner.read,
  );
  expect(owner.write.mock.calls.map(([value]) => [value.role, value.expectedRevision])).toEqual([
    ["projects", 3],
    ["assistant", 7],
  ]);
  expect(owner.current()).toMatchObject({
    projects: { accountId: "second" },
    assistant: { accountId: "second" },
  });
  expect(isPlanSplit(selection.getSnapshot().state!)).toBe(false);

  await selection.undo(result!.undo, owner.write, owner.read);
  expect(owner.current()).toMatchObject({
    projects: { accountId: "first", revision: 5 },
    assistant: { accountId: "first", revision: 9 },
  });
  expect(selection.getSnapshot()).toMatchObject({ pending: false, state: owner.current() });
});

it("finishes a split on an older owner by moving only the Assistant", async () => {
  const split = { ...state, assistant: { revision: 7, accountId: "second" } };
  expect(isPlanSplit(split)).toBe(true);
  expect(activePlanAccountId(split)).toBe("first");
  expect(rolesToSwitch(split, "first")).toEqual(["assistant"]);
  expect(rolesToSwitch(split, "second")).toEqual(["projects"]);
  expect(rolesToSwitch(next, "second")).toEqual([]);
  const selection = new MobilePlanSelection();
  const owner = oldOwner(split);
  await selection.refresh(owner.read);
  await selection.change("first", rolesToSwitch(split, "first"), owner.write, owner.read);
  expect(owner.write).toHaveBeenCalledOnce();
  expect(isPlanSplit(owner.current())).toBe(false);
});

it("says which part switched when the Assistant write fails, and shows the real state", async () => {
  const selection = new MobilePlanSelection();
  const owner = oldOwner(state, "Office-1 is offline.");
  await selection.refresh(owner.read);
  await expect(
    selection.change("second", rolesToSwitch(state, "second"), owner.write, owner.read),
  ).rejects.toThrow(
    "Projects switched, but the Assistant is still on its old Claude account: Office-1 is offline. Try again to finish the switch.",
  );
  const shown = selection.getSnapshot();
  expect(shown.pending).toBe(false);
  expect(shown.state).toMatchObject({
    projects: { accountId: "second" },
    assistant: { accountId: "first" },
  });
  expect(isPlanSplit(shown.state!)).toBe(true);
});

it("keeps the displayed choice when the phone loses the owner", async () => {
  const selection = new MobilePlanSelection();
  const read = vi.fn(async () => state);
  await selection.refresh(read);
  await expect(
    selection.change(
      "second",
      ["projects"],
      async () => {
        throw new Error("The Claude plan owner is offline.");
      },
      read,
    ),
  ).rejects.toThrow("offline");
  expect(selection.getSnapshot()).toMatchObject({ pending: false, state });
  expect(read).toHaveBeenCalledTimes(1);
});

it("reloads a conflicting revision and asks for a retry", async () => {
  const selection = new MobilePlanSelection();
  const read = vi.fn(async () => state);
  await selection.refresh(read);
  read.mockResolvedValue(next);
  await expect(
    selection.change(
      "second",
      ["projects"],
      async () => {
        throw new Error("The choice changed. Refresh and try again.");
      },
      read,
    ),
  ).rejects.toThrow("Try again");
  expect(read).toHaveBeenCalledTimes(2);
  expect(selection.getSnapshot()).toMatchObject({ pending: false, state: next });
});

describe("selectedClaudeLimitAccounts", () => {
  const plans: ClaudePlanState = {
    ...state,
    accounts: [
      { ...accounts[0]!, email: "work@example.com" },
      { ...accounts[1]!, email: "me@example.com" },
    ],
  };
  const row = (key: string, driver: string, email?: string) => ({ key, driver, email });
  const rows = [
    row("claudePlan:claudeAgent:first", "claudeAgent", "work@example.com"),
    row("claudePlan:claudeAgent:second", "claudeAgent", "me@example.com"),
    row("env:claudeMe", "claudeAgent", "ME@example.com"),
    row("env:claudeWork", "claudeAgent", "work@example.com"),
    row("env:claudeNoEmail", "claudeAgent"),
    row("env:claudeOther", "claudeAgent", "other@example.com"),
    row("hub:claudeOther", "claudeAgent", "hub@example.com"),
    row("env:codex", "codex", "me@example.com"),
    row("env:codexNoEmail", "codex"),
  ];
  const keys = (state: ClaudePlanState | null, supported = true) =>
    selectedClaudeLimitAccounts(rows, { supported, state }).map((entry) => entry.key);

  it("keeps only the selected plan and reads signed in to its email", () => {
    expect(keys(plans)).toEqual([
      "claudePlan:claudeAgent:first",
      "env:claudeWork",
      "env:codex",
      "env:codexNoEmail",
    ]);
  });

  it("drops a host read with no email or with an email on no plan", () => {
    const shown = keys(plans);
    expect(shown).not.toContain("env:claudeNoEmail");
    expect(shown).not.toContain("env:claudeOther");
    expect(shown).not.toContain("hub:claudeOther");
  });

  it("drops a host login whose plan is signed out and reports no email", () => {
    const signedOut: ClaudePlanState = {
      ...plans,
      accounts: [plans.accounts[0]!, { ...accounts[1]!, signInState: "signedOut" }],
    };
    expect(keys(signedOut)).not.toContain("env:claudeMe");
    expect(keys(signedOut)).toContain("claudePlan:claudeAgent:first");
  });

  it("shows no Claude card while the plans load", () => {
    expect(keys(null)).toEqual(["env:codex", "env:codexNoEmail"]);
  });

  it("switches both ways without leaving the other account's card", () => {
    const toSecond = { ...plans, projects: { revision: 4, accountId: "second" } };
    expect(keys(toSecond)).toEqual([
      "claudePlan:claudeAgent:second",
      "env:claudeMe",
      "env:codex",
      "env:codexNoEmail",
    ]);
    const back = { ...toSecond, projects: { revision: 5, accountId: "first" } };
    expect(keys(back)).toEqual(keys(plans));
    expect(keys(back)).not.toContain("claudePlan:claudeAgent:second");
    expect(keys(back)).not.toContain("env:claudeMe");
  });

  it("changes nothing with one plan or without a plan owner", () => {
    expect(selectedClaudeLimitAccounts(rows, { supported: false, state: null })).toBe(rows);
    expect(keys({ ...plans, accounts: [plans.accounts[0]!] })).toHaveLength(rows.length);
    expect(keys(plans, false)).toHaveLength(rows.length);
  });
});

it("names only the machines still behind on a plan switch, in one line", () => {
  const machine = (id: string, status: ClaudePlanState["machines"][number]["status"]) => ({
    environmentId: EnvironmentId.make(id),
    role: "projects" as const,
    revision: 1,
    status,
    runningOnPreviousAccount: null,
  });
  const label = (id: string) => id;
  expect(claudePlanMachinesLine([machine("mini", "switched")], label)).toBeNull();
  expect(
    claudePlanMachinesLine(
      [machine("Office-1", "waiting"), { ...machine("Office-1", "waiting"), role: "assistant" }],
      label,
    ),
  ).toBe("Office-1 is still switching");
  expect(
    claudePlanMachinesLine(
      [
        machine("Office-1", "waiting"),
        machine("Office-2", "waiting"),
        machine("MacBook", "needsSignIn"),
      ],
      label,
    ),
  ).toBe("Office-1 and Office-2 are still switching, MacBook needs sign-in");
});
