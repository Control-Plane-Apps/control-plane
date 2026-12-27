import type { WorkspaceState } from "../../state/workspaceModel";

export interface WorkspaceConnectionStatusPresentation {
  readonly label: string;
  /** True while actively connecting or syncing. Otherwise render a wifi-slash icon. */
  readonly showsProgress: boolean;
}

function shouldShowWorkspaceConnectionStatus(state: WorkspaceState): boolean {
  return (
    state.networkStatus === "offline" ||
    state.connectionError !== null ||
    state.hasConnectingEnvironment ||
    (state.hasPendingShellSnapshot && !state.hasReadyEnvironment) ||
    (state.hasLoadedShellSnapshot && !state.hasReadyEnvironment)
  );
}

function workspaceConnectionStatusLabel(state: WorkspaceState): string {
  if (state.networkStatus === "offline") return "You are offline";
  // The failure's own text is transport detail ("Remote environment endpoint
  // https://... timed out after 10000ms"). The title only names what is
  // unreachable; tapping it opens the environment list, which shows the detail.
  if (state.failedEnvironments.length === 1) {
    if (state.failedEnvironments[0]!.signInEnded) {
      return `${state.failedEnvironments[0]!.environmentLabel} needs pairing again`;
    }
    return `${state.failedEnvironments[0]!.environmentLabel} unreachable`;
  }
  if (state.failedEnvironments.length > 1) {
    return `${state.failedEnvironments.length} environments unreachable`;
  }
  if (state.connectionError !== null) return "Not connected";
  if (state.connectingEnvironments.length === 1) {
    return `Reconnecting to ${state.connectingEnvironments[0]!.environmentLabel}`;
  }
  if (state.connectingEnvironments.length > 1) {
    return `Reconnecting ${state.connectingEnvironments.length} environments`;
  }
  if (state.hasPendingShellSnapshot) {
    return state.hasLoadedShellSnapshot ? "Syncing threads..." : "Loading threads...";
  }
  return "Not connected";
}

/** Header-title presentation of the connection state, or null while connected. */
export function workspaceConnectionStatusPresentation(
  state: WorkspaceState,
): WorkspaceConnectionStatusPresentation | null {
  if (!shouldShowWorkspaceConnectionStatus(state)) return null;
  return {
    label: workspaceConnectionStatusLabel(state),
    showsProgress:
      state.networkStatus !== "offline" &&
      state.connectionError === null &&
      (state.connectingEnvironments.length > 0 || state.hasPendingShellSnapshot),
  };
}

// Retrying environments carry their last error through backoff. Only blocked
// connections need attention before the foreground grace period expires.
export function shouldShowWorkspaceStatusImmediately(state: WorkspaceState): boolean {
  return (
    state.networkStatus === "offline" ||
    state.failedEnvironments.some(
      ({ connectionState }) => connectionState === "error" || connectionState === "unsupported",
    )
  );
}
