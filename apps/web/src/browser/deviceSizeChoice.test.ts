import type { PreviewViewportSetting } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  DEVICE_SIZE_GROUPS,
  DEVICE_SIZE_OFF,
  DEVICE_SIZE_RESPONSIVE,
  deviceSizeChoiceLabel,
  deviceSizeChoiceValue,
  viewportForDeviceSizeChoice,
} from "./deviceSizeChoice";

const fill: PreviewViewportSetting = { _tag: "fill" };
const responsive = (): PreviewViewportSetting => ({ _tag: "freeform", width: 640, height: 800 });

describe("DEVICE_SIZE_GROUPS", () => {
  it("offers iPhones, Android phones and iPads", () => {
    const phones = DEVICE_SIZE_GROUPS.find((group) => group.label === "Phones")!.presets;
    const tablets = DEVICE_SIZE_GROUPS.find((group) => group.label === "Tablets")!.presets;
    expect(phones.filter((p) => p.label.startsWith("iPhone")).length).toBeGreaterThanOrEqual(3);
    expect(phones.some((p) => p.label === "Pixel 7")).toBe(true);
    expect(phones.some((p) => p.label.startsWith("Samsung"))).toBe(true);
    expect(tablets.some((p) => p.label.startsWith("iPad"))).toBe(true);
  });
});

describe("deviceSizeChoiceValue", () => {
  it("maps fill, presets and freeform sizes to menu values", () => {
    expect(deviceSizeChoiceValue(fill)).toBe(DEVICE_SIZE_OFF);
    expect(
      deviceSizeChoiceValue({ _tag: "preset", presetId: "pixel-7", width: 412, height: 915 }),
    ).toBe("pixel-7");
    expect(deviceSizeChoiceValue({ _tag: "freeform", width: 500, height: 500 })).toBe(
      DEVICE_SIZE_RESPONSIVE,
    );
  });

  it("labels the current choice", () => {
    expect(deviceSizeChoiceLabel(fill)).toBe("Off");
    expect(
      deviceSizeChoiceLabel({ _tag: "preset", presetId: "iphone-se", width: 375, height: 667 }),
    ).toBe("iPhone SE");
  });
});

describe("viewportForDeviceSizeChoice", () => {
  it("opens a picked device from fill at its own size", () => {
    expect(viewportForDeviceSizeChoice("iphone-se", fill, responsive)).toEqual({
      _tag: "preset",
      presetId: "iphone-se",
      width: 375,
      height: 667,
    });
  });

  it("turns Responsive on from fill with the responsive size", () => {
    expect(viewportForDeviceSizeChoice(DEVICE_SIZE_RESPONSIVE, fill, responsive)).toEqual({
      _tag: "freeform",
      width: 640,
      height: 800,
    });
  });

  it("keeps the current size when switching a device to Responsive", () => {
    expect(
      viewportForDeviceSizeChoice(
        DEVICE_SIZE_RESPONSIVE,
        { _tag: "preset", presetId: "iphone-se", width: 375, height: 667 },
        responsive,
      ),
    ).toEqual({ _tag: "freeform", width: 375, height: 667 });
  });

  it("goes back to filling the panel", () => {
    expect(
      viewportForDeviceSizeChoice(
        DEVICE_SIZE_OFF,
        { _tag: "freeform", width: 1, height: 1 },
        responsive,
      ),
    ).toEqual(fill);
  });

  it("keeps a rotated device rotated when switching devices", () => {
    expect(
      viewportForDeviceSizeChoice(
        "pixel-7",
        { _tag: "preset", presetId: "iphone-se", width: 667, height: 375 },
        responsive,
      ),
    ).toEqual({ _tag: "preset", presetId: "pixel-7", width: 915, height: 412 });
  });

  it("does nothing when the choice is already current", () => {
    expect(viewportForDeviceSizeChoice(DEVICE_SIZE_OFF, fill, responsive)).toBeNull();
  });
});
