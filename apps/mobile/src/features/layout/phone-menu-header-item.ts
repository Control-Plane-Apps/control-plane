import type { NativeStackHeaderItemButton } from "@react-navigation/native-stack";

import { withNativeGlassHeaderItem } from "./native-glass-header-items";
import { PHONE_MENU_ICON_SOURCE } from "./phone-menu-icon";

// Fork-owned. The iPhone top-left menu button, one for every screen that has
// one (Assistant, Project coordinator, an agent thread with no back history),
// drawn with ChatGPT's two-bar glyph.

export function phoneMenuHeaderItem(input: {
  readonly accessibilityLabel: string;
  readonly identifier: string;
  readonly onPress: () => void;
}): NativeStackHeaderItemButton {
  return withNativeGlassHeaderItem<NativeStackHeaderItemButton>({
    type: "button",
    label: "",
    accessibilityLabel: input.accessibilityLabel,
    icon: { type: "image", source: PHONE_MENU_ICON_SOURCE, tinted: true },
    identifier: input.identifier,
    onPress: input.onPress,
  });
}
