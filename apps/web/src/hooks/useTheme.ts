import { preferenceKey, readPreference, writePreference } from "../preferenceStorage";
import type { DesktopBridge } from "@t3tools/contracts";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import * as Schema from "effect/Schema";
import { useCallback, useEffect, useSyncExternalStore } from "react";
const ThemePreference = Schema.Literals(["system", "light", "dark"]);
export type AppearanceMode = typeof ThemePreference.Type;
type ThemeSnapshot = {
  appearanceMode: AppearanceMode;
  resolvedTheme: "light" | "dark";
};

type DesktopThemeBridge = Pick<DesktopBridge, "setTheme">;

const STORAGE_KEY = "t3code:theme-appearance-mode";
const LEGACY_MODE_KEY = "t3code:theme";
const LEGACY_FOLLOW_KEY = "t3code:theme-follow-system";
const MEDIA_QUERY = "(prefers-color-scheme: dark)";
const DEFAULT_THEME_SNAPSHOT: ThemeSnapshot = {
  appearanceMode: "system",
  resolvedTheme: "light",
};

const THEME_COLOR_META_NAME = "theme-color";
const DYNAMIC_THEME_COLOR_SELECTOR = `meta[name="${THEME_COLOR_META_NAME}"][data-dynamic-theme-color="true"]`;

export class ThemeStorageError extends Schema.TaggedError<ThemeStorageError>()(
  "ThemeStorageError",
  {
    operation: Schema.Literals(["read", "write"]),
    storageKey: Schema.String,
    theme: Schema.optional(ThemePreference),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} theme preference for ${this.storageKey}.`;
  }
}

export const isThemeStorageError = Schema.is(ThemeStorageError);

export class DesktopThemeSyncError extends Schema.TaggedError<DesktopThemeSyncError>()(
  "DesktopThemeSyncError",
  {
    theme: ThemePreference,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to sync the ${this.theme} theme to the desktop shell.`;
  }
}

export const isDesktopThemeSyncError = Schema.is(DesktopThemeSyncError);

let listeners: Array<() => void> = [];
let lastSnapshot: ThemeSnapshot | null = null;
let snapshotStale = true;
let lastDesktopTheme: "light" | "dark" | "system" | null = null;
let lastAppliedTheme: ThemeSnapshot | null = null;
let themeStorageReadFailure: ThemeStorageError | null = null;

function emitChange() {
  snapshotStale = true;
  for (const listener of listeners) listener();
}

function getSystemDark() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(MEDIA_QUERY).matches
  );
}

function isMode(value: string | null): value is AppearanceMode {
  return value === "system" || value === "light" || value === "dark";
}

export function readThemePreference(): AppearanceMode {
  if (typeof window === "undefined") return "system";
  try {
    const storage = window.localStorage;
    const current = readPreference(storage, STORAGE_KEY);
    if (isMode(current)) return current;
    if (storage.getItem(LEGACY_FOLLOW_KEY) === "true") return "system";
    const legacy = storage.getItem(LEGACY_MODE_KEY);
    return isMode(legacy) ? legacy : "system";
  } catch (cause) {
    throw new ThemeStorageError({ operation: "read", storageKey: STORAGE_KEY, cause });
  }
}

export function writeThemePreference(theme: AppearanceMode): void {
  if (typeof window === "undefined") return;
  try {
    writePreference(window.localStorage, STORAGE_KEY, theme);
    themeStorageReadFailure = null;
  } catch (cause) {
    throw new ThemeStorageError({ operation: "write", storageKey: STORAGE_KEY, theme, cause });
  }
}

function getStored(): AppearanceMode {
  if (themeStorageReadFailure !== null) {
    return DEFAULT_THEME_SNAPSHOT.appearanceMode;
  }
  try {
    return readThemePreference();
  } catch (cause) {
    const error = isThemeStorageError(cause)
      ? cause
      : new ThemeStorageError({
          operation: "read",
          storageKey: STORAGE_KEY,
          cause,
        });
    themeStorageReadFailure = error;
    console.error(error.message, {
      operation: error.operation,
      storageKey: error.storageKey,
      ...safeErrorLogAttributes(error),
    });
    return DEFAULT_THEME_SNAPSHOT.appearanceMode;
  }
}

function ensureThemeColorMetaTag(): HTMLMetaElement {
  let element = document.querySelector<HTMLMetaElement>(DYNAMIC_THEME_COLOR_SELECTOR);
  if (element) {
    return element;
  }

  element = document.createElement("meta");
  element.name = THEME_COLOR_META_NAME;
  element.setAttribute("data-dynamic-theme-color", "true");
  document.head.append(element);
  return element;
}

function normalizeThemeColor(value: string | null | undefined): string | null {
  const normalizedValue = value?.trim().toLowerCase();
  if (
    !normalizedValue ||
    normalizedValue === "transparent" ||
    normalizedValue === "rgba(0, 0, 0, 0)" ||
    normalizedValue === "rgba(0 0 0 / 0)"
  ) {
    return null;
  }

  return value?.trim() ?? null;
}

function resolveBrowserChromeSurface(): HTMLElement {
  return (
    document.querySelector<HTMLElement>("main[data-slot='sidebar-inset']") ??
    document.querySelector<HTMLElement>("[data-slot='sidebar-inner']") ??
    document.body
  );
}

export function syncBrowserChromeTheme() {
  if (typeof document === "undefined" || typeof getComputedStyle === "undefined") return;
  const surfaceColor = normalizeThemeColor(
    getComputedStyle(resolveBrowserChromeSurface()).backgroundColor,
  );
  const fallbackColor = normalizeThemeColor(getComputedStyle(document.body).backgroundColor);
  const backgroundColor = surfaceColor ?? fallbackColor;
  if (!backgroundColor) return;

  document.documentElement.style.backgroundColor = backgroundColor;
  document.body.style.backgroundColor = backgroundColor;
  // Update every theme-color meta so any element another layer added (for
  // example a media-scoped one) carries the resolved color too.
  const themeColorMetas = document.querySelectorAll<HTMLMetaElement>(
    `meta[name="${THEME_COLOR_META_NAME}"]`,
  );
  if (themeColorMetas.length === 0) {
    ensureThemeColorMetaTag().setAttribute("content", backgroundColor);
    return;
  }
  for (const element of themeColorMetas) {
    element.setAttribute("content", backgroundColor);
  }
}

function resolveTheme(mode: AppearanceMode): "light" | "dark" {
  return mode === "system" ? (getSystemDark() ? "dark" : "light") : mode;
}

function applyTheme(appearanceMode: AppearanceMode, suppressTransitions = false) {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  const resolvedTheme = resolveTheme(appearanceMode);
  syncDesktopTheme(appearanceMode);
  if (
    lastAppliedTheme?.appearanceMode === appearanceMode &&
    lastAppliedTheme.resolvedTheme === resolvedTheme
  )
    return;
  const root = document.documentElement;
  if (suppressTransitions) root.classList.add("no-transitions");
  root.classList.toggle("dark", resolvedTheme === "dark");
  lastAppliedTheme = { appearanceMode, resolvedTheme };
  syncBrowserChromeTheme();
  if (suppressTransitions) {
    void root.offsetHeight;
    requestAnimationFrame(() => root.classList.remove("no-transitions"));
  }
}

export async function syncDesktopThemePreference(
  bridge: DesktopThemeBridge,
  theme: AppearanceMode,
): Promise<void> {
  try {
    await bridge.setTheme(theme);
  } catch (cause) {
    throw new DesktopThemeSyncError({ theme, cause });
  }
}

export function syncDesktopTheme(theme: AppearanceMode) {
  if (typeof window === "undefined") return;
  const bridge = window.desktopBridge;
  if (!bridge || typeof bridge.setTheme !== "function" || lastDesktopTheme === theme) return;
  lastDesktopTheme = theme;
  void syncDesktopThemePreference(bridge, theme).catch((cause: unknown) => {
    const error = isDesktopThemeSyncError(cause)
      ? cause
      : new DesktopThemeSyncError({ theme, cause });
    console.error(error.message, { theme, ...safeErrorLogAttributes(error) });
    if (lastDesktopTheme === theme) lastDesktopTheme = null;
  });
}

if (typeof document !== "undefined" && typeof window !== "undefined") applyTheme(getStored());

function getSnapshot(): ThemeSnapshot {
  if (typeof window === "undefined") return DEFAULT_THEME_SNAPSHOT;
  if (!snapshotStale && lastSnapshot) return lastSnapshot;
  snapshotStale = false;
  const appearanceMode = getStored();
  const resolvedTheme = resolveTheme(appearanceMode);
  if (
    lastSnapshot?.appearanceMode === appearanceMode &&
    lastSnapshot.resolvedTheme === resolvedTheme
  ) {
    return lastSnapshot;
  }
  lastSnapshot = { appearanceMode, resolvedTheme };
  return lastSnapshot;
}

function getServerSnapshot() {
  return DEFAULT_THEME_SNAPSHOT;
}

function handleSystemAppearanceChange() {
  if (getStored() === "system") {
    applyTheme("system", true);
    emitChange();
  }
}

function handleStorageChange({ key }: StorageEvent) {
  if (
    key !== null &&
    key !== STORAGE_KEY &&
    key !== preferenceKey(STORAGE_KEY) &&
    key !== LEGACY_MODE_KEY &&
    key !== LEGACY_FOLLOW_KEY
  )
    return;
  themeStorageReadFailure = null;
  applyTheme(getStored(), true);
  emitChange();
}

let removeWindowListeners: (() => void) | null = null;

function subscribe(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  listeners.push(listener);

  // The system-preference and cross-tab listeners are shared by all
  // subscribers; each event applies the theme once and notifies everyone.
  if (!removeWindowListeners) {
    const mq = typeof window.matchMedia === "function" ? window.matchMedia(MEDIA_QUERY) : null;
    mq?.addEventListener("change", handleSystemAppearanceChange);
    window.addEventListener("storage", handleStorageChange);
    removeWindowListeners = () => {
      mq?.removeEventListener("change", handleSystemAppearanceChange);
      window.removeEventListener("storage", handleStorageChange);
    };
  }

  return () => {
    listeners = listeners.filter((l) => l !== listener);
    if (listeners.length === 0) {
      removeWindowListeners?.();
      removeWindowListeners = null;
    }
  };
}

export function useTheme() {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const setAppearanceMode = useCallback((mode: AppearanceMode): boolean => {
    if (typeof window === "undefined") return false;
    try {
      writeThemePreference(mode);
    } catch (cause) {
      const error = isThemeStorageError(cause)
        ? cause
        : new ThemeStorageError({
            operation: "write",
            storageKey: STORAGE_KEY,
            theme: mode,
            cause,
          });
      console.error(error.message, {
        operation: error.operation,
        storageKey: error.storageKey,
        ...safeErrorLogAttributes(error),
      });
      return false;
    }
    applyTheme(mode, true);
    emitChange();
    return true;
  }, []);

  useEffect(() => {
    applyTheme(snapshot.appearanceMode);
  }, [snapshot.appearanceMode]);

  return { ...snapshot, setAppearanceMode } as const;
}
