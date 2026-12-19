import { assert, describe, it, vi } from "vite-plus/test";

import * as IpcChannels from "./ipc/channels.ts";
import {
  createPreloadSyncCache,
  DEFAULT_BOOTSTRAPS_PENDING_TTL_MS,
  DEFAULT_BOOTSTRAPS_READY_TTL_MS,
} from "./preloadSyncCache.ts";

describe("createPreloadSyncCache", () => {
  it("caches static branding, locale, and localEnvironmentEnabled across repeated calls", () => {
    const sendSync = vi.fn((channel: string) => {
      switch (channel) {
        case IpcChannels.GET_APP_BRANDING_CHANNEL:
          return {
            baseName: "Control Plane",
            stageLabel: "Alpha",
            displayName: "Control Plane",
          };
        case IpcChannels.GET_SYSTEM_LOCALE_CHANNEL:
          return "en-US";
        case IpcChannels.GET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL:
          return true;
        default:
          return undefined;
      }
    });

    const cache = createPreloadSyncCache({ sendSync });

    for (let i = 0; i < 1_000; i += 1) {
      assert.deepEqual(cache.getAppBranding(), {
        baseName: "Control Plane",
        stageLabel: "Alpha",
        displayName: "Control Plane",
      });
      assert.strictEqual(cache.getSystemLocale(), "en-US");
      assert.strictEqual(cache.getLocalEnvironmentEnabled(), true);
    }

    assert.strictEqual(sendSync.mock.calls.length, 3);
  });

  it("caches ready local environment bootstraps for the ready TTL and returns defensive copies", () => {
    let clock = 10_000;
    const sendSync = vi.fn(() => [
      {
        label: "Local",
        environmentId: "env-local",
        httpBaseUrl: "http://127.0.0.1:3773",
        wsBaseUrl: "ws://127.0.0.1:3773",
        isDefault: true,
      },
    ]);

    const cache = createPreloadSyncCache({ sendSync }, { now: () => clock });

    const first = cache.getLocalEnvironmentBootstraps();
    assert.strictEqual(first.length, 1);
    (first[0] as { label: string }).label = "Mutated";

    clock += DEFAULT_BOOTSTRAPS_READY_TTL_MS - 1;
    for (let i = 0; i < 500; i += 1) {
      const next = cache.getLocalEnvironmentBootstraps();
      assert.strictEqual(next[0]?.label, "Local");
    }
    assert.strictEqual(sendSync.mock.calls.length, 1);

    clock += 1;
    cache.getLocalEnvironmentBootstraps();
    assert.strictEqual(sendSync.mock.calls.length, 2);
  });

  it("uses the shorter pending TTL while bootstraps are empty or not ready", () => {
    let clock = 1_000;
    let ready = false;
    const sendSync = vi.fn(() =>
      ready
        ? [
            {
              label: "Local",
              environmentId: "env-local",
              httpBaseUrl: "http://127.0.0.1:3773",
              wsBaseUrl: "ws://127.0.0.1:3773",
              isDefault: true,
            },
          ]
        : [
            {
              label: "Local",
              environmentId: "env-local",
              httpBaseUrl: null,
              wsBaseUrl: null,
              isDefault: true,
            },
          ],
    );

    const cache = createPreloadSyncCache({ sendSync }, { now: () => clock });

    assert.strictEqual(cache.getLocalEnvironmentBootstraps()[0]?.httpBaseUrl, null);
    clock += DEFAULT_BOOTSTRAPS_PENDING_TTL_MS - 1;
    assert.strictEqual(cache.getLocalEnvironmentBootstraps()[0]?.httpBaseUrl, null);
    assert.strictEqual(sendSync.mock.calls.length, 1);

    ready = true;
    clock += 1;
    assert.strictEqual(
      cache.getLocalEnvironmentBootstraps()[0]?.httpBaseUrl,
      "http://127.0.0.1:3773",
    );
    assert.strictEqual(sendSync.mock.calls.length, 2);
  });

  it("invalidates cached values on environment or bootstrap mutations and never caches errors", () => {
    let clock = 5_000;
    let enabled = true;
    let failNext = false;
    const sendSync = vi.fn((channel: string) => {
      if (failNext) {
        failNext = false;
        throw new Error("ipc failed");
      }
      if (channel === IpcChannels.GET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL) {
        return enabled;
      }
      return [
        {
          label: "Local",
          environmentId: "env-local",
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
          isDefault: true,
        },
      ];
    });

    const cache = createPreloadSyncCache({ sendSync }, { now: () => clock });

    assert.strictEqual(cache.getLocalEnvironmentEnabled(), true);
    assert.strictEqual(cache.getLocalEnvironmentBootstraps().length, 1);
    assert.strictEqual(sendSync.mock.calls.length, 2);

    cache.invalidateBootstraps();
    assert.strictEqual(cache.getLocalEnvironmentBootstraps().length, 1);
    assert.strictEqual(sendSync.mock.calls.length, 3);

    enabled = false;
    cache.invalidateLocalEnvironment();
    assert.strictEqual(cache.getLocalEnvironmentEnabled(), false);
    assert.strictEqual(sendSync.mock.calls.length, 4);

    failNext = true;
    assert.throws(() => cache.getLocalEnvironmentBootstraps(), /ipc failed/);
    assert.strictEqual(cache.getLocalEnvironmentBootstraps().length, 1);
    assert.strictEqual(sendSync.mock.calls.length, 6);
  });

  it("handles undefined sync IPC results safely without poisoning the cache", () => {
    let returnValue: unknown = undefined;
    const sendSync = vi.fn(() => returnValue);
    const cache = createPreloadSyncCache({ sendSync });

    assert.strictEqual(cache.getAppBranding(), null);
    assert.strictEqual(cache.getSystemLocale(), null);
    assert.strictEqual(cache.getLocalEnvironmentEnabled(), true);
    assert.deepEqual(cache.getLocalEnvironmentBootstraps(), []);

    returnValue = "fr-FR";
    assert.strictEqual(cache.getSystemLocale(), "fr-FR");
  });
});
