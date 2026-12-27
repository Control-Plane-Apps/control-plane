"use client";

import type {
  DesktopPreviewColorScheme,
  EnvironmentId,
  PreviewViewportSetting,
} from "@cp/contracts";
import {
  BookmarkIcon,
  Camera,
  CircleDotIcon,
  Code2,
  ExternalLink,
  Minus,
  MoonIcon,
  MoreVertical,
  PictureInPicture2,
  Plus as PlusIcon,
  RotateCcw,
  RotateCwIcon,
  SmartphoneIcon,
  StarIcon,
  Trash2,
} from "~/icons";

import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuGroup,
  MenuGroupLabel,
  MenuSeparator,
  MenuShortcut,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

import { useAtomValue } from "@effect/atom-react";

import { shortcutLabelForCommand } from "~/keybindings";
import { primaryServerKeybindingsAtom } from "~/state/server";

import {
  DEVICE_SIZE_GROUPS,
  DEVICE_SIZE_OFF,
  DEVICE_SIZE_RESPONSIVE,
  deviceSizeChoiceLabel,
  deviceSizeChoiceValue,
} from "~/browser/deviceSizeChoice";

import { previewBridge } from "./previewBridge";

const COLOR_SCHEME_OPTIONS: ReadonlyArray<{
  value: DesktopPreviewColorScheme;
  label: string;
}> = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

interface Props {
  /** Active preview tab id. Tab-targeting actions are disabled without it. */
  tabId: string | null;
  /**
   * True only after the desktop bridge has registered a `webContentsId` for
   * the active tab. Tab-targeting actions throw on the desktop side until
   * then; we disable those items so the menu doesn't fire silent no-ops.
   */
  hasWebContents: boolean;
  /** Current zoom factor as a number (1.0 = 100%). */
  zoomFactor: number;
  /** Emulated `prefers-color-scheme` for the guest page. */
  colorScheme: DesktopPreviewColorScheme;
  /** The tab's viewport: fill, or a device size that shows the device bar. */
  viewport: PreviewViewportSetting;
  /** Picks a device size: `off`, `responsive` or a preset id (see deviceSizeChoice). */
  onSelectDeviceSize: (value: string) => void;
  /** Whether the separate native always-on-top preview window is open. */
  nativePictureInPicture: boolean;
  /** Toggles the optional native always-on-top preview window. */
  onNativePictureInPicture: () => void;
  /** Environment the tab belongs to; scopes storage clearing to its partitions. */
  environmentId: EnvironmentId;
  /** Profile the tab was opened under, if the server recorded one. */
  /**
   * Required: the IPC layer reads an absent profile as "every profile", so a
   * tab whose own profile is unknown must resolve the default before it gets
   * here rather than passing the gap along.
   */
  profileId: string;
  /** Profile display name, shown so the menu says which data is being cleared. */
  profileName: string | undefined;
  /** Takes a screenshot, or starts a recording when `record` is true. */
  onCapture: (record: boolean) => void;
  captureDisabled: boolean;
  recording: boolean;
  /** Floats this tab over the chat (the in-app mini player). */
  onFloat: () => void;
  floating: boolean;
  floatDisabled: boolean;
  /** Saves the page and opens its bookmark editor. Absent when there is no page. */
  onBookmarkPage?: (() => void) | undefined;
  /** Opens the Bookmarks page. */
  onOpenBookmarks: () => void;
  /**
   * Set when the page runs on another machine. Actions that would reach this
   * machine's own browser are off, so they never clear or change the wrong one.
   */
  shared?: { readonly onHardReload: (() => void) | undefined } | undefined;
}

/**
 * Three-dot menu in the chrome row: zoom, screenshot and recording, floating,
 * device size, developer tools, reload, appearance and storage clearing. Only mounted by `PreviewView`
 * when the desktop bridge is present, so we can call it unconditionally.
 */
export function PreviewMoreMenu({
  tabId,
  hasWebContents,
  zoomFactor,
  colorScheme,
  viewport,
  onSelectDeviceSize,
  nativePictureInPicture,
  onNativePictureInPicture,
  environmentId,
  profileId,
  profileName,
  onCapture,
  captureDisabled,
  recording,
  onFloat,
  floating,
  floatDisabled,
  onBookmarkPage,
  onOpenBookmarks,
  shared,
}: Props) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  if (!previewBridge) return null;
  const previewShortcut = (command: "preview.bookmark" | "preview.bookmarks") =>
    shortcutLabelForCommand(keybindings, command, { context: { previewFocus: true } });
  const bridge = previewBridge;
  const tabDisabled = !tabId || !hasWebContents;
  const callTab = (op: (tabId: string) => Promise<void>) => () => {
    if (!tabId) return;
    void op(tabId).catch(() => undefined);
  };

  const zoomLabel = `${Math.round(zoomFactor * 100)}%`;
  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button variant="ghost" size="icon-xs" type="button" aria-label="Preview menu" />
              }
            />
          }
        >
          <MoreVertical />
        </TooltipTrigger>
        <TooltipPopup>More</TooltipPopup>
      </Tooltip>
      <MenuPopup align="end" sideOffset={6} className="min-w-56">
        <MenuItem onClick={onBookmarkPage} disabled={!onBookmarkPage}>
          <StarIcon />
          Bookmark this page
          <MenuShortcut>{previewShortcut("preview.bookmark")}</MenuShortcut>
        </MenuItem>
        <MenuItem onClick={onOpenBookmarks}>
          <BookmarkIcon />
          Bookmarks
          <MenuShortcut>{previewShortcut("preview.bookmarks")}</MenuShortcut>
        </MenuItem>
        <MenuSeparator />
        {/*
          Zoom row: label + inline control cluster. `closeOnClick=false`
          keeps the menu open while the user clicks the +/− buttons.
        */}
        <MenuItem
          closeOnClick={false}
          onClick={(event: React.MouseEvent) => event.preventDefault()}
          className="justify-between"
          disabled={tabDisabled}
        >
          {/* No icon on the board; the empty slot keeps the label in line. */}
          <span className="flex items-center gap-2">
            <span aria-hidden="true" className="-mx-0.5 size-4.5 shrink-0 sm:size-4" />
            Zoom
          </span>
          <span className="flex items-center gap-1">
            <Button
              variant="outline"
              size="icon-xs"
              type="button"
              onClick={callTab(bridge.zoomOut)}
              aria-label="Zoom out"
              disabled={tabDisabled}
            >
              <Minus />
            </Button>
            <span className="min-w-12 text-center text-xs tabular-nums text-muted-foreground">
              {zoomLabel}
            </span>
            <Button
              variant="outline"
              size="icon-xs"
              type="button"
              onClick={callTab(bridge.zoomIn)}
              aria-label="Zoom in"
              disabled={tabDisabled}
            >
              <PlusIcon />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              type="button"
              onClick={callTab(bridge.resetZoom)}
              aria-label="Reset zoom"
              className="[:hover,[data-pressed]]:bg-foreground/10"
              disabled={tabDisabled}
            >
              <RotateCcw />
            </Button>
          </span>
        </MenuItem>
        <MenuSeparator />
        <MenuItem onClick={() => onCapture(false)} disabled={captureDisabled || recording}>
          <Camera />
          Screenshot
        </MenuItem>
        <MenuItem
          onClick={() => onCapture(true)}
          disabled={(captureDisabled || shared !== undefined) && !recording}
        >
          <CircleDotIcon />
          {recording ? "Stop recording" : "Record"}
        </MenuItem>
        <MenuCheckboxItem
          variant="switch"
          checked={floating}
          onCheckedChange={onFloat}
          disabled={floatDisabled}
        >
          <SwitchLabel icon={<PictureInPicture2 />}>Float over chat</SwitchLabel>
        </MenuCheckboxItem>
        <MenuSub>
          <MenuSubTrigger disabled={!tabId}>
            <SmartphoneIcon />
            <span className="flex-1">Device size</span>
            <span className="text-xs text-muted-foreground">{deviceSizeChoiceLabel(viewport)}</span>
          </MenuSubTrigger>
          <MenuSubPopup className="max-h-[min(32rem,var(--available-height))] min-w-56 overflow-y-auto">
            <MenuRadioGroup
              value={deviceSizeChoiceValue(viewport)}
              onValueChange={(value) => onSelectDeviceSize(String(value))}
            >
              <MenuRadioItem value={DEVICE_SIZE_OFF} closeOnClick>
                Fill panel
              </MenuRadioItem>
              <MenuRadioItem value={DEVICE_SIZE_RESPONSIVE} closeOnClick>
                Responsive
              </MenuRadioItem>
              {DEVICE_SIZE_GROUPS.map((group) => (
                <MenuGroup key={group.label}>
                  <MenuSeparator />
                  <MenuGroupLabel>{group.label}</MenuGroupLabel>
                  {group.presets.map((preset) => (
                    <MenuRadioItem key={preset.id} value={preset.id} closeOnClick>
                      <span className="flex w-full items-center justify-between gap-5">
                        <span>{preset.label}</span>
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {preset.detail}
                        </span>
                      </span>
                    </MenuRadioItem>
                  ))}
                </MenuGroup>
              ))}
            </MenuRadioGroup>
          </MenuSubPopup>
        </MenuSub>
        <MenuItem onClick={callTab(bridge.openDevTools)} disabled={tabDisabled}>
          <Code2 />
          Developer tools
        </MenuItem>
        <MenuSeparator />
        <MenuItem
          onClick={shared ? shared.onHardReload : callTab(bridge.hardReload)}
          disabled={shared ? !shared.onHardReload : tabDisabled}
        >
          <RotateCwIcon />
          Hard reload
        </MenuItem>
        <MenuItem onClick={onNativePictureInPicture} disabled={tabDisabled}>
          <ExternalLink />
          {nativePictureInPicture
            ? "Close separate preview window"
            : "Open separate preview window"}
        </MenuItem>
        <MenuSub>
          <MenuSubTrigger disabled={tabDisabled}>
            <MoonIcon />
            Appearance
          </MenuSubTrigger>
          <MenuSubPopup className="min-w-32">
            <MenuRadioGroup
              value={colorScheme}
              onValueChange={(value) => {
                if (!tabId) return;
                void bridge
                  .setColorScheme(tabId, value as DesktopPreviewColorScheme)
                  .catch(() => undefined);
              }}
            >
              {COLOR_SCHEME_OPTIONS.map((option) => (
                <MenuRadioItem key={option.value} value={option.value}>
                  {option.label}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuSubPopup>
        </MenuSub>
        <MenuSeparator />
        {/*
          Grouped so the heading has a `MenuGroup` ancestor — `MenuGroupLabel`
          reads its context and throws without one. The heading also answers
          which profile the tab is in, which is otherwise invisible: it is fixed
          at open and nothing else in the chrome shows it.
        */}
        <MenuGroup>
          {/*
            The heading carries the profile so the actions below can keep
            fixed-length labels: repeating a name of up to 48 characters in
            each one drove the popup far past its width.
          */}
          {profileName ? (
            // Truncation sits on the label itself: it renders a block box, so
            // `text-overflow` on an inline child inside it never applies and a
            // long name would push the popup past its width instead.
            <MenuGroupLabel className="max-w-64 truncate">Profile: {profileName}</MenuGroupLabel>
          ) : null}
          <MenuItem
            disabled={shared !== undefined}
            onClick={() =>
              void bridge.clearCookies(environmentId, profileId).catch(() => undefined)
            }
          >
            <Trash2 />
            Clear cookies
          </MenuItem>
          <MenuItem
            disabled={shared !== undefined}
            onClick={() => void bridge.clearCache(environmentId, profileId).catch(() => undefined)}
          >
            <Trash2 />
            Clear cache
          </MenuItem>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

/** A switch row's label with the same leading icon treatment as `MenuItem`. */
function SwitchLabel({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <span className="flex items-center gap-2 [&>svg]:-mx-0.5 [&>svg]:text-muted-foreground [&>svg]:opacity-80">
      {icon}
      {children}
    </span>
  );
}
