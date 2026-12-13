import { RegistryContext } from "@effect/atom-react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { ComposerEditorProps } from "../native/T3ComposerEditor.types";
import { appAtomRegistry } from "../state/atom-registry";
import {
  clearComposerDraftContent,
  getComposerDraftSnapshot,
  setComposerDraftText,
  useComposerDraft,
} from "../state/use-composer-drafts";
import { ComposerEditor } from "./ComposerEditor";

let editor: ComposerEditorProps;
const submit = vi.fn();
const blur = vi.fn();
vi.mock("../native/T3ComposerEditor", () => ({
  ComposerEditor: (props: ComposerEditorProps) => {
    editor = props;
    return null;
  },
}));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("./ComposerContextSheet", () => ({}));
vi.mock("./AppText", () => ({}));
vi.mock("../lib/composerContextClipboard", () => ({}));
vi.mock("../state/preferences", async () => {
  const { Atom, AsyncResult } = await import("effect/unstable/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.initial()) };
});
vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
  },
  File: class {
    exists = false;
    create() {}
    write() {}
    moveSync() {}
  },
  Paths: { document: { uri: "file:///documents" } },
}));
vi.mock("../lib/attachmentUpload", () => ({}));
vi.mock("../state/assets", () => ({ assetEnvironment: {} }));

function Chat({ owner }: { owner: string }) {
  const draft = useComposerDraft(owner);
  return (
    <ComposerEditor
      autoFocus
      onSubmit={submit}
      onBlur={blur}
      draftKey={owner}
      value={draft.text}
      onChangeText={(text) => setComposerDraftText(owner, text)}
    />
  );
}

it("rejects a sent editor's late blur correction but accepts a deliberate identical resend", async () => {
  const document = Object.assign(new EventTarget(), { nodeType: 9 });
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: EventTarget });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      namespaceURI: "http://www.w3.org/1999/xhtml",
      ownerDocument: document,
    }) as unknown as HTMLElement,
  );
  const key = "env:chat";
  const render = (owner: string) =>
    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <Chat owner={owner} />
        </RegistryContext.Provider>,
      ),
    );
  try {
    await render(key);
    await act(() => editor.onChangeText("Keep goinf"));
    const sent = editor;
    expect(sent.autoFocus).toBe(true);
    sent.onFocus?.();
    sent.onSubmit?.();
    expect(submit).toHaveBeenCalledOnce();
    // A refused send doesn't consume the draft or retire the editor.
    expect(getComposerDraftSnapshot(key).text).toBe("Keep goinf");
    await act(() => {
      clearComposerDraftContent(key, { deferAttachmentCleanup: true });
      sent.onChangeText("Keep going");
      sent.onSubmit?.();
    });
    expect(editor.value).toBe("");
    expect(editor.autoFocus).toBe(false);
    expect(blur).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
    await act(() => editor.onChangeText("Keep goinf"));
    await act(() => sent.onChangeText("Keep going"));
    expect(editor.value).toBe("Keep goinf");
    const beforeSwitch = editor;
    await render("env:other");
    await act(() => beforeSwitch.onChangeText("late"));
    expect(getComposerDraftSnapshot(key).text).toBe("Keep goinf");
    expect(editor.value).toBe("");
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
