import { describe, expect, it } from "vite-plus/test";

import { readDefaultMobileThemeVariables } from "./mobileTheme.test-support";
import { themeColorWithAlpha } from "./mobileTheme";
import { getMobileThemeRuntimeVariables } from "./mobileThemeVariables";

describe("mobile theme runtime variables", () => {
  it("derives the standard runtime palette from global.css", () => {
    expect(getMobileThemeRuntimeVariables("light", "ios")).toEqual(
      readDefaultMobileThemeVariables("light"),
    );
    expect(getMobileThemeRuntimeVariables("dark", "ios")).toEqual(
      readDefaultMobileThemeVariables("dark"),
    );
  });

  it.each(["light", "dark"] as const)("uses an opaque Android frame in %s", (appearance) => {
    const ios = getMobileThemeRuntimeVariables(appearance, "ios");
    const android = getMobileThemeRuntimeVariables(appearance, "android");
    expect(android).toEqual({
      ...ios,
      "--color-header": themeColorWithAlpha(ios["--color-card"], 1),
    });
    expect(android["--color-header"]).toMatch(/^rgba\(\d+, \d+, \d+, 1\)$/);
  });

  it("keeps the dark frame distinct from the rounded settings body", () => {
    const variables = getMobileThemeRuntimeVariables("dark", "android");
    expect(variables["--color-header"]).toBe("rgba(22, 23, 24, 1)");
    expect(variables["--color-header"]).not.toBe(
      themeColorWithAlpha(variables["--color-sheet-solid"], 1),
    );
  });
});
