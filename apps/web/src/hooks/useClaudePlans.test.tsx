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
    providerInstances: {} as Record<string, { enabled?: boolean; config: { homePath: string } }>,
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
function Consumer({ index, surface }: { index: number; surface?: "settings" | "usage" }) {
  views[index] = useClaudePlans(undefined, instanceId, surface);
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
  const split = { ...state, assistant: { accountId: "Second", revision: 1 } };
  fixture.read.mockResolvedValue(AsyncResult.success(split));
  await mount();
  expect(fixture.write).not.toHaveBeenCalled();
  // A split from an older owner reads as its Projects choice.
  expect(views[0]!.selectedAccountId).toBe("First");
  let complete!: (result: unknown) => void;
  fixture.write.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  await act(async () => {
    void views[0]!.select("Second");
    void views[1]!.select("Second");
  });
  expect(views[1]!.pending).toBe(true);
  expect(fixture.write).toHaveBeenCalledTimes(1);
  expect(fixture.write.mock.calls[0]?.[0].change).toEqual({
    instanceId,
    role: "projects",
    accountId: "Second",
    expectedRevision: 8,
  });
  await act(async () =>
    complete(AsyncResult.success({ state: { ...changed, assistant: split.assistant }, undo })),
  );
  expect(views[0]!.state).toEqual({ ...changed, assistant: split.assistant });
  expect(fixture.notice.mock.calls[0]?.[0]).toMatchObject({
    id: "claude-plan-selection",
    kind: "info",
    title: "Now using Second",
  });
  fixture.write.mockResolvedValue(AsyncResult.success({ state: split, undo }));
  fixture.notice.mock.calls[0]?.[0].onOpen();
  expect(fixture.navigate).toHaveBeenCalledWith({
    to: "/settings/providers",
    search: { environmentId: "local", instanceId },
  });
  await act(async () => fixture.notice.mock.calls[0]?.[0].onUndo());
  expect(fixture.notice).toHaveBeenCalledTimes(1);
  expect(fixture.add).not.toHaveBeenCalled();
  expect(fixture.write.mock.calls[1]?.[0].change).toBe(undo);
  expect(views[1]!.state).toEqual(split);
});

it("reloads a conflicting revision before asking to try again", async () => {
  await mount();
  fixture.read.mockResolvedValue(AsyncResult.success(changed));
  fixture.write.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("The choice changed. Refresh and try again."))),
  );
  await act(async () => {
    await views[0]!.select("Second");
  });
  expect(views[0]!.state).toEqual(changed);
  expect(views[1]!.pending).toBe(false);
  expect(fixture.add.mock.calls[0]?.[0].title).toMatch(/try again/i);
});

it("does not contact a server without the capability", async () => {
  fixture.environment.capabilities.claudePlanSelection = false;
  await mount();
  await views[0]!.select("Second");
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
    await views[0]!.select("Second");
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
  expect(views[0]!.selectedAccountId).toBe(expected);
});
it("routes the request to a newly saved owner before reconnecting", async () => {
  fixture.settings.claudePlanOwnerEnvironmentId = "new-owner";
  await mount();
  expect(fixture.read.mock.calls[0]?.[0].environment.claudePlanOwnerEnvironmentId).toBe(
    "new-owner",
  );
});

it("switches an older owner's Assistant too, restoring Projects and rereading if that write fails", async () => {
  await mount();
  fixture.write
    // An older owner switches only the role it was sent.
    .mockResolvedValueOnce(AsyncResult.success({ state: changed, undo }))
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Conflict"))))
    .mockResolvedValueOnce(AsyncResult.success({ state, undo }));
  await act(async () => {
    await views[0]!.select("Second");
  });
  expect(fixture.write.mock.calls.map((call) => call[0].change)).toEqual([
    { instanceId, role: "projects", accountId: "Second", expectedRevision: 8 },
    { instanceId, role: "assistant", accountId: "Second", expectedRevision: 1 },
    undo,
  ]);
  expect(fixture.notice).not.toHaveBeenCalled();
  expect(views[1]!.state).toEqual(state);
  expect(views[1]!.error).toContain("Conflict");
});

it("persists a choice for both roles only after an explicit choice on an older owner", async () => {
  fixture.settings.providerInstances = { claudeAgent: { config: { homePath: "First" } } };
  const split = { ...changed, assistant: { accountId: null, revision: 0 } };
  fixture.read.mockResolvedValue(AsyncResult.success(split));
  await mount();
  expect(views[0]!.selectedAccountId).toBe("Second");
  expect(fixture.write).not.toHaveBeenCalled();
  fixture.write
    .mockResolvedValueOnce(
      AsyncResult.success({
        state: { ...split, projects: { accountId: "First", revision: 10 } },
        undo: { ...undo, expectedRevision: 10, accountId: "Second" },
      }),
    )
    .mockResolvedValueOnce(AsyncResult.success({ state, undo }));
  await act(async () => {
    await views[0]!.select("First");
  });
  expect(fixture.write.mock.calls.map((call) => call[0].change)).toEqual([
    { instanceId, role: "projects", accountId: "First", expectedRevision: 9 },
    { instanceId, role: "assistant", accountId: "First", expectedRevision: 0 },
  ]);
  expect(views[1]!.state).toEqual(state);
});

it("switches both roles with one request on a current owner, and back the other way", async () => {
  await mount();
  const both = (accountId: string, revision: number) => ({
    ...state,
    assistant: { accountId, revision },
    projects: { accountId, revision },
  });
  fixture.write.mockResolvedValueOnce(AsyncResult.success({ state: both("Second", 9), undo }));
  await act(async () => {
    await views[0]!.select("Second");
  });
  expect(fixture.write).toHaveBeenCalledTimes(1);
  expect(views[1]!.selectedAccountId).toBe("Second");
  fixture.write.mockResolvedValueOnce(AsyncResult.success({ state: both("First", 10), undo }));
  await act(async () => {
    await views[1]!.select("First");
  });
  expect(fixture.write).toHaveBeenCalledTimes(2);
  expect(fixture.write.mock.calls[1]?.[0].change).toMatchObject({
    role: "projects",
    accountId: "First",
    expectedRevision: 9,
  });
  expect(views[0]!.selectedAccountId).toBe("First");
  expect(fixture.notice.mock.calls.at(-1)?.[0]).toMatchObject({ title: "Now using First" });
});

it("clears unverified choices after failed compensation and recovers on refresh", async () => {
  await mount();
  const failure = (message: string) => AsyncResult.failure(Cause.fail(new Error(message)));
  fixture.write
    .mockResolvedValueOnce(AsyncResult.success({ state: changed, undo }))
    .mockResolvedValueOnce(failure("Write failed"))
    .mockResolvedValueOnce(failure("Rollback refused"));
  fixture.read.mockResolvedValueOnce(failure("Lost owner"));
  await act(async () => {
    await views[0]!.select("Second");
  });
  expect(views[1]!.state).toBeUndefined();
  expect(views[1]!.error).toContain("Rollback refused");
  expect(views[1]!.error).toContain("unknown");
  expect(fixture.notice).not.toHaveBeenCalled();
  await act(async () => {
    await views[1]!.refresh();
  });
  expect(views[0]!.state).toEqual(state);
  expect(views[0]!.error).toBeNull();
});

it("refreshes settled plans when another view opens and clears a stale read on recovery", async () => {
  const registry = AtomRegistry.make();
  const renderViews = (open: boolean) => (
    <RegistryContext.Provider value={registry}>
      <Consumer index={0} />
      {open && <Consumer index={1} />}
    </RegistryContext.Provider>
  );
  await act(async () => {
    renderer = create(renderViews(false));
  });
  const initial = fixture.read.mock.calls.length;
  fixture.read.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("Owner unavailable"))),
  );
  await act(async () => {
    renderer.update(renderViews(true));
  });
  expect(fixture.read.mock.calls).toHaveLength(initial + 1);
  expect(views[0]!.error).toContain("Owner unavailable");
  fixture.read.mockResolvedValue(AsyncResult.success(changed));
  await act(async () => {
    await views[0]!.refresh();
  });
  expect(views[1]!.error).toBeNull();
  expect(views[1]!.state).toEqual(changed);
});

it("keeps disabled Claude configurable in Settings and absent from usage", async () => {
  fixture.settings.providerInstances = {
    claudeAgent: { enabled: false, config: { homePath: "First" } },
  };
  fixture.read.mockResolvedValue(AsyncResult.success(changed));
  const registry = AtomRegistry.make();
  await act(async () => {
    renderer = create(
      <RegistryContext.Provider value={registry}>
        <Consumer index={0} surface="settings" />
        <Consumer index={1} surface="usage" />
      </RegistryContext.Provider>,
    );
  });
  expect(views[0]!.supported).toBe(true);
  expect(views[0]!.selectedAccountId).toBe("Second");
  expect(views[1]!.supported).toBe(false);
  expect(views[1]!.state).toBeUndefined();
  expect(fixture.write).not.toHaveBeenCalled();
  fixture.write.mockResolvedValue(AsyncResult.success({ state, undo }));
  await act(async () => {
    await views[0]!.select("First");
  });
  expect(fixture.write).toHaveBeenCalledTimes(1);
  expect(fixture.write.mock.calls[0]?.[0].change).toEqual({
    instanceId,
    role: "projects",
    accountId: "First",
    expectedRevision: 9,
  });
  expect(views[0]!.selectedAccountId).toBe("First");
  expect(views[1]!.state).toBeUndefined();
  expect(fixture.settings.providerInstances.claudeAgent?.enabled).toBe(false);
});
