import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";

import { AssistantLanding } from "./AssistantLanding";

const remote = vi.hoisted(() => ({
  environmentId: "macbook",
  connection: { phase: "connected" },
  serverConfig: { settings: { defaultRuntimeMode: "approval-required" } },
}));
const launch = vi.hoisted(() => ({
  snapshotReady: false,
  hasAssistant: false,
  navigate: vi.fn(),
  ensure: vi.fn(),
}));
vi.mock("~/state/environments", () => ({
  usePrimaryEnvironment: () => null,
  useEnvironments: () => ({ environments: [remote] }),
}));
vi.mock("~/state/entities", () => {
  const empty: never[] = [];
  const projects = [
    { environmentId: "macbook", assistant: { scope: "global", coordinatorThreadId: "home" } },
  ];
  return {
    useAllEnvironmentShellsBootstrapped: () => launch.snapshotReady,
    useProjects: () => (launch.hasAssistant ? projects : empty),
  };
});
vi.mock("~/state/threads", () => ({ threadEnvironment: {} }));
vi.mock("~/state/server", () => ({ serverEnvironment: { assistantEnsure: "ensure" } }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => launch.ensure }));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => launch.navigate,
  Link: (props: { to: string; children?: ReactNode }) => <a href={props.to}>{props.children}</a>,
}));

it.each([true, false])(
  "opens the remote Assistant on launch (already exists: %s)",
  async (exists) => {
    launch.snapshotReady = false;
    launch.hasAssistant = false;
    launch.navigate.mockClear();
    launch.ensure.mockReset().mockResolvedValue({ _tag: "Success", value: { threadId: "home" } });
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<AssistantLanding />);
    });
    expect(launch.navigate).not.toHaveBeenCalled();
    expect(launch.ensure).not.toHaveBeenCalled();

    launch.hasAssistant = exists;
    launch.snapshotReady = true;
    await act(async () => view.update(<AssistantLanding />));
    expect(launch.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "macbook", threadId: "home" },
      replace: true,
    });
    if (exists) {
      expect(launch.ensure).not.toHaveBeenCalled();
    } else {
      expect(launch.ensure).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ environmentId: "macbook" }),
      );
    }
    await act(async () => view.unmount());
  },
);
