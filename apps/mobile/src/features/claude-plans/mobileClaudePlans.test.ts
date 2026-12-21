import {
  EnvironmentId,
  ProviderInstanceId,
  type ClaudePlanState,
  type ServerConfig,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { makeDemoServerConfig } from "../demo/demoFixtures";
import {
  claudePlanMachinesLine,
  findPlanTarget,
  MobilePlanSelection,
  planInput,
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
const next = { ...state, projects: { revision: 4, accountId: "second" } };
const undo = { ...input, accountId: "first", expectedRevision: 4 };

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

it("sends only the Projects revision once and keeps the returned Undo", async () => {
  const selection = new MobilePlanSelection();
  const read = vi.fn(async () => state);
  await selection.refresh(read);
  const write = vi.fn(async () => ({ state: next, undo }));
  const first = selection.change(input, write, read);
  expect(selection.getSnapshot().pending).toBe(true);
  const second = selection.change(input, write, read);
  expect(await first).toEqual({ state: next, undo });
  expect(await second).toBeUndefined();
  expect(write).toHaveBeenCalledExactlyOnceWith({
    instanceId: state.instanceId,
    role: "projects",
    accountId: "second",
    expectedRevision: 3,
  });
  expect(selection.getSnapshot()).toMatchObject({
    pending: false,
    state: { assistant: state.assistant, projects: next.projects },
  });
});

it("keeps the displayed choice when the phone loses the owner", async () => {
  const selection = new MobilePlanSelection();
  const read = vi.fn(async () => state);
  await selection.refresh(read);
  await expect(
    selection.change(
      input,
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
  const read = vi.fn(async () => next);
  await expect(
    selection.change(
      input,
      async () => {
        throw new Error("The choice changed. Refresh and try again.");
      },
      read,
    ),
  ).rejects.toThrow("Try again");
  expect(read).toHaveBeenCalledOnce();
  expect(selection.getSnapshot()).toMatchObject({ pending: false, state: next });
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
