import type { EnvironmentId, FleetResourcesSnapshot } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, type AtomRegistry } from "effect/unstable/reactivity";

import type { createEnvironmentPresentationAtoms } from "./presentation.ts";
import { executeAtomQuery, runAtomCommand } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

export const FLEET_RESOURCES_POLL_INTERVAL_MS = 5_000;
export const FLEET_RESOURCES_CLOSED_POLL_INTERVAL_MS = 60_000;

export interface FleetResourcesViewState {
  readonly snapshot: FleetResourcesSnapshot | null;
  readonly isLoading: boolean;
  readonly isRefreshing: boolean;
  readonly errorMessage: string | null;
}

export type FleetResourcesServerAtoms = Pick<
  ReturnType<typeof createServerEnvironmentAtoms>,
  "fleetResources" | "refreshFleetResources"
>;

export type FleetResourcesPresentationAtoms = Pick<
  ReturnType<typeof createEnvironmentPresentationAtoms>,
  "presentationAtom"
>;

/**
 * Unwrap Effect's `AsyncResult` into a flicker-free view state that retains the last
 * successful snapshot while refreshes or transient errors occur.
 */
export function selectFleetResourcesState<E>(
  result: AsyncResult.AsyncResult<FleetResourcesSnapshot, E>,
): FleetResourcesViewState {
  const snapshot = Option.getOrNull(AsyncResult.value(result));
  if (AsyncResult.isInitial(result)) {
    return {
      snapshot: null,
      isLoading: true,
      isRefreshing: false,
      errorMessage: null,
    };
  }
  if (AsyncResult.isSuccess(result)) {
    return {
      snapshot: result.value,
      isLoading: false,
      isRefreshing: result.waiting,
      errorMessage: null,
    };
  }
  return {
    snapshot,
    isLoading: false,
    isRefreshing: result.waiting,
    errorMessage: Cause.hasInterruptsOnly(result.cause) ? null : Cause.pretty(result.cause),
  };
}

/**
 * Refresh the fleet resources snapshot for one environment while it remains connected.
 * When `fresh` is true, bypasses the server's 5s cache before updating the shared query atom.
 */
export async function refreshFleetResources({
  registry,
  server,
  presentations,
  environmentId,
  fresh = false,
  signal,
}: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly server: FleetResourcesServerAtoms;
  readonly presentations: FleetResourcesPresentationAtoms;
  readonly environmentId: EnvironmentId;
  readonly fresh?: boolean;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const query = server.fleetResources({ environmentId, input: {} });
  const presentation = presentations.presentationAtom(environmentId);
  const controller = new AbortController();

  const onExternalAbort = () => controller.abort();
  if (signal?.aborted) {
    controller.abort();
  } else {
    signal?.addEventListener("abort", onExternalAbort, { once: true });
  }

  const abortWhenDisconnected = () => {
    if (registry.get(presentation)?.connection.phase !== "connected") {
      controller.abort();
    }
  };
  const unsubscribe = registry.subscribe(presentation, abortWhenDisconnected);
  abortWhenDisconnected();

  try {
    if (controller.signal.aborted) return;
    if (fresh) {
      await runAtomCommand(
        registry,
        server.refreshFleetResources,
        { environmentId, input: { fresh: true } },
        {
          label: "refresh fleet resources",
          reportFailure: false,
        },
      );
      if (controller.signal.aborted) return;
    }
    await executeAtomQuery(registry, query, {
      label: "fleet resources",
      refresh: true,
      reportFailure: false,
      signal: controller.signal,
    });
  } finally {
    unsubscribe();
    signal?.removeEventListener("abort", onExternalAbort);
  }
}

export interface FleetResourcesPoller {
  readonly refreshNow: (fresh?: boolean) => Promise<void>;
  readonly setOpen: (open: boolean) => void;
  readonly setForeground: (foreground: boolean) => void;
  readonly stop: () => void;
}

/**
 * Non-overlapping, connection-aware, foreground-aware poller for the Machines view
 * across web, desktop, and mobile.
 */
export function startFleetResourcesPolling({
  registry,
  server,
  presentations,
  environmentId,
  initialOpen = true,
  initialForeground = true,
}: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly server: FleetResourcesServerAtoms;
  readonly presentations: FleetResourcesPresentationAtoms;
  readonly environmentId: EnvironmentId;
  readonly initialOpen?: boolean;
  readonly initialForeground?: boolean;
}): FleetResourcesPoller {
  let open = initialOpen;
  const presentation = presentations.presentationAtom(environmentId);

  let stopped = false;
  let foreground = initialForeground;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  let activeController: AbortController | null = null;

  const isConnected = () => registry.get(presentation)?.connection.phase === "connected";

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const scheduleNext = () => {
    clearTimer();
    if (stopped || !foreground || !isConnected()) return;
    // @effect-diagnostics-next-line globalTimers:off
    timer = setTimeout(
      () => {
        timer = null;
        void runPoll(false);
      },
      open ? FLEET_RESOURCES_POLL_INTERVAL_MS : FLEET_RESOURCES_CLOSED_POLL_INTERVAL_MS,
    );
  };

  const runPoll = (fresh: boolean): Promise<void> => {
    if (stopped || !foreground || !isConnected()) return Promise.resolve();
    if (inFlight !== null) return inFlight;

    clearTimer();
    const controller = new AbortController();
    activeController = controller;
    const promise = refreshFleetResources({
      registry,
      server,
      presentations,
      environmentId,
      fresh,
      signal: controller.signal,
    }).finally(() => {
      if (activeController === controller) activeController = null;
      if (inFlight === promise) inFlight = null;
      scheduleNext();
    });
    inFlight = promise;
    return promise;
  };

  let wasConnected = isConnected();
  const unsubscribe = registry.subscribe(presentation, () => {
    const connected = isConnected();
    if (connected && !wasConnected && foreground && !stopped) {
      void runPoll(false);
    } else if (!connected) {
      clearTimer();
      activeController?.abort();
    }
    wasConnected = connected;
  });

  if (foreground && wasConnected) {
    if (open) void runPoll(false);
    else scheduleNext();
  }

  return {
    refreshNow: (fresh = true) => runPoll(fresh),
    setOpen: (nextOpen) => {
      if (stopped || open === nextOpen) return;
      open = nextOpen;
      if (open) void runPoll(false);
      else scheduleNext();
    },
    setForeground: (nextForeground) => {
      if (stopped || foreground === nextForeground) return;
      foreground = nextForeground;
      if (foreground) {
        if (isConnected()) {
          void runPoll(false);
        }
      } else {
        clearTimer();
        activeController?.abort();
      }
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearTimer();
      activeController?.abort();
      unsubscribe();
    },
  };
}
