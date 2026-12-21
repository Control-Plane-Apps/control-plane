import { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { act, type PropsWithChildren, type ReactElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { Select } from "../ui/select";
import { ClaudeAccountChoice, ClaudePlansSettings } from "./ClaudePlansSettings";

const fixture = vi.hoisted(() => ({
  persist: vi.fn(),
  refresh: vi.fn(),
  settings: {
    claudePlanOwnerEnvironmentId: null,
    agentPlacement: { machines: {} },
    providerInstances: { another: { driver: "codex" } },
  },
}));
vi.mock("~/hooks/useSettings", () => ({ useEnvironmentSettings: () => fixture.settings }));
vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "remote",
        label: "Studio",
        serverConfig: { environment: { claudePlanOwnerEnvironmentId: "previous-owner" } },
      },
    ],
  }),
}));
vi.mock("~/state/server", () => ({ serverEnvironment: { updateSettings: {} } }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => fixture.persist }));
vi.mock("../assistant/AssistantHomeSection", () => ({ useAssistantHomeStatus: vi.fn() }));
vi.mock("../assistant/useAssistant", () => ({ useGlobalAssistantProject: vi.fn() }));
vi.mock("./FoldedSettingsSection", () => ({
  FoldedSettingsSection: ({ children }: PropsWithChildren) => children,
}));
vi.mock("../ui/select", () => ({
  Select: () => null,
  SelectItem: () => null,
  SelectPopup: () => null,
  SelectTrigger: () => null,
}));
vi.mock("../ui/input", () => ({ Input: "input" }));
vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: PropsWithChildren) => children,
  TooltipTrigger: ({ render }: { render: ReactElement }) => render,
  TooltipPopup: () => null,
}));
vi.mock("../ui/button", () => ({ Button: "button" }));

let renderer: ReactTestRenderer;
afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.unstubAllGlobals();
});

const environmentId = EnvironmentId.make("remote");
const instanceId = ProviderInstanceId.make("claudeAgent");
const instance = {
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  config: {
    binaryPath: "/tools/claude",
    accounts: [
      { id: "keep", label: "First", configDir: "/one" },
      { id: "remove", label: "Second", configDir: "/two" },
    ],
  },
};
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.persist.mockResolvedValue({ _tag: "Success" });
  await act(async () => {
    renderer = create(
      <ClaudePlansSettings
        environmentId={environmentId}
        environmentLabel="Studio"
        instanceId={instanceId}
        instance={instance}
        plans={{
          supported: true,
          state: undefined,
          refresh: fixture.refresh,
          pending: false,
          error: null,
          select: vi.fn(),
          selectedAccountId: null,
        }}
        readOnly={false}
      />,
    );
  });
});

it("first save persists the default owner with two unchanged accounts", async () => {
  expect(renderer.root.findByProps({ type: "submit" }).props.disabled).toBe(false);
  await act(async () => renderer.root.findByType("form").props.onSubmit({ preventDefault() {} }));
  expect(fixture.persist).toHaveBeenCalledWith({
    environmentId,
    input: { patch: { claudePlanOwnerEnvironmentId: environmentId } },
  });
});

it("edits accounts on the selected machine while preserving stable IDs and unrelated instance settings", async () => {
  expect(renderer.root.findByType(Select).props.value).toBe(environmentId);
  const inputs = () => renderer.root.findAllByType("input");
  const buttons = () => renderer.root.findAllByType("button");
  expect(renderer.root.findAllByType("table")).toHaveLength(0);
  await act(async () => inputs()[0]!.props.onChange({ target: { value: "Renamed" } }));
  await act(async () =>
    buttons()
      .find((button) => button.props["aria-label"] === "Remove Second")!
      .props.onClick(),
  );
  await act(async () =>
    buttons()
      .find((button) => button.children.includes("Add account"))!
      .props.onClick(),
  );
  await act(async () => inputs()[2]!.props.onChange({ target: { value: "Default" } }));
  await act(async () => renderer.root.findByType("form").props.onSubmit({ preventDefault() {} }));
  expect(fixture.persist).toHaveBeenCalledWith({
    environmentId,
    input: {
      patch: {
        claudePlanOwnerEnvironmentId: environmentId,
        providerInstances: {
          ...fixture.settings.providerInstances,
          [instanceId]: {
            ...instance,
            config: {
              binaryPath: "/tools/claude",
              accounts: [
                { id: "keep", label: "Renamed", configDir: "/one" },
                { id: expect.any(String), label: "Default", configDir: "" },
              ],
            },
          },
        },
      },
    },
  });
  expect(fixture.refresh).toHaveBeenCalledOnce();
});

it("keeps the deselected account in the picker and switches to it", async () => {
  const select = vi.fn();
  const weekly = { checkedAt: "2026-12-21T16:00:00Z", windows: [] };
  await act(async () => {
    renderer = create(
      <ClaudeAccountChoice
        readOnly={false}
        plans={{
          supported: true,
          pending: false,
          error: null,
          refresh: fixture.refresh,
          select,
          selectedAccountId: "hometrace",
          state: {
            instanceId,
            ownerEnvironmentId: environmentId,
            machines: [],
            accounts: [
              {
                id: "personal",
                label: "Personal",
                configDir: "",
                signInState: "signedIn",
                usageLimits: weekly,
              },
              {
                id: "hometrace",
                label: "Hometrace",
                configDir: "w",
                signInState: "signedIn",
                usageLimits: weekly,
              },
            ],
            assistant: { accountId: "hometrace", revision: 4 },
            projects: { accountId: "hometrace", revision: 4 },
          },
        }}
      />,
    );
  });
  const picker = renderer.root.findByType("select");
  expect(picker.props.value).toBe("hometrace");
  const options = picker.findAllByType("option").map((option) => ({
    value: option.props.value,
    disabled: option.props.disabled,
  }));
  expect(options).toEqual([
    { value: "personal", disabled: false },
    { value: "hometrace", disabled: false },
  ]);
  await act(async () => picker.props.onChange({ currentTarget: { value: "personal" } }));
  expect(select).toHaveBeenCalledWith("personal");
});
