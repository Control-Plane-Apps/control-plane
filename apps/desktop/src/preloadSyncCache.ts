import type { DesktopBridge } from "@t3tools/contracts";

import * as IpcChannels from "./ipc/channels.ts";

export type DesktopAppBrandingResult = ReturnType<DesktopBridge["getAppBranding"]>;
export type DesktopLocalEnvironmentBootstrapsResult = ReturnType<
  DesktopBridge["getLocalEnvironmentBootstraps"]
>;

export interface PreloadSyncIpc {
  readonly sendSync: (channel: string) => unknown;
}

export interface PreloadSyncCacheOptions {
  readonly now?: () => number;
  readonly bootstrapsReadyTtlMs?: number;
  readonly bootstrapsPendingTtlMs?: number;
}

export const DEFAULT_BOOTSTRAPS_READY_TTL_MS = 1_000;
export const DEFAULT_BOOTSTRAPS_PENDING_TTL_MS = 250;

const isBootstrapEntryReady = (entry: DesktopLocalEnvironmentBootstrapsResult[number]): boolean =>
  entry.httpBaseUrl !== null && entry.wsBaseUrl !== null;

const cloneBootstraps = (
  entries: DesktopLocalEnvironmentBootstrapsResult,
): DesktopLocalEnvironmentBootstrapsResult => entries.map((entry) => ({ ...entry }));

export function createPreloadSyncCache(ipc: PreloadSyncIpc, options: PreloadSyncCacheOptions = {}) {
  // Electron sandboxed preloads cannot require effect/DateTime.
  // @effect-diagnostics-next-line globalDate:off
  const now = options.now ?? (() => Date.now());
  const readyTtlMs = options.bootstrapsReadyTtlMs ?? DEFAULT_BOOTSTRAPS_READY_TTL_MS;
  const pendingTtlMs = options.bootstrapsPendingTtlMs ?? DEFAULT_BOOTSTRAPS_PENDING_TTL_MS;

  let cachedAppBranding: DesktopAppBrandingResult | undefined;
  let cachedSystemLocale: string | undefined;
  let cachedLocalEnvironmentEnabled: boolean | undefined;
  let cachedBootstraps:
    | {
        readonly value: DesktopLocalEnvironmentBootstrapsResult;
        readonly expiresAt: number;
      }
    | undefined;

  return {
    getAppBranding: (): DesktopAppBrandingResult => {
      if (cachedAppBranding !== undefined) {
        return cachedAppBranding;
      }
      const result = ipc.sendSync(IpcChannels.GET_APP_BRANDING_CHANNEL);
      if (typeof result !== "object" || result === null) {
        return null;
      }
      cachedAppBranding = result as DesktopAppBrandingResult;
      return cachedAppBranding;
    },

    getSystemLocale: (): string | null => {
      if (cachedSystemLocale !== undefined) {
        return cachedSystemLocale;
      }
      const result = ipc.sendSync(IpcChannels.GET_SYSTEM_LOCALE_CHANNEL);
      if (typeof result !== "string") {
        return null;
      }
      cachedSystemLocale = result;
      return cachedSystemLocale;
    },

    getLocalEnvironmentEnabled: (): boolean => {
      if (cachedLocalEnvironmentEnabled !== undefined) {
        return cachedLocalEnvironmentEnabled;
      }
      const result = ipc.sendSync(IpcChannels.GET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL);
      const enabled = result !== false;
      if (typeof result === "boolean") {
        cachedLocalEnvironmentEnabled = enabled;
      }
      return enabled;
    },

    getLocalEnvironmentBootstraps: (): DesktopLocalEnvironmentBootstrapsResult => {
      const currentTime = now();
      if (cachedBootstraps !== undefined && currentTime < cachedBootstraps.expiresAt) {
        return cloneBootstraps(cachedBootstraps.value);
      }

      try {
        const result = ipc.sendSync(IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL);
        if (!Array.isArray(result)) {
          cachedBootstraps = {
            value: [],
            expiresAt: currentTime + pendingTtlMs,
          };
          return [];
        }
        const entries = cloneBootstraps(result as DesktopLocalEnvironmentBootstrapsResult);
        const allReady = entries.length > 0 && entries.every(isBootstrapEntryReady);
        cachedBootstraps = {
          value: entries,
          expiresAt: currentTime + (allReady ? readyTtlMs : pendingTtlMs),
        };
        return cloneBootstraps(entries);
      } catch (error) {
        cachedBootstraps = undefined;
        throw error;
      }
    },

    invalidateLocalEnvironment: (): void => {
      cachedLocalEnvironmentEnabled = undefined;
      cachedBootstraps = undefined;
    },

    invalidateBootstraps: (): void => {
      cachedBootstraps = undefined;
    },
  };
}
