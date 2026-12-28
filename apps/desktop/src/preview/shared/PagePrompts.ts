// @effect-diagnostics globalTimers:off -- Listener driven: a question is asked and answered from Electron events.
import * as NodeCrypto from "node:crypto";

import type { Send } from "./RemoteInput.ts";

/** Page dialogs and site passwords. */
export const PROMPT_MS = 60_000;
export const FILE_PROMPT_MS = 600_000;
export const MAX_FILES = 10;

export type PagePrompt =
  | {
      readonly kind: "dialog";
      readonly style: "alert" | "confirm" | "prompt";
      readonly message: string;
      readonly defaultText: string;
    }
  | { readonly kind: "site-login"; readonly realm: string; readonly proxy: boolean }
  | { readonly kind: "files"; readonly multiple: boolean; readonly accept: ReadonlyArray<string> };

export type PagePromptAnswer =
  | { readonly kind: "dialog"; readonly accept: boolean; readonly text: string | null }
  | { readonly kind: "site-login"; readonly user: string; readonly password: string }
  | { readonly kind: "files"; readonly paths: ReadonlyArray<string> }
  | { readonly kind: "cancel" };

export type PromptCloseReason = "answered" | "timed-out" | "page-changed" | "tab-closed";

export interface OpenPrompt {
  readonly promptId: string;
  readonly origin: string;
  readonly endsInMs: number;
  readonly prompt: PagePrompt;
}

export interface PagePromptsOptions {
  readonly contents: Electron.WebContents;
  readonly send: Send;
  /** False when the person at this machine is the one using the page. */
  readonly answeredRemotely: () => boolean;
  /** True while the person at this machine uses the page, watched or not. */
  readonly usedHere: () => boolean;
  readonly onOpen: (prompt: OpenPrompt) => void;
  readonly onClose: (promptId: string, reason: PromptCloseReason) => void;
}

/** Electron's own events for page dialogs. Not public, so their absence is fine. */
const RUN_DIALOG = "-run-dialog";
const CANCEL_DIALOGS = "-cancel-dialogs";
type AnyListener = (...args: Array<unknown>) => void;
interface PrivateEvents {
  listeners: (event: string) => Array<AnyListener>;
  on: (event: string, listener: AnyListener) => void;
  off: (event: string, listener: AnyListener) => void;
}

const originOf = (url: string) => {
  try {
    const { origin } = new URL(url);
    return origin === "null" ? "" : origin;
  } catch {
    return "";
  }
};

/**
 * Sends the questions a page asks to the people watching it, instead of to the
 * screen of the machine it runs on. Questions nobody answers are cancelled.
 */
export const createPagePrompts = (options: PagePromptsOptions) => {
  const { contents, send } = options;
  const events = contents as unknown as PrivateEvents;
  const open = new Map<
    string,
    {
      readonly prompt: PagePrompt;
      readonly settle: (answer: PagePromptAnswer) => void | Promise<unknown>;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();
  let nativeDialogs: Array<AnyListener> | null = null;
  /** The people watching are gone, but what they held down is not released yet. */
  let leaving = false;

  const close = async (promptId: string, answer: PagePromptAnswer, reason: PromptCloseReason) => {
    const entry = open.get(promptId);
    if (!entry) return false;
    // An answer of another kind is no answer.
    if (answer.kind !== "cancel" && answer.kind !== entry.prompt.kind) return false;
    open.delete(promptId);
    clearTimeout(entry.timer);
    try {
      await entry.settle(answer);
    } catch {
      // The page that asked is gone.
    }
    options.onClose(promptId, reason);
    return true;
  };

  const ask = (
    prompt: PagePrompt,
    origin: string,
    settle: (answer: PagePromptAnswer) => void | Promise<unknown>,
  ) => {
    const promptId = NodeCrypto.randomUUID();
    const endsInMs = prompt.kind === "files" ? FILE_PROMPT_MS : PROMPT_MS;
    const timer = setTimeout(() => void close(promptId, { kind: "cancel" }, "timed-out"), endsInMs);
    open.set(promptId, { prompt, settle, timer });
    options.onOpen({ promptId, origin, endsInMs, prompt });
  };

  const closeAll = (reason: PromptCloseReason, kinds?: ReadonlyArray<PagePrompt["kind"]>) => {
    for (const [promptId, { prompt }] of open) {
      if (!kinds || kinds.includes(prompt.kind)) void close(promptId, { kind: "cancel" }, reason);
    }
  };

  const runDialog: AnyListener = (...args) => {
    const [info, callback] = args as [
      {
        readonly dialogType: string;
        readonly messageText?: string;
        readonly defaultPromptText?: string;
        readonly frame?: { readonly url?: string } | null;
      },
      (success: boolean, text: string) => void,
    ];
    if (leaving ? options.usedHere() : !options.answeredRemotely()) {
      for (const listener of nativeDialogs ?? []) listener.apply(contents, args);
      return;
    }
    if (leaving) return callback(false, "");
    const style =
      info.dialogType === "confirm" || info.dialogType === "prompt" ? info.dialogType : "alert";
    ask(
      {
        kind: "dialog",
        style,
        message: (info.messageText ?? "").slice(0, 8192),
        defaultText: info.defaultPromptText ?? "",
      },
      originOf(info.frame?.url ?? contents.getURL()),
      (answer) =>
        callback(
          answer.kind === "dialog" && answer.accept,
          answer.kind === "dialog" && answer.accept ? (answer.text ?? "") : "",
        ),
    );
  };
  const cancelDialogs: AnyListener = () => closeAll("page-changed", ["dialog"]);

  const login = (
    event: Electron.Event,
    details: { readonly url: string },
    authInfo: Electron.AuthInfo,
    callback: (user?: string, password?: string) => void,
  ) => {
    if (leaving || !options.answeredRemotely()) return;
    event.preventDefault();
    ask(
      { kind: "site-login", realm: authInfo.realm.slice(0, 512), proxy: authInfo.isProxy },
      originOf(details.url),
      (answer) =>
        answer.kind === "site-login" ? callback(answer.user, answer.password) : callback(),
    );
  };

  return {
    start: () => {
      contents.on("login", login);
      const listeners = events.listeners(RUN_DIALOG);
      if (listeners.length === 0) return;
      nativeDialogs = listeners;
      for (const listener of listeners) events.off(RUN_DIALOG, listener);
      events.on(RUN_DIALOG, runDialog);
      events.on(CANCEL_DIALOGS, cancelDialogs);
    },
    /**
     * Nobody is left to answer. Cancels open dialogs and new ones until `stop`,
     * so letting go of a button opens none on a machine nobody sits at.
     */
    leave: (reason: PromptCloseReason) => {
      leaving = true;
      closeAll(reason);
    },
    /** Hands questions back to this machine. Open ones are cancelled. */
    stop: (reason: PromptCloseReason) => {
      leaving = true;
      closeAll(reason);
      contents.off("login", login);
      if (nativeDialogs === null) return;
      events.off(RUN_DIALOG, runDialog);
      events.off(CANCEL_DIALOGS, cancelDialogs);
      for (const listener of nativeDialogs) events.on(RUN_DIALOG, listener);
      nativeDialogs = null;
    },
    pageChanged: () => closeAll("page-changed", ["files", "dialog"]),
    fileChooserOpened: async (params: Record<string, unknown>, sessionId: string | undefined) => {
      const backendNodeId = params["backendNodeId"];
      if (typeof backendNodeId !== "number") return;
      const described = (await send("DOM.describeNode", { backendNodeId }, sessionId).catch(
        () => null,
      )) as { node?: { attributes?: ReadonlyArray<string> } } | null;
      if (leaving) return;
      const attributes = described?.node?.attributes ?? [];
      const acceptAt = attributes.findIndex((name, index) => index % 2 === 0 && name === "accept");
      const accept = acceptAt < 0 ? "" : (attributes[acceptAt + 1] ?? "");
      ask(
        {
          kind: "files",
          multiple: params["mode"] === "selectMultiple",
          accept: accept
            .split(",")
            .map((entry) => entry.trim().slice(0, 255))
            .filter(Boolean)
            .slice(0, 64),
        },
        originOf(contents.getURL()),
        (answer) => {
          if (answer.kind !== "files" || answer.paths.length === 0) return;
          return send(
            "DOM.setFileInputFiles",
            { files: [...answer.paths], backendNodeId },
            sessionId,
          );
        },
      );
    },
    prompt: (promptId: string) => open.get(promptId)?.prompt ?? null,
    list: () => [...open.keys()],
    /** False when the question is no longer open or the answer does not fit it. */
    answer: (promptId: string, answer: PagePromptAnswer) => close(promptId, answer, "answered"),
  };
};

export type PagePrompts = ReturnType<typeof createPagePrompts>;
