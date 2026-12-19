import type { MenuAction } from "@react-native-menu/menu";
import { Platform, Pressable } from "react-native";

import type { ComposerMediaSource } from "../lib/composerImages";
import { SymbolView } from "./AppSymbol";
import { ControlPillMenu } from "./ControlPill";

const PHOTO_ACTIONS: MenuAction[] = [
  { id: "camera", title: "Take Photo", image: "camera" },
  { id: "clipboard", title: "Paste Image", image: "doc.on.clipboard" },
];
const ATTACHMENT_MENU_ACTIONS: MenuAction[] = [
  { id: "photos", title: "Photo Library", image: "photo" },
  { id: "files", title: "Choose Files", image: "folder" },
];

export function ComposerAttachmentButton(props: {
  readonly disabled?: boolean;
  readonly supportsFiles: boolean;
  readonly chat?: boolean;
  readonly onPickMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickFiles: () => Promise<void>;
}) {
  const showPhotoActions = Platform.OS === "ios" && props.chat;
  const showMenu = showPhotoActions || props.supportsFiles;
  const button = (
    <Pressable
      accessibilityLabel="Add attachment"
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      // Chat composers draw a bare plus inside the composer card, without a second circle.
      className={
        props.chat
          ? "size-11 shrink-0 items-center justify-center rounded-full active:bg-subtle disabled:opacity-50"
          : "size-11 shrink-0 items-center justify-center rounded-full bg-subtle active:opacity-70 disabled:opacity-50"
      }
      disabled={props.disabled}
      onPress={showMenu ? undefined : () => void props.onPickMedia("library")}
    >
      <SymbolView
        name="plus"
        size={props.chat ? 22 : 20}
        weight="regular"
        tintColorClassName="accent-icon"
        type="monochrome"
      />
    </Pressable>
  );

  if (props.disabled || !showMenu) {
    return button;
  }

  return (
    <ControlPillMenu
      accessible
      accessibilityLabel="Add attachment"
      accessibilityRole="button"
      actions={
        showPhotoActions
          ? [
              ...PHOTO_ACTIONS,
              ...ATTACHMENT_MENU_ACTIONS.filter(
                (action) => props.supportsFiles || action.id !== "files",
              ),
            ]
          : ATTACHMENT_MENU_ACTIONS
      }
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "photos") {
          void props.onPickMedia("library");
        } else if (
          showPhotoActions &&
          (nativeEvent.event === "camera" || nativeEvent.event === "clipboard")
        ) {
          void props.onPickMedia(nativeEvent.event);
        } else if (nativeEvent.event === "files") {
          void props.onPickFiles();
        }
      }}
    >
      {button}
    </ControlPillMenu>
  );
}
