"use client";

import { BROWSER_STREAM_LIMITS, sensitive } from "@cp/shared/browserStream";
import { type FormEvent, type ReactNode, useRef, useState } from "react";

import type {
  SharedBrowserClient,
  SharedBrowserDownload,
  SharedBrowserPrompt,
} from "~/browser/sharedBrowser/client";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";

const siteName = (origin: string): string => {
  try {
    return new URL(origin).host || "This page";
  } catch {
    return "This page";
  }
};

const fileSize = (bytes: number): string =>
  bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

function Card(props: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div className="pointer-events-auto w-full max-w-sm rounded-lg bg-popover p-4 text-sm text-popover-foreground shadow-md ring-1 ring-border/60">
      <h2 className="font-medium break-words">{props.title}</h2>
      {props.children}
    </div>
  );
}

/** A question from the page: a dialog, a site password or a file picker. */
export function SharedBrowserPromptCard(props: {
  readonly client: SharedBrowserClient;
  readonly prompt: SharedBrowserPrompt;
  /** Who can answer instead, when this window cannot. */
  readonly answeredBy: string | null;
}) {
  const { client, prompt: asked, answeredBy } = props;
  const { promptId, prompt, tabId } = asked;
  const site = siteName(asked.origin);
  const disabled = answeredBy !== null;
  const answer = (reply: Parameters<SharedBrowserClient["answerPrompt"]>[1]) => {
    if (!client.isInControl(tabId)) client.takeControl(tabId);
    client.answerPrompt(promptId, reply);
  };
  const note = disabled ? (
    <p className="mt-2 text-xs text-muted-foreground">{answeredBy} has control and can answer.</p>
  ) : null;

  if (prompt.kind === "files") {
    return (
      <FilePicker
        client={client}
        asked={asked}
        multiple={prompt.multiple}
        accept={prompt.accept}
        site={site}
        disabled={disabled}
        note={note}
        onCancel={() => answer({ kind: "cancel" })}
      />
    );
  }

  if (prompt.kind === "site-login") {
    const submit = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      answer({
        kind: "site-login",
        user: sensitive(String(fields.get("user") ?? "")),
        password: sensitive(String(fields.get("password") ?? "")),
      });
      event.currentTarget.reset();
    };
    return (
      <Card title={prompt.proxy ? `Sign in to the proxy ${site}` : `Sign in to ${site}`}>
        {prompt.realm ? (
          <p className="mt-1 break-words text-muted-foreground">{prompt.realm}</p>
        ) : null}
        <form className="mt-3 flex flex-col gap-2" autoComplete="off" onSubmit={submit}>
          <Input
            name="user"
            aria-label="User name"
            placeholder="User name"
            autoComplete="off"
            spellCheck={false}
            maxLength={BROWSER_STREAM_LIMITS.textLength}
            disabled={disabled}
            autoFocus
          />
          <Input
            name="password"
            type="password"
            aria-label="Password"
            placeholder="Password"
            autoComplete="off"
            maxLength={BROWSER_STREAM_LIMITS.textLength}
            disabled={disabled}
          />
          {note}
          <div className="mt-1 flex justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              type="button"
              disabled={disabled}
              onClick={() => answer({ kind: "cancel" })}
            >
              Cancel
            </Button>
            <Button size="sm" type="submit" disabled={disabled}>
              Sign in
            </Button>
          </div>
        </form>
      </Card>
    );
  }

  const leaving = prompt.style === "leave-page";
  return (
    <Card title={leaving ? "Leave this page?" : `${site} says`}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const text = new FormData(event.currentTarget).get("text");
          answer({
            kind: "dialog",
            accept: true,
            text: prompt.style === "prompt" ? sensitive(String(text ?? "")) : null,
          });
        }}
      >
        <p className="mt-1 max-h-60 overflow-y-auto break-words whitespace-pre-wrap text-muted-foreground">
          {leaving ? "Changes you made may not be saved." : prompt.message}
        </p>
        {prompt.style === "prompt" ? (
          <Input
            name="text"
            className="mt-3"
            aria-label="Answer"
            autoComplete="off"
            defaultValue={prompt.defaultText.reveal()}
            maxLength={BROWSER_STREAM_LIMITS.textLength}
            disabled={disabled}
            autoFocus
          />
        ) : null}
        {note}
        <div className="mt-3 flex justify-end gap-2">
          {prompt.style === "alert" ? null : (
            <Button
              variant="outline"
              size="sm"
              type="button"
              disabled={disabled}
              onClick={() => answer({ kind: "dialog", accept: false, text: null })}
            >
              {leaving ? "Stay" : "Cancel"}
            </Button>
          )}
          <Button size="sm" type="submit" disabled={disabled}>
            {leaving ? "Leave" : "OK"}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function FilePicker(props: {
  readonly client: SharedBrowserClient;
  readonly asked: SharedBrowserPrompt;
  readonly multiple: boolean;
  readonly accept: ReadonlyArray<string>;
  readonly site: string;
  readonly disabled: boolean;
  readonly note: ReactNode;
  readonly onCancel: () => void;
}) {
  const { client, asked, multiple, accept, site, disabled, note, onCancel } = props;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [percent, setPercent] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const sendFiles = async (files: ReadonlyArray<File>) => {
    if (files.length === 0) return;
    if (files.length > BROWSER_STREAM_LIMITS.filesPerPrompt) {
      return setProblem(`Choose at most ${BROWSER_STREAM_LIMITS.filesPerPrompt} files.`);
    }
    if (files.some((file) => file.size > BROWSER_STREAM_LIMITS.fileBytes)) {
      return setProblem("Each file can be at most 100 MB.");
    }
    if (!client.isInControl(asked.tabId)) client.takeControl(asked.tabId);
    const total = files.reduce((sum, file) => sum + file.size, 0);
    setProblem(null);
    setPercent(0);
    try {
      await client.answerWithFiles(asked.promptId, files, (sent) =>
        setPercent(total === 0 ? 100 : Math.round((sent / total) * 100)),
      );
    } catch {
      setProblem("The files could not be sent. Try again.");
    }
    setPercent(null);
  };

  return (
    <Card title={multiple ? `${site} asks for files` : `${site} asks for a file`}>
      <p className="mt-1 text-muted-foreground">
        {percent === null ? "Choose from this computer." : `Sending ${percent}%`}
      </p>
      {problem ? <p className="mt-2 text-xs text-destructive">{problem}</p> : null}
      {note}
      <input
        ref={inputRef}
        type="file"
        hidden
        multiple={multiple}
        accept={accept.join(",")}
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = "";
          void sendFiles(files);
        }}
      />
      <div className="mt-3 flex justify-end gap-2">
        <Button variant="outline" size="sm" type="button" disabled={disabled} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          size="sm"
          type="button"
          disabled={disabled || percent !== null}
          onClick={() => inputRef.current?.click()}
        >
          {multiple ? "Choose files" : "Choose file"}
        </Button>
      </div>
    </Card>
  );
}

/** A file the page offers. It is saved on this computer only after a yes. */
export function SharedBrowserDownloadCard(props: {
  readonly client: SharedBrowserClient;
  readonly download: SharedBrowserDownload;
}) {
  const { client, download } = props;
  const { transferId, status, size, received } = download;
  const detail =
    status === "failed"
      ? "The download did not finish."
      : status === "saving"
        ? size
          ? `Saving ${Math.round((received / size) * 100)}%`
          : `Saving ${fileSize(received)}`
        : size === null
          ? "Save on this computer?"
          : `${fileSize(size)}. Save on this computer?`;
  return (
    <Card title={download.name.reveal() || "Download"}>
      <p className="mt-1 text-muted-foreground">{detail}</p>
      <div className="mt-3 flex justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          type="button"
          onClick={() => client.dismissDownload(transferId)}
        >
          {status === "saving" ? "Cancel" : status === "failed" ? "Close" : "Not now"}
        </Button>
        {status === "offered" ? (
          <Button size="sm" type="button" onClick={() => client.acceptDownload(transferId)}>
            Save
          </Button>
        ) : null}
      </div>
    </Card>
  );
}
