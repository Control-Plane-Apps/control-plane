import { describe, expect, it } from "vite-plus/test";
import { readDefaultMobileThemeVariables } from "./mobileTheme.test-support";

import { normalizeMobileThemeMode, themeColorWithAlpha } from "./mobileTheme";

function relativeLuminance(hex: string): number {
  const channels = hex
    .slice(1)
    .match(/.{2}/g)!
    .map((channel) => Number.parseInt(channel, 16) / 255)
    .map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(first: string, second: string): number {
  const firstLuminance = relativeLuminance(first);
  const secondLuminance = relativeLuminance(second);
  return (
    (Math.max(firstLuminance, secondLuminance) + 0.05) /
    (Math.min(firstLuminance, secondLuminance) + 0.05)
  );
}

function compositeOver(overlay: string, background: string): string {
  const overlayMatch = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(overlay)!;
  const backgroundChannels = background
    .slice(1)
    .match(/.{2}/g)!
    .map((channel) => Number.parseInt(channel, 16));
  const alpha = Number(overlayMatch[4]);
  const channels = [1, 2, 3].map((index) =>
    Math.round(Number(overlayMatch[index]) * alpha + backgroundChannels[index - 1]! * (1 - alpha)),
  );
  return `#${channels.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

describe("mobile themes", () => {
  it("uses the ChatGPT look palette as the default", () => {
    expect(readDefaultMobileThemeVariables("light")["--color-screen"]).toBe("#fcfcfc");
    expect(readDefaultMobileThemeVariables("dark")["--color-screen"]).toBe("#0d0d0d");
    expect(readDefaultMobileThemeVariables("light")["--color-primary"]).toBe("#0d0d0d");
    expect(readDefaultMobileThemeVariables("light")["--color-user-bubble"]).toBe("#f2f2f2");
    expect(readDefaultMobileThemeVariables("light")["--color-user-bubble-foreground"]).toBe(
      "#0d0d0d",
    );
  });

  it("uses System for obsolete appearance values", () => {
    expect(normalizeMobileThemeMode("grove")).toBe("system");
    expect(normalizeMobileThemeMode("dark")).toBe("dark");
  });

  it("changes native palette color opacity for fades", () => {
    expect(themeColorWithAlpha("#123456", 0)).toBe("rgba(18, 52, 86, 0)");
    expect(themeColorWithAlpha("rgba(18, 52, 86, 0.98)", 0)).toBe("rgba(18, 52, 86, 0)");
  });

  it("keeps the default user bubble readable in both appearances", () => {
    for (const appearance of ["light", "dark"] as const) {
      const variables = readDefaultMobileThemeVariables(appearance);
      const bubble = variables["--color-user-bubble"];
      expect(
        contrastRatio(variables["--color-user-bubble-foreground"], bubble),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(variables["--color-user-bubble-skill-foreground"], bubble),
      ).toBeGreaterThanOrEqual(4.5);
      expect(variables["--color-user-bubble-skill-foreground"]).not.toBe(
        variables["--color-user-bubble-foreground"],
      );
      const fenceSurface = compositeOver(variables["--color-md-user-fence-bg"], bubble);
      expect(fenceSurface).not.toBe(bubble);
      expect(
        contrastRatio(variables["--color-md-user-fence-text"], fenceSurface),
      ).toBeGreaterThanOrEqual(4.5);
      const codeSurface = compositeOver(variables["--color-md-user-code-bg"], bubble);
      expect(
        contrastRatio(variables["--color-md-user-code-text"], codeSurface),
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("flattenThemeColor", () => {
  it("composites a translucent border over its surface", async () => {
    const { flattenThemeColor } = await import("./mobileTheme");
    // `--color-border` in the dark theme, over the surface a chip sits on. Native chip drawing
    // parses opaque hex only, so this has to resolve before it crosses the bridge.
    expect(flattenThemeColor("rgba(255, 255, 255, 0.06)", "#171717")).toBe("#252525");
    expect(flattenThemeColor("rgba(0, 0, 0, 0.08)", "#ffffff")).toBe("#ebebeb");
  });

  it("leaves an already opaque colour alone", async () => {
    const { flattenThemeColor } = await import("./mobileTheme");
    expect(flattenThemeColor("#171717", "#ffffff")).toBe("#171717");
  });

  it("treats a colour with no alpha as fully opaque", async () => {
    const { flattenThemeColor } = await import("./mobileTheme");
    expect(flattenThemeColor("rgb(255, 0, 0)", "#000000")).toBe("#ff0000");
  });
});
