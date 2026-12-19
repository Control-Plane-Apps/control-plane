import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const entityMocks = vi.hoisted(() => ({
  useThread: vi.fn(() => {
    throw new Error("useThread must not be called by background terminal drawers");
  }),
  useThreadShell: vi.fn(() => ({
    environmentId: EnvironmentId.make("env-1"),
    id: ThreadId.make("thread-bg"),
    projectId: ProjectId.make("proj-1"),
    worktreePath: "/tmp/worktree-bg",
  })),
  useProject: vi.fn(() => ({
    environmentId: EnvironmentId.make("env-1"),
    id: ProjectId.make("proj-1"),
    cwd: "/tmp/repo",
    scripts: [],
  })),
}));

const terminalDrawerPropsSpy = vi.hoisted(() => vi.fn());

vi.mock("../state/entities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/entities")>();
  return {
    ...actual,
    useThread: entityMocks.useThread,
    useThreadShell: entityMocks.useThreadShell,
    useProject: entityMocks.useProject,
  };
});

vi.mock("@pierre/diffs/worker/worker.js?worker", () => ({ default: function MockWorker() {} }));

vi.mock("./ThreadTerminalDrawer", () => ({
  default: (props: Record<string, unknown>) => {
    terminalDrawerPropsSpy(props);
    return null;
  },
}));

vi.mock("../state/terminal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/terminal")>();
  return {
    ...actual,
    useKnownTerminalSessions: () => [],
  };
});

import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { PersistentThreadTerminalDrawer, PersistentThreadTerminalPanel } from "./ChatView";

const testThreadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-bg"),
};

let renderer: ReactTestRenderer | undefined;

describe("background terminal drawers do not pin full thread details", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    entityMocks.useThread.mockClear();
    entityMocks.useThreadShell.mockClear();
    entityMocks.useProject.mockClear();
    terminalDrawerPropsSpy.mockClear();
    useTerminalUiStateStore.setState({ terminalUiStateByThreadKey: {} });
    useTerminalUiStateStore.getState().setTerminalOpen(testThreadRef, true);
  });

  afterEach(async () => {
    if (renderer) {
      await act(() => {
        renderer?.unmount();
      });
      renderer = undefined;
    }
    useTerminalUiStateStore.setState({ terminalUiStateByThreadKey: {} });
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("PersistentThreadTerminalDrawer subscribes to useThreadShell instead of useThread", async () => {
    await act(() => {
      renderer = create(
        <PersistentThreadTerminalDrawer
          threadRef={testThreadRef}
          threadId={testThreadRef.threadId}
          active={false}
          launchContext={null}
          focusRequestId={0}
          splitShortcutLabel={undefined}
          splitVerticalShortcutLabel={undefined}
          newShortcutLabel={undefined}
          closeShortcutLabel={undefined}
          keybindings={[]}
          onAddTerminalContext={() => undefined}
        />,
      );
    });

    expect(entityMocks.useThreadShell).toHaveBeenCalledWith(testThreadRef);
    expect(entityMocks.useThread).not.toHaveBeenCalled();
    expect(terminalDrawerPropsSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: "/tmp/worktree-bg",
        worktreePath: "/tmp/worktree-bg",
        visible: false,
      }),
    );
  });

  it("PersistentThreadTerminalPanel subscribes to useThreadShell instead of useThread", async () => {
    await act(() => {
      renderer = create(
        <PersistentThreadTerminalPanel
          visible={false}
          threadRef={testThreadRef}
          surface={{
            id: "terminal:surface-1",
            kind: "terminal",
            resourceId: "term-1",
            terminalIds: ["term-1"],
            activeTerminalId: "term-1",
            splitDirection: "horizontal",
          }}
          launchContext={null}
          focusRequestId={0}
          keybindings={[]}
          onAddTerminalContext={() => undefined}
          onSplitTerminal={() => undefined}
          onSplitTerminalVertical={() => undefined}
          onNewTerminal={() => undefined}
          onActiveTerminalChange={() => undefined}
          onCloseTerminal={() => undefined}
        />,
      );
    });

    expect(entityMocks.useThreadShell).toHaveBeenCalledWith(testThreadRef);
    expect(entityMocks.useThread).not.toHaveBeenCalled();
    expect(terminalDrawerPropsSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: "/tmp/worktree-bg",
        worktreePath: "/tmp/worktree-bg",
        visible: false,
      }),
    );
  });
});
