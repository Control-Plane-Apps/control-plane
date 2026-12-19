import { EnvironmentId, type FleetResourcesSnapshot } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/unstable/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import {
  refreshFleetResources,
  selectFleetResourcesState,
  startFleetResourcesPolling,
} from "./fleetResources.ts";

const SNAPSHOT: FleetResourcesSnapshot = {
  sampledAt: 1_700_000_000_000,
  machines: [
    {
      id: "local",
      environmentId: "env-local",
      label: "Mac Mini",
      isLocal: true,
      enabled: true,
      status: "connected",
      statusDetail: null,
      resources: {
        sampledAt: 1_700_000_000_000,
        cpuUtilization: 0.25,
        cpuCount: 8,
        availableMemoryBytes: 16 * 1024 ** 3,
        totalMemoryBytes: 32 * 1024 ** 3,
        platform: "darwin",
        arch: "arm64",
        diskTotalBytes: 500_000_000_000,
        diskAvailableBytes: 250_000_000_000,
        diskUsedPercent: 50,
        diskMount: "/",
      },
      resourcesStale: false,
      lastSeenAt: "2026-01-01T00:00:00.000Z",
      runningAgents: 1,
      waitingAgents: 0,
    },
  ],
};

const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const registry of registries.splice(0)) registry.dispose();
});

describe("selectFleetResourcesState", () => {
  it("maps Initial, Success, waiting Success, and Failure with previous snapshot", () => {
    expect(selectFleetResourcesState(AsyncResult.initial())).toEqual({
      snapshot: null,
      isLoading: true,
      isRefreshing: false,
      errorMessage: null,
    });

    expect(selectFleetResourcesState(AsyncResult.success(SNAPSHOT))).toEqual({
      snapshot: SNAPSHOT,
      isLoading: false,
      isRefreshing: false,
      errorMessage: null,
    });

    expect(selectFleetResourcesState(AsyncResult.success(SNAPSHOT, { waiting: true }))).toEqual({
      snapshot: SNAPSHOT,
      isLoading: false,
      isRefreshing: true,
      errorMessage: null,
    });

    const failedWithFallback = selectFleetResourcesState(
      AsyncResult.failure(Cause.fail(new Error("timeout")), {
        previousSuccess: Option.some(AsyncResult.success(SNAPSHOT)),
      }),
    );
    expect(failedWithFallback.snapshot).toEqual(SNAPSHOT);
    expect(failedWithFallback.isLoading).toBe(false);
    expect(failedWithFallback.errorMessage).toContain("timeout");
  });
});

describe("refreshFleetResources & startFleetResourcesPolling", () => {
  function makeHarness() {
    const registry = AtomRegistry.make();
    registries.push(registry);
    const environmentId = EnvironmentId.make("env-local");
    let queryCalls = 0;
    let freshCommandCalls = 0;
    const presentation = Atom.make({
      connection: { phase: "connected" },
    } as EnvironmentPresentation | null);
    const query = Atom.make(
      Effect.promise(async () => {
        queryCalls += 1;
        return { ...SNAPSHOT, sampledAt: SNAPSHOT.sampledAt + queryCalls };
      }),
    );
    const server = {
      fleetResources: () => query,
      refreshFleetResources: {
        label: "test:refresh-fleet",
        run: async () => {
          freshCommandCalls += 1;
          return AsyncResult.success(SNAPSHOT);
        },
      },
    };
    const presentations = {
      presentationAtom: () => presentation,
    };
    return {
      registry,
      environmentId,
      presentation,
      query,
      server,
      presentations,
      getQueryCalls: () => queryCalls,
      getFreshCommandCalls: () => freshCommandCalls,
    };
  }

  it("bypasses server cache with fresh command when fresh=true, and skips it when fresh=false", async () => {
    const h = makeHarness();

    await refreshFleetResources({
      registry: h.registry,
      server: h.server,
      presentations: h.presentations,
      environmentId: h.environmentId,
      fresh: false,
    });
    expect(h.getFreshCommandCalls()).toBe(0);
    expect(h.getQueryCalls()).toBe(1);

    await refreshFleetResources({
      registry: h.registry,
      server: h.server,
      presentations: h.presentations,
      environmentId: h.environmentId,
      fresh: true,
    });
    expect(h.getFreshCommandCalls()).toBe(1);
    expect(h.getQueryCalls()).toBe(2);
  });

  it("skips refresh when disconnected", async () => {
    const h = makeHarness();
    h.registry.set(h.presentation, {
      connection: { phase: "offline" },
    } as EnvironmentPresentation);

    await refreshFleetResources({
      registry: h.registry,
      server: h.server,
      presentations: h.presentations,
      environmentId: h.environmentId,
      fresh: true,
    });
    expect(h.getFreshCommandCalls()).toBe(0);
    expect(h.getQueryCalls()).toBe(0);
  });

  it("polls only while foregrounded and connected, and stops cleanly", async () => {
    vi.useFakeTimers();
    const h = makeHarness();

    const poller = startFleetResourcesPolling({
      registry: h.registry,
      server: h.server,
      presentations: h.presentations,
      environmentId: h.environmentId,

      initialForeground: true,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(h.getQueryCalls()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.getQueryCalls()).toBe(2);

    poller.setOpen(false);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(h.getQueryCalls()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.getQueryCalls()).toBe(3);
    poller.setOpen(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.getQueryCalls()).toBe(4);
    // Backgrounding pauses periodic polls.
    poller.setForeground(false);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(h.getQueryCalls()).toBe(4);

    // Returning to foreground triggers an immediate catch-up poll.
    poller.setForeground(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.getQueryCalls()).toBe(5);

    // Stopping prevents any further polling.
    poller.stop();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(h.getQueryCalls()).toBe(5);
  });
});
