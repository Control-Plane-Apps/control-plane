import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("./phone-menu-icon", () => ({ PHONE_MENU_ICON_SOURCE: 42 }));

import { phoneMenuHeaderItem } from "./phone-menu-header-item";

describe("phoneMenuHeaderItem", () => {
  it("draws the two-bar template image, never the three-bar symbol", () => {
    const onPress = vi.fn();
    const item = phoneMenuHeaderItem({
      accessibilityLabel: "Assistant menu",
      identifier: "assistant-menu",
      onPress,
    });
    expect(item.icon).toEqual({ type: "image", source: 42, tinted: true });
    expect(item).toMatchObject({
      type: "button",
      label: "",
      accessibilityLabel: "Assistant menu",
      identifier: "assistant-menu",
      sharesBackground: true,
      variant: "plain",
    });
    item.onPress();
    expect(onPress).toHaveBeenCalledOnce();
  });
});
