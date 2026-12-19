import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { ComposerAttachmentButton } from "./ComposerAttachmentButton";

let choose: (action: string) => void;
vi.mock("react-native", () => ({ Platform: { OS: "ios" }, Pressable: () => null }));
vi.mock("./AppSymbolGlyph", () => ({ AppGlyph: () => null }));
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
    "Take Photo, Paste Image, Photo Library",
  );
  expect(props.onPickMedia).not.toHaveBeenCalled();
  choose("camera");
  choose("clipboard");
  choose("photos");
  expect(props.onPickMedia.mock.calls).toEqual([["camera"], ["clipboard"], ["library"]]);
  expect(renderToStaticMarkup(<ComposerAttachmentButton {...props} supportsFiles />)).toContain(
    "Choose Files",
  );
  choose("files");
  expect(props.onPickFiles).toHaveBeenCalledOnce();
  expect(renderToStaticMarkup(<ComposerAttachmentButton {...props} disabled supportsFiles />)).toBe(
    "",
  );
});
