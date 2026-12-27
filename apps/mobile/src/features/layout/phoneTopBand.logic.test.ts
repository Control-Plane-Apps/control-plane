import { describe, expect, it } from "vite-plus/test";

import { PHONE_TOP_BAND_TAIL, phoneTopBandLayout } from "./phoneTopBand.logic";

const BUTTON = 44;

type Stop = { readonly rgb: string; readonly alpha: number; readonly y: number };

function stopsOf(band: ReturnType<typeof phoneTopBandLayout>): Stop[] {
  const matches = band.backgroundImage.matchAll(/rgba\((\d+), (\d+), (\d+), ([\d.]+)\) ([\d.]+)%/g);
  return [...matches].map((match) => ({
    rgb: `${match[1]},${match[2]},${match[3]}`,
    alpha: Number(match[4]),
    y: (Number(match[5]) / 100) * band.height,
  }));
}

function alphaAt(stops: readonly Stop[], y: number): number {
  for (let index = 1; index < stops.length; index += 1) {
    const before = stops[index - 1]!;
    const after = stops[index]!;
    if (y <= after.y) {
      const span = after.y - before.y;
      return span === 0
        ? after.alpha
        : before.alpha + ((y - before.y) / span) * (after.alpha - before.alpha);
    }
  }
  return stops.at(-1)!.alpha;
}

// Dynamic Island (iPhone 17 Pro), notch (iPhone 13), and a sheet whose top inset is zeroed.
const DEVICES = [
  { name: "Dynamic Island", safeTop: 62, headerHeight: 62 + 44 },
  { name: "notch", safeTop: 47, headerHeight: 47 + 44 },
  { name: "sheet", safeTop: 0, headerHeight: 56 },
] as const;

describe("phoneTopBandLayout", () => {
  for (const device of DEVICES) {
    describe(device.name, () => {
      const band = phoneTopBandLayout({
        safeTop: device.safeTop,
        headerHeight: device.headerHeight,
        buttonHeight: BUTTON,
        color: "#0d0d0d",
      });
      const stops = stopsOf(band);
      const bar = device.headerHeight - device.safeTop;
      const buttonMiddle = device.safeTop + bar / 2;

      it("stays opaque over the whole status bar", () => {
        expect(band.fadeStart).toBeGreaterThanOrEqual(device.safeTop);
        expect(alphaAt(stops, device.safeTop)).toBe(1);
      });

      it("keeps the title area nearly opaque so the title stays legible", () => {
        expect(alphaAt(stops, buttonMiddle)).toBeGreaterThan(0.85);
      });

      it("is fully gone a short tail below the header buttons", () => {
        expect(band.height).toBe(buttonMiddle + BUTTON / 2 + PHONE_TOP_BAND_TAIL);
        expect(stops.at(-1)!.alpha).toBe(0);
        expect(stops.at(-1)!.y).toBeCloseTo(band.height);
      });

      it("fades monotonically with no seam", () => {
        for (let index = 1; index < stops.length; index += 1) {
          expect(stops[index]!.y).toBeGreaterThanOrEqual(stops[index - 1]!.y);
          expect(stops[index]!.alpha).toBeLessThanOrEqual(stops[index - 1]!.alpha);
          // No stop pair drops more than a fifth of the opacity: a sharp step reads as a line.
          expect(stops[index - 1]!.alpha - stops[index]!.alpha).toBeLessThan(0.2);
        }
        // Eased at both ends: the first and last fade steps are the gentlest.
        const fade = stops.slice(1);
        const drops = fade.slice(1).map((stop, index) => fade[index]!.alpha - stop.alpha);
        expect(drops[0]).toBeLessThan(Math.max(...drops) / 2);
        expect(drops.at(-1)).toBeLessThan(Math.max(...drops) / 2);
      });
    });
  }

  it("draws in the given page color for light and dark", () => {
    for (const [color, rgb] of [
      ["#fcfcfc", "252,252,252"],
      ["#0d0d0d", "13,13,13"],
      ["#f7f7f7", "247,247,247"],
    ] as const) {
      const stops = stopsOf(
        phoneTopBandLayout({ safeTop: 62, headerHeight: 106, buttonHeight: BUTTON, color }),
      );
      expect(new Set(stops.map((stop) => stop.rgb))).toEqual(new Set([rgb]));
    }
  });

  it("never treats a short header as smaller than the buttons", () => {
    const band = phoneTopBandLayout({
      safeTop: 62,
      headerHeight: 0,
      buttonHeight: BUTTON,
      color: "#0d0d0d",
    });
    expect(band.height).toBe(62 + BUTTON + PHONE_TOP_BAND_TAIL);
  });
});
