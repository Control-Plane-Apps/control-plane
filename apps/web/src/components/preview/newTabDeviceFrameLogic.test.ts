import { describe, expect, it } from "vite-plus/test";

import { newTabDeviceFrameWidth } from "./newTabDeviceFrameLogic";

describe("newTabDeviceFrameWidth", () => {
  it("caps the frame at the device width and the gray area, keeping proportions", () => {
    expect(newTabDeviceFrameWidth({ width: 375, height: 667 }, 20)).toBe(
      "min(375px, 100cqw, calc((100cqh - 20px) * 0.5622))",
    );
  });
});
