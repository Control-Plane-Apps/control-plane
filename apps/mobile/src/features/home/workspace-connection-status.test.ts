import { describe, expect, it } from "vite-plus/test";

import type { WorkspaceState } from "../../state/workspaceModel";
import {
  shouldShowWorkspaceStatusImmediately,
  workspaceConnectionStatusPresentation,
} from "./workspace-connection-status";

function workspaceState(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    isLoadingConnections: false,
    hasConnections: true,
    hasLoadedShellSnapshot: true,
    hasPendingCachedShell: false,
    hasPendingShellSnapshot: false,
    hasReadyEnvironment: true,
    hasConnectingEnvironment: false,
    connectingEnvironments: [],
    connectionState: "connected",
    connectionError: null,
    failedEnvironments: [],
    shellSnapshotError: null,
    latestCachedSnapshotReceivedAt: null,
    networkStatus: "online",
    ...overrides,
  };
}

describe("workspace connection status", () => {
  it("stays hidden while a ready environment is connected", () => {
    expect(workspaceConnectionStatusPresentation(workspaceState())).toBeNull();
  });

  it("surfaces offline snapshots", () => {
    const state = workspaceState({ networkStatus: "offline", hasReadyEnvironment: false });
    expect(shouldShowWorkspaceStatusImmediately(state)).toBe(true);

    expect(workspaceConnectionStatusPresentation(state)).toEqual({
      label: "You are offline",
      showsProgress: false,
    });
  });

  it("names the environment while reconnecting", () => {
    const state = workspaceState({
      hasConnectingEnvironment: true,
      hasReadyEnvironment: false,
      connectingEnvironments: [
        {
          environmentId: "environment-1" as never,
          environmentLabel: "Julius’s Mac mini",
          displayUrl: "",
          isRelayManaged: false,
          isEnabled: true,
          connectionState: "reconnecting",
          connectionError: null,
          connectionErrorTraceId: null,
        },
      ],
    });

    expect(workspaceConnectionStatusPresentation(state)).toEqual({
      label: "Reconnecting to Julius’s Mac mini",
      showsProgress: true,
    });
  });

  it("names the unreachable environment instead of showing its raw error", () => {
    const rawError =
      "Remote environment endpoint https://macbook.example.ts.net/.well-known/t3/environment timed out after 10000ms.";
    const failed = {
      environmentId: "environment-2" as never,
      environmentLabel: "MacBook Pro",
      displayUrl: "",
      isRelayManaged: false,
      isEnabled: true,
      connectionState: "reconnecting" as const,
      connectionError: rawError,
      connectionErrorTraceId: null,
    };
    const state = workspaceState({
      connectionError: rawError,
      failedEnvironments: [failed],
      hasConnectingEnvironment: true,
      connectingEnvironments: [failed],
    });

    expect(shouldShowWorkspaceStatusImmediately(state)).toBe(false);
    for (const connectionState of ["error", "unsupported"] as const) {
      expect(
        shouldShowWorkspaceStatusImmediately({
          ...state,
          failedEnvironments: [failed, { ...failed, connectionState }],
        }),
      ).toBe(true);
    }
    expect(workspaceConnectionStatusPresentation(state)).toEqual({
      label: "MacBook Pro unreachable",
      showsProgress: false,
    });
    expect(
      workspaceConnectionStatusPresentation({
        ...state,
        failedEnvironments: [failed, { ...failed, environmentLabel: "Mac mini" }],
      })?.label,
    ).toBe("2 environments unreachable");
  });

  it("keeps shell catch-up quiet while a relevant environment is connected", () => {
    const state = workspaceState({ hasPendingShellSnapshot: true });

    expect(workspaceConnectionStatusPresentation(state)).toBeNull();
  });

  it("distinguishes initial shell loading from cached catch-up", () => {
    const state = workspaceState({
      hasLoadedShellSnapshot: false,
      hasPendingShellSnapshot: true,
      hasReadyEnvironment: false,
    });

    expect(workspaceConnectionStatusPresentation(state)).toEqual({
      label: "Loading threads...",
      showsProgress: true,
    });
  });
});
