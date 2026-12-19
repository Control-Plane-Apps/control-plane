import type { MenuAction } from "@react-native-menu/menu";
import { useRef, useState } from "react";
import { Platform, Pressable, type View } from "react-native";

import type { ComposerMediaSource } from "../lib/composerImages";
import { isIPhone } from "../lib/isIPhone";
import { AppGlyph } from "./AppSymbolGlyph";
import { ComposerPlusMenu, type ComposerPlusMenuItem } from "./ComposerPlusMenu";
import { ControlPillMenu } from "./ControlPill";

const PHOTO_ACTIONS: MenuAction[] = [{ id: "camera", title: "Camera", image: "camera" }];
const ATTACHMENT_MENU_ACTIONS: MenuAction[] = [
  { id: "photos", title: "Photos", image: "photo" },
  { id: "files", title: "Files", image: "folder" },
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
  // iPhone chats draw their own glass menu (board Compose-Plus); iPad and Android keep the system one.
  const glassMenu = isIPhone && props.chat === true;
  const buttonRef = useRef<View>(null);
  const [anchor, setAnchor] = useState<{ x: number; y: number; height: number } | null>(null);
  const openGlassMenu = () =>
    buttonRef.current?.measureInWindow((x, y, _width, height) => setAnchor({ x, y, height }));
  const select = (item: ComposerPlusMenuItem) => {
    if (item === "camera") void props.onPickMedia("camera");
    else if (item === "photos") void props.onPickMedia("library");
    else void props.onPickFiles();
  };

  const button = (
    <Pressable
      ref={buttonRef}
      accessibilityLabel={glassMenu ? "Add camera, photos or files" : "Add attachment"}
      accessibilityRole="button"
      accessibilityState={{
        disabled: props.disabled,
        expanded: glassMenu ? anchor !== null : undefined,
      }}
      // Chat composers draw a bare plus inside the composer card, without a second circle.
      className={
        props.chat
          ? "size-11 shrink-0 items-center justify-center rounded-full active:bg-subtle disabled:opacity-50"
          : "size-11 shrink-0 items-center justify-center rounded-full bg-subtle active:opacity-70 disabled:opacity-50"
      }
      disabled={props.disabled}
      onPress={
        glassMenu ? openGlassMenu : showMenu ? undefined : () => void props.onPickMedia("library")
      }
    >
      <AppGlyph name="add" size={props.chat ? 22 : 20} colorClassName="accent-icon" />
    </Pressable>
  );

  if (glassMenu) {
    return (
      <>
        {button}
        {anchor !== null && !props.disabled ? (
          <ComposerPlusMenu
            anchor={anchor}
            items={props.supportsFiles ? ["camera", "photos", "files"] : ["camera", "photos"]}
            onSelect={select}
            onClose={() => setAnchor(null)}
          />
        ) : null}
      </>
    );
  }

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
        } else if (showPhotoActions && nativeEvent.event === "camera") {
          void props.onPickMedia("camera");
        } else if (nativeEvent.event === "files") {
          void props.onPickFiles();
        }
      }}
    >
      {button}
    </ControlPillMenu>
  );
}
