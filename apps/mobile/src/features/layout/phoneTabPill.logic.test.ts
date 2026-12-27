import { describe, expect, it } from "vite-plus/test";

import {
  PHONE_TAB_GAP,
  PHONE_TAB_WIDTH,
  lastShownPhoneTab,
  phoneTabPillStart,
  phoneTabPillX,
  rememberShownPhoneTab,
} from "./phoneTabPill.logic";

describe("phoneTabPillX", () => {
  it("puts the pill under each tab", () => {
    expect(phoneTabPillX("assistant")).toBe(0);
    expect(phoneTabPillX("main")).toBe(PHONE_TAB_WIDTH + PHONE_TAB_GAP);
  });
});

describe("phoneTabPillStart", () => {
  it("starts from the tab the last bar highlighted so the pill slides over", () => {
    expect(
      phoneTabPillStart({ lastShown: "main", current: "assistant", reduceMotion: false }),
    ).toBe("main");
  });

  it("snaps with Reduce Motion on", () => {
    expect(phoneTabPillStart({ lastShown: "main", current: "assistant", reduceMotion: true })).toBe(
      "assistant",
    );
  });

  it("snaps on the first bar shown", () => {
    expect(phoneTabPillStart({ lastShown: null, current: "main", reduceMotion: false })).toBe(
      "main",
    );
  });
});

describe("rememberShownPhoneTab", () => {
  it("remembers the last highlighted tab across bars", () => {
    rememberShownPhoneTab("assistant");
    expect(lastShownPhoneTab()).toBe("assistant");
    rememberShownPhoneTab("main");
    expect(lastShownPhoneTab()).toBe("main");
  });
});
