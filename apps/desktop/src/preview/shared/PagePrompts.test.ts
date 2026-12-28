import * as NodeEvents from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createPagePrompts, FILE_PROMPT_MS, PROMPT_MS, type OpenPrompt } from "./PagePrompts.ts";

const setup = () => {
  const contents = Object.assign(new NodeEvents.EventEmitter(), {
    getURL: () => "https://shop.example/cart?secret=1",
  });
  const native = vi.fn();
  contents.on("-run-dialog", native);
  const opened: Array<OpenPrompt> = [];
  const closed: Array<string> = [];
  const send = vi.fn(async (method: string, _params?: object, _sessionId?: string) =>
    method === "DOM.describeNode"
      ? { node: { attributes: ["type", "file", "accept", ".pdf, image/*"] } }
      : {},
  );
  const state = { remote: true, here: false };
  const prompts = createPagePrompts({
    contents: contents as never,
    send,
    answeredRemotely: () => state.remote,
    usedHere: () => state.here,
    onOpen: (prompt) => opened.push(prompt),
    onClose: (_promptId, reason) => closed.push(reason),
  });
  prompts.start();
  const dialog = (dialogType: string) => {
    const callback = vi.fn();
    contents.emit(
      "-run-dialog",
      { dialogType, messageText: "Sure?", frame: { url: "https://shop.example/x" } },
      callback,
    );
    return callback;
  };
  const login = () => {
    const callback = vi.fn();
    const event = { preventDefault: vi.fn() };
    contents.emit(
      "login",
      event,
      { url: "https://shop.example/" },
      { realm: "Shop", isProxy: false },
      callback,
    );
    return { callback, event };
  };
  return { contents, native, opened, closed, send, state, prompts, dialog, login };
};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("questions of a watched page", () => {
  it("asks the people watching instead of the machine's own screen", async () => {
    const { prompts, opened, closed, native, dialog } = setup();
    const callback = dialog("confirm");
    expect(native).not.toHaveBeenCalled();
    expect(opened[0]).toMatchObject({
      origin: "https://shop.example",
      prompt: { kind: "dialog", style: "confirm", message: "Sure?" },
    });
    const { promptId } = opened[0]!;
    expect(await prompts.answer(promptId, { kind: "dialog", accept: true, text: null })).toBe(true);
    expect(callback).toHaveBeenCalledExactlyOnceWith(true, "");
    expect(closed).toEqual(["answered"]);
    // The second answer comes too late.
    expect(await prompts.answer(promptId, { kind: "dialog", accept: false, text: null })).toBe(
      false,
    );
    expect(callback).toHaveBeenCalledOnce();
  });

  it("leaves questions to the person at this machine while they use the page", () => {
    const { state, native, opened, dialog, login } = setup();
    state.remote = false;
    dialog("alert");
    const { event } = login();
    expect(native).toHaveBeenCalledOnce();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
  });

  it("does not take a password for the answer to another question", async () => {
    const { prompts, opened, dialog, login } = setup();
    const confirmed = dialog("confirm");
    const { callback, event } = login();
    expect(event.preventDefault).toHaveBeenCalledOnce();
    const password = { kind: "site-login", user: "made", password: "up" } as const;
    expect(await prompts.answer(opened[0]!.promptId, password)).toBe(false);
    expect(confirmed).not.toHaveBeenCalled();
    expect(await prompts.answer(opened[1]!.promptId, password)).toBe(true);
    expect(callback).toHaveBeenCalledExactlyOnceWith("made", "up");
  });

  it("cancels a question nobody answers", async () => {
    const { closed, dialog, login } = setup();
    const callback = dialog("prompt");
    const { callback: signIn } = login();
    await vi.advanceTimersByTimeAsync(PROMPT_MS - 1);
    expect(callback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(callback).toHaveBeenCalledExactlyOnceWith(false, "");
    expect(signIn).toHaveBeenCalledExactlyOnceWith();
    expect(closed).toEqual(["timed-out", "timed-out"]);
  });

  it("puts files into the field that asked, in its own frame", async () => {
    const { prompts, opened, send } = setup();
    await prompts.fileChooserOpened({ backendNodeId: 7, mode: "selectMultiple" }, "frame-session");
    expect(opened[0]).toMatchObject({
      endsInMs: FILE_PROMPT_MS,
      prompt: { kind: "files", multiple: true, accept: [".pdf", "image/*"] },
    });
    await prompts.answer(opened[0]!.promptId, { kind: "files", paths: ["/tmp/a.pdf"] });
    expect(send).toHaveBeenLastCalledWith(
      "DOM.setFileInputFiles",
      { files: ["/tmp/a.pdf"], backendNodeId: 7 },
      "frame-session",
    );
  });

  it("hands questions back to this machine when nobody watches any more", async () => {
    const { contents, prompts, native, closed, dialog } = setup();
    const open = dialog("alert");
    prompts.stop("page-changed");
    expect(open).toHaveBeenCalledExactlyOnceWith(false, "");
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).toEqual(["page-changed"]);
    dialog("alert");
    expect(native).toHaveBeenCalledOnce();
    expect(contents.listenerCount("login")).toBe(0);
  });

  it("opens no dialog here while the last viewer's button is let go", async () => {
    const { prompts, native, opened, state, dialog, login, send } = setup();
    const open = dialog("confirm");
    prompts.leave("page-changed");
    expect(open).toHaveBeenCalledExactlyOnceWith(false, "");
    const late = dialog("confirm");
    expect(late).toHaveBeenCalledExactlyOnceWith(false, "");
    expect(login().event.preventDefault).not.toHaveBeenCalled();
    await prompts.fileChooserOpened({ backendNodeId: 1 }, undefined);
    expect(send).toHaveBeenCalled();
    expect(opened).toHaveLength(1);
    expect(native).not.toHaveBeenCalled();
    // The person at this machine sat down meanwhile.
    state.here = true;
    dialog("confirm");
    expect(native).toHaveBeenCalledOnce();
    prompts.stop("page-changed");
    state.here = false;
    dialog("confirm");
    expect(native).toHaveBeenCalledTimes(2);
  });

  it("closes the questions of a page that was left", () => {
    const { prompts, dialog, login } = setup();
    const callback = dialog("confirm");
    // A sign-in belongs to the page that is being loaded.
    const { callback: signIn } = login();
    prompts.pageChanged();
    expect(callback).toHaveBeenCalledExactlyOnceWith(false, "");
    expect(signIn).not.toHaveBeenCalled();
  });
});
