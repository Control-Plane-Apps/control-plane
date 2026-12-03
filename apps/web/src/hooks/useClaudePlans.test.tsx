import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProviderInstanceId, type ClaudePlanState } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, AtomRegistry } from "effect/unstable/reactivity";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useClaudePlans } from "./useClaudePlans";

const fixture = vi.hoisted(() => ({
  read: vi.fn(),
  write: vi.fn(),
  add: vi.fn(),
  notice: vi.fn(),
  navigate: vi.fn(),
  connected: true,
  settings: {
    claudePlanOwnerEnvironmentId: null as string | null,
    providers: { claudeAgent: { homePath: "legacy" } },
    providerInstances: {} as Record<string, { config: { homePath: string } }>,
  },
  environment: { environmentId: "local", capabilities: { claudePlanSelection: true } },
}));
vi.mock("../sidebarNotices", () => ({ addSidebarNotice: fixture.notice }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => fixture.navigate }));
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (cmd: { label: string }) =>
    cmd.label === "Read Claude plans" ? fixture.read : fixture.write,
}));
vi.mock("../state/entities", () => ({
  useServerConfigs: () =>
    new Map([["local", { environment: fixture.environment, settings: fixture.settings }]]),
}));
vi.mock("../state/environments", () => ({
  usePrimaryEnvironmentId: () => "local",
  useEnvironment: () => ({ connection: { phase: fixture.connected ? "connected" : "offline" } }),
}));
vi.mock("../components/ui/toast", () => ({
  toastManager: { add: fixture.add },
}));

const instanceId = ProviderInstanceId.make("claudeAgent");
const state: ClaudePlanState = {
  ownerEnvironmentId: EnvironmentId.make("local"),
  instanceId,
  accounts: ["First", "Second"].map((label) => ({
    id: label,
    label,
    configDir: label,
    signInState: "signedIn",
  })),
  assistant: { accountId: "First", revision: 1 },
  projects: { accountId: "First", revision: 8 },
  machines: [
    {
      environmentId: EnvironmentId.make("local"),
      role: "projects",
      revision: 8,
      status: "switched",
      runningOnPreviousAccount: 0,
    },
  ],
};
const changed = { ...state, projects: { accountId: "Second", revision: 9 } };
const undo = { instanceId, role: "projects", expectedRevision: 9, accountId: "First" };
let views: ReturnType<typeof useClaudePlans>[];
let renderer: ReactTestRenderer;
function Consumer({ index }: { index: number }) {
  views[index] = useClaudePlans();
  return null;
}
async function mount() {
  const registry = AtomRegistry.make();
  await act(async () => {
    renderer = create(
      <RegistryContext.Provider value={registry}>
        <Consumer index={0} />
        <Consumer index={1} />
      </RegistryContext.Provider>,
    );
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.environment.capabilities.claudePlanSelection = true;
  fixture.connected = true;
  fixture.settings.providerInstances = {};
  fixture.settings.claudePlanOwnerEnvironmentId = null;
  fixture.read.mockResolvedValue(AsyncResult.success(state));
  views = [];
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.unstubAllGlobals();
});

it("shares one pending switch across controls and sends the owner's exact Undo input", async () => {
  await mount();
  let complete!: (result: unknown) => void;
  fixture.write.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  await act(async () => {
    void views[0]!.select("projects", "Second");
    void views[1]!.select("projects", "Second");
  });
  expect(views[1]!.pending).toBe(true);
  expect(fixture.write).toHaveBeenCalledTimes(1);
  expect(fixture.write.mock.calls[0]?.[0].change).toEqual({
    instanceId,
    role: "projects",
    accountId: "Second",
    expectedRevision: 8,
  });
  await act(async () => complete(AsyncResult.success({ state: changed, undo })));
  expect(views[0]!.state).toEqual(changed);
  expect(fixture.notice.mock.calls[0]?.[0]).toMatchObject({
    id: "claude-plan-selection",
    fullText: "Projects now use Second. Assistant stays on First · 1 of 1 machine switched",
    title: "Projects now use Second",
    description: "Assistant stays on First · 1 of 1 machine switched",
  });
  fixture.write.mockResolvedValue(AsyncResult.success({ state, undo }));
  fixture.notice.mock.calls[0]?.[0].onOpen();
  expect(fixture.navigate).toHaveBeenCalledWith({
    to: "/settings/providers",
    search: { environmentId: "local", instanceId },
  });
  await act(async () => fixture.notice.mock.calls[0]?.[0].onUndo());
  expect(fixture.notice).toHaveBeenCalledTimes(1);
  expect(fixture.add).not.toHaveBeenCalled();
  expect(fixture.write.mock.calls[1]?.[0].change).toBe(undo);
  expect(views[1]!.state).toEqual(state);
});

it("reloads a conflicting revision before asking to try again", async () => {
  await mount();
  fixture.read.mockResolvedValue(AsyncResult.success(changed));
  fixture.write.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("The choice changed. Refresh and try again."))),
  );
  await act(async () => {
    await views[0]!.select("projects", "Second");
  });
  expect(views[0]!.state).toEqual(changed);
  expect(views[1]!.pending).toBe(false);
  expect(fixture.add.mock.calls[0]?.[0].title).toMatch(/try again/i);
});

it("does not contact a server without the capability", async () => {
  fixture.environment.capabilities.claudePlanSelection = false;
  await mount();
  await views[0]!.select("projects", "Second");
  expect(views[0]!.supported).toBe(false);
  expect(fixture.read).not.toHaveBeenCalled();
  expect(fixture.write).not.toHaveBeenCalled();
});

it("reports an offline owner without changing the choice", async () => {
  await mount();
  fixture.write.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("The Claude plan owner is offline."))),
  );
  await act(async () => {
    await views[0]!.select("projects", "Second");
  });
  expect(views[0]!.state).toEqual(state);
  expect(fixture.add.mock.calls[0]?.[0].title).toMatch(/offline/);
});

it.each([
  ["instance folder", { claudeAgent: { config: { homePath: "Second" } } }, "Second"],
  ["unmatched legacy folder", {}, null],
] as const)("resolves an unset selection using the %s", async (_case, instances, expected) => {
  fixture.settings.providerInstances = Object.fromEntries(Object.entries(instances));
  fixture.read.mockResolvedValue(
    AsyncResult.success({ ...state, projects: { accountId: null, revision: 0 } }),
  );
  await mount();
  expect(views[0]!.selectedAccountIds.projects).toBe(expected);
});
it("routes the request to a newly saved owner before reconnecting", async () => {
  fixture.settings.claudePlanOwnerEnvironmentId = "new-owner";
  await mount();
  expect(fixture.read.mock.calls[0]?.[0].environment.claudePlanOwnerEnvironmentId).toBe(
    "new-owner",
  );
});
