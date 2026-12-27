import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import indexHtml from "../index.html?raw";
import { readThemePreference } from "./hooks/useTheme";

const script = indexHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1];
if (!script) throw new Error("Missing inline appearance script");
const boot = new Function("window", "document", script);

afterEach(() => vi.unstubAllGlobals());

describe("Workbench startup appearance", () => {
  it.each([
    { storage: {}, prefersDark: true, mode: "system", dark: true },
    {
      storage: {
        "control-plane:theme-appearance-mode": "dark",
        "paired:control-plane:theme-appearance-mode": "1",
      },
      prefersDark: false,
      mode: "system",
      dark: false,
    },
    {
      storage: { "control-plane:theme-appearance-mode": "dark" },
      prefersDark: false,
      mode: "dark",
      dark: true,
    },
    {
      storage: { "control-plane:theme-appearance-mode": "mirror:dark" },
      prefersDark: false,
      mode: "system",
      dark: false,
    },
    { storage: { "t3code:theme": "dark" }, prefersDark: false, mode: "dark", dark: true },
    {
      storage: { "t3code:theme": "light", "t3code:theme-follow-system": "true" },
      prefersDark: true,
      mode: "system",
      dark: true,
    },
    {
      storage: { "t3code:theme": "ocean", "t3code:theme-appearance-mode": "light" },
      prefersDark: true,
      mode: "light",
      dark: false,
    },
    {
      storage: {
        "t3code:theme": "my-custom-theme",
        "t3code:themes:v1": "invalid JSON",
        "t3code:theme-halves:v1": '{"light":"ocean","dark":"iris"}',
      },
      prefersDark: false,
      mode: "system",
      dark: false,
    },
    {
      storage: { "t3code:theme-appearance-mode": "retired", "t3code:theme": "grove" },
      prefersDark: true,
      mode: "system",
      dark: true,
    },
  ])(
    "matches the runtime for $storage on prefersDark=$prefersDark",
    ({ storage, prefersDark, mode, dark }) => {
      const stored: Record<string, string | undefined> = storage;
      const root = { classList: { toggle: vi.fn() }, style: { backgroundColor: "" } };
      const meta = { setAttribute: vi.fn() };
      const browser = {
        localStorage: { getItem: (key: string) => stored[key] ?? null },
        matchMedia: () => ({ matches: prefersDark }),
      };
      vi.stubGlobal("window", browser);
      boot(browser, { documentElement: root, querySelectorAll: () => [meta] });
      expect(readThemePreference()).toBe(mode);
      expect(root.classList.toggle).toHaveBeenCalledWith("dark", dark);
      expect(root.style.backgroundColor).toBe(dark ? "#0d0e0f" : "#f2f2f0");
      expect(meta.setAttribute).toHaveBeenCalledWith("content", root.style.backgroundColor);
    },
  );

  it("follows the OS appearance when storage is unavailable", () => {
    const root = { classList: { toggle: vi.fn() }, style: {} };
    boot(
      {
        get localStorage() {
          throw new Error("Storage denied");
        },
        matchMedia: () => ({ matches: true }),
      },
      { documentElement: root, querySelectorAll: () => [] },
    );
    expect(root.classList.toggle).toHaveBeenCalledWith("dark", true);
  });
});
