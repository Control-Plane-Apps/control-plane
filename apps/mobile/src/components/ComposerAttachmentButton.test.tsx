import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { ComposerAttachmentButton } from "./ComposerAttachmentButton";

let choose: (action: string) => void;
vi.mock("react-native", () => ({ Platform: { OS: "ios" }, Pressable: () => null }));
vi.mock("./AppSymbolGlyph", () => ({ AppGlyph: () => null }));
// iPad keeps the system menu; the iPhone's own glass menu is ComposerPlusMenu.
vi.mock("../lib/isIPhone", () => ({ isIPhone: false }));
vi.mock("./ComposerPlusMenu", () => ({ ComposerPlusMenu: () => null }));
vi.mock("./ControlPill", () => ({
  ControlPillMenu: ({
    actions,
    onPressAction,
  }: {
    actions: { title: string }[];
    onPressAction: (e: { nativeEvent: { event: string } }) => void;
  }) => {
    choose = (event) => onPressAction({ nativeEvent: { event } });
    return actions.map((action) => action.title).join(", ");
  },
}));

it("offers photo actions even without file uploads and only acts on an explicit choice", () => {
  const props = { chat: true, onPickMedia: vi.fn(), onPickFiles: vi.fn() };
  expect(renderToStaticMarkup(<ComposerAttachmentButton {...props} supportsFiles={false} />)).toBe(
    "Camera, Photos",
  );
  expect(props.onPickMedia).not.toHaveBeenCalled();
  choose("camera");
  choose("photos");
  expect(props.onPickMedia.mock.calls).toEqual([["camera"], ["library"]]);
  expect(renderToStaticMarkup(<ComposerAttachmentButton {...props} supportsFiles />)).toContain(
    "Files",
  );
  choose("files");
  expect(props.onPickFiles).toHaveBeenCalledOnce();
  expect(renderToStaticMarkup(<ComposerAttachmentButton {...props} disabled supportsFiles />)).toBe(
    "",
  );
});
