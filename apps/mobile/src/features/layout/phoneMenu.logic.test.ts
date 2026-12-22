import { describe, expect, it } from "vite-plus/test";
import { phoneMenuFrame, phoneMenuWidth, isMenuDismissSwipe } from "./phoneMenu.logic";

describe("iPhone menu", () => {
  it("leaves the live canvas at 328 on the design phone and a tappable strip on smaller phones", () => {
    expect(phoneMenuWidth(402)).toBe(328);
    expect(phoneMenuWidth(430)).toBe(328);
    expect(phoneMenuWidth(320)).toBe(264);
  });
  it("clips the scroll viewport below the clock as host insets change", () => {
    for (const top of [0, 47, 59]) {
      const frame = phoneMenuFrame(328, { top, bottom: 34 });
      expect(frame.marginTop).toBe(top);
      expect(frame.marginBottom).toBe(34);
      expect(frame.overflow).toBe("hidden");
    }
  });
  it("dismisses on a deliberate left drag or a short left flick", () => {
    expect(isMenuDismissSwipe({ dx: -60, dy: 20, vx: 0 })).toBe(true);
    expect(isMenuDismissSwipe({ dx: -20, dy: 2, vx: -0.8 })).toBe(true);
  });
  it("keeps the menu open for list scrolling, right swipes and incidental movement", () => {
    expect(isMenuDismissSwipe({ dx: -60, dy: 120, vx: -1 })).toBe(false);
    expect(isMenuDismissSwipe({ dx: 60, dy: 0, vx: 1 })).toBe(false);
    expect(isMenuDismissSwipe({ dx: -16, dy: 0, vx: -0.1 })).toBe(false);
  });
});
