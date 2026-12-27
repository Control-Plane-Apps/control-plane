import { Keyboard, Pressable, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "./AppText";
import { GlassSurface } from "./GlassSurface";
import { OverlayPortal } from "./OverlayPortal";
import { StrokeIcon } from "./StrokeIcon";
import {
  PLUS_MENU_PADDING,
  PLUS_MENU_ROW_GAP,
  PLUS_MENU_ROW_HEIGHT,
  PLUS_MENU_WIDTH,
  plusMenuFrame,
} from "./composerPlusMenuLayout";

// Fork-owned. The iPhone composer's plus menu (boards Compose-Plus and Compose-Spec):
// Camera, Photos and Files on native glass, in place of the iOS menu. Pasting a picture
// is the text box's own long-press Paste, so it has no row here.

export type ComposerPlusMenuItem = "camera" | "photos" | "files";

const LABELS: Record<ComposerPlusMenuItem, string> = {
  camera: "Camera",
  photos: "Photos",
  files: "Files",
};

// Drawn from board Compose-Plus.
const PATHS: Record<ComposerPlusMenuItem, string> = {
  camera:
    "M8.2 6.2 9.3 4.4Q9.7 3.8 10.4 3.8H13.6Q14.3 3.8 14.7 4.4L15.8 6.2H19Q21.4 6.2 21.4 8.6V17.8Q21.4 20.2 19 20.2H5Q2.6 20.2 2.6 17.8V8.6Q2.6 6.2 5 6.2ZM15.7 13a3.7 3.7 0 1 1-7.4 0 3.7 3.7 0 1 1 7.4 0Z",
  photos:
    "M5.4 4H18.6Q21.4 4 21.4 6.8V17.2Q21.4 20 18.6 20H5.4Q2.6 20 2.6 17.2V6.8Q2.6 4 5.4 4ZM18 9.2a1.9 1.9 0 1 1-3.8 0 1.9 1.9 0 1 1 3.8 0ZM2.8 15.4 6.6 11.8Q7.8 10.7 9 11.8L17.4 19.8",
  files: "M14.6 8V15.8a2.6 2.6 0 0 1-5.2 0V6.8a4.3 4.3 0 0 1 8.6 0V15.6a6 6 0 0 1-12 0V8.6",
};

export function ComposerPlusMenu(props: {
  readonly anchor: { readonly x: number; readonly y: number; readonly height: number };
  readonly items: ReadonlyArray<ComposerPlusMenuItem>;
  readonly onSelect: (item: ComposerPlusMenuItem) => void;
  readonly onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const keyboard = Keyboard.isVisible() ? (Keyboard.metrics()?.height ?? 0) : 0;
  const frame = plusMenuFrame({
    anchor: props.anchor,
    windowWidth: window.width,
    windowHeight: window.height,
    keyboardHeight: keyboard,
    safeTop: insets.top,
    safeBottom: insets.bottom,
    rowCount: props.items.length,
  });
  return (
    <OverlayPortal>
      <Pressable
        accessibilityLabel="Close menu"
        accessibilityRole="button"
        className="absolute inset-0"
        onPress={props.onClose}
      />
      <View
        accessibilityRole="menu"
        accessibilityLabel="Add"
        className="absolute shadow-[0_14px_48px] shadow-card-shadow"
        style={{ left: frame.left, top: frame.top, width: PLUS_MENU_WIDTH }}
      >
        <GlassSurface
          chrome="none"
          glassEffectStyle="regular"
          tintColor="transparent"
          fallbackClassName="border border-border"
          style={{
            borderRadius: 44,
            padding: PLUS_MENU_PADDING,
            gap: PLUS_MENU_ROW_GAP,
          }}
        >
          {props.items.map((item) => (
            <Pressable
              key={item}
              accessibilityRole="menuitem"
              accessibilityLabel={LABELS[item]}
              className="flex-row items-center gap-[17px]"
              style={({ pressed }) => ({
                height: PLUS_MENU_ROW_HEIGHT,
                opacity: pressed ? 0.6 : 1,
              })}
              onPress={() => {
                props.onClose();
                props.onSelect(item);
              }}
            >
              <View className="size-11 items-center justify-center rounded-full bg-subtle">
                <StrokeIcon
                  d={PATHS[item]}
                  size={20}
                  strokeWidth={2}
                  colorClassName="accent-foreground"
                />
              </View>
              <Text className="text-[20px] leading-[26px] text-foreground">{LABELS[item]}</Text>
            </Pressable>
          ))}
        </GlassSurface>
      </View>
    </OverlayPortal>
  );
}
