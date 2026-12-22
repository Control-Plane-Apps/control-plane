/**
 * The latest finished thing each running agent said, in plain words, so a home
 * that polls this server can show progress without another request.
 *
 * Providers finish a text block with an empty completed event. Its words arrive
 * before that, in one or many streaming events, so this joins them. Everything
 * is in memory and bounded, and an agent's note goes away when its turn ends.
 *
 * @module agentNotes
 */
import type { OrchestrationEvent, OrchestrationThreadShell } from "@cp/contracts";
import { isRunningAgent } from "@cp/contracts";
import * as Context from "effect/Context";

import { REDACTED, scrubSecrets } from "../memory/secrets.ts";

export const AGENT_NOTE_MAX = 240;
/** Enough to find a first sentence. A longer message is a report, not a note. */
const BUFFER_CHARS = 4_000;
const MAX_BUFFERS = 200;
const MAX_NOTES = 500;

export interface AgentNote {
  readonly text: string;
  readonly at: string;
}

const COMMAND =
  /^\s*(?:[$>#%]\s*)?(?:sudo\s+)?(?:pnpm|npm|npx|yarn|bun|node|git|gh|vp|bash|sh|zsh|ssh|scp|curl|wget|docker|python3?|pip|cd|ls|cat|rm|cp|mv|mkdir|grep|rg|sed|awk|export|chmod|systemctl|brew|xcrun|eas)\s+(?:-|\S*[/.=:@]|(?:run|install|add|commit|push|pull|fetch|checkout|merge|rebase|status|diff|log|test|exec|clone|view|create|build|start)\b)/;

/** A credential described in prose has no recognizable shape, so the whole sentence goes. */
const NAMED_SECRET =
  /\b(?:pass(?:word|phrase|code)?|secret|token|credential|(?:api|access|private|signing)[ _-]?key)s?\b[^.!?]{0,20}?(?:\bis\b|\bwas\b|[:=])\s*\S/i;

const stripInline = (text: string) =>
  text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`[^`]*`?/g, "")
    .replace(/<[^>\s][^>]*>/g, "")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "")
    .replace(/\b(?:www\.|localhost\b)\S*/gi, "")
    .replace(/\S+@\S+/g, "")
    // Paths: rooted, home-relative, Windows, two or more separators, or a file name.
    .replace(/(^|[\s("'])(?:~|\.{1,2})?\/\S+/g, "$1")
    .replace(/\b[A-Za-z]:\\\S*/g, "")
    .replace(/[^\s()"']+(?:[\\/][^\s()"']+){2,}/g, "")
    .replace(
      /[^\s()"']*[\w-]\.(?:[cm]?[jt]sx?|json|md|ya?ml|toml|sql|sh|py|swift|kt|css|html|env|log|sqlite|lock|txt|png|pem|p8|key)\b(?::\d+)*/gi,
      "",
    )
    .replace(/(^|\s)\.env\S*/g, "$1")
    // Flags, environment assignments, hashes, IDs and other long mixed tokens.
    .replace(/(^|\s)--?[a-z][\w-]*(?:=\S*)?/gi, "$1")
    .replace(/\b[A-Z][A-Z0-9_]{2,}=\S*/g, "")
    .replace(/\b(?=[a-f-]*\d)(?=[\d-]*[a-f])[a-f\d]{7,}(?:-[a-f\d]+)*\b/gi, "")
    .replace(/(?<![\w])(?=\S*\d)(?=\S*[A-Za-z])[\w+/=.-]{20,}/g, "")
    .replace(/[*_#|]{1,}/g, " ");

/**
 * Plain words from an agent's message, or undefined when nothing readable is
 * left. Safe to run again on its own output, so a home cleans what it receives.
 */
export function publicNote(raw: string): string | undefined {
  const prose = raw
    .slice(0, BUFFER_CHARS)
    .replace(/-----BEGIN [\s\S]*?(?:-----END [^\n]*|$)/g, "")
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, "\n")
    .split("\n")
    .filter((line) => !/^(?: {4}|\t|\s*\|)/.test(line) && !COMMAND.test(line))
    .map((line) => line.replace(/^\s*(?:[-*+>]|#{1,6}|\d+[.)])\s+/, "").trim())
    .filter(Boolean)
    // A heading or list item without punctuation still ends a thought.
    .map((line) => (/[.!?:,;…]$/.test(line) ? line : line + "."))
    .join(" ");
  const kept: string[] = [];
  let length = 0;
  for (const sentence of scrubSecrets(prose).text.match(
    /[^.!?]+(?:[.!?](?!\s|$)[^.!?]*)*[.!?]*/g,
  ) ?? []) {
    if (sentence.includes(REDACTED) || NAMED_SECRET.test(sentence)) continue;
    const text = stripInline(sentence)
      .replace(/\(\s*\)|"\s*"|'\s*'/g, "")
      .replace(/\s+/g, " ")
      .replace(/\s+([.,;:!?)])/g, "$1")
      .trim();
    // One leftover word around removed code says nothing.
    if ((text.match(/\p{L}{2,}/gu)?.length ?? 0) < 2) continue;
    if (length && length + 1 + text.length > AGENT_NOTE_MAX) break;
    kept.push(text);
    length += text.length + 1;
    if (length >= AGENT_NOTE_MAX) break;
  }
  const note = kept.join(" ");
  if (!note) return;
  if (note.length <= AGENT_NOTE_MAX) return note;
  return note.slice(0, AGENT_NOTE_MAX - 1).replace(/\s+\S*$/, "") + "…";
}

/** Map keeps insertion order, so the first key is always the oldest. */
function putBounded<V>(map: Map<string, V>, key: string, value: V, max: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value!);
}

export interface AgentNotesShape {
  /** Feed every domain event. Cheap for the ones it ignores. */
  readonly record: (event: OrchestrationEvent) => void;
  readonly get: (threadId: string) => AgentNote | undefined;
}

export function makeAgentNotes(): AgentNotesShape {
  const buffers = new Map<string, { readonly threadId: string; text: string }>();
  const notes = new Map<string, AgentNote>();
  const clear = (threadId: string) => {
    notes.delete(threadId);
    for (const [id, buffer] of buffers) if (buffer.threadId === threadId) buffers.delete(id);
  };
  return {
    get: (threadId) => notes.get(threadId),
    record: (event) => {
      if (event.metadata.historyImport) return;
      switch (event.type) {
        case "thread.message-sent": {
          const { messageId, role, streaming, text, threadId } = event.payload;
          if (role !== "assistant") return;
          const buffer = buffers.get(messageId);
          if (streaming) {
            if (!buffer) putBounded(buffers, messageId, { threadId, text }, MAX_BUFFERS);
            else if (buffer.text.length < BUFFER_CHARS) buffer.text += text;
            return;
          }
          buffers.delete(messageId);
          const note = publicNote(text || buffer?.text || "");
          if (note) putBounded(notes, threadId, { text: note, at: event.occurredAt }, MAX_NOTES);
          return;
        }
        case "thread.session-set": {
          const { status } = event.payload.session;
          if (status !== "running") clear(event.payload.threadId);
          return;
        }
        // The last turn's closing words must not read as news from this one.
        case "thread.turn-start-requested":
          notes.delete(event.payload.threadId);
          return;
        case "thread.archived":
        case "thread.settled":
        case "thread.deleted":
          clear(event.payload.threadId);
      }
    },
  };
}

/** One per server, shared by the collector and the snapshot a linked home polls. */
export const AgentNotes = Context.Reference<AgentNotesShape>("cp/statusBoard/AgentNotes", {
  defaultValue: makeAgentNotes,
});

/** Adds notes to running agents only. Other threads keep their identity and size. */
export const withAgentNotes = (
  threads: readonly OrchestrationThreadShell[],
  notes: AgentNotesShape,
): OrchestrationThreadShell[] =>
  threads.map((thread) => {
    if (!thread.createdByThreadId || !isRunningAgent(thread)) return thread;
    const agentNote = notes.get(thread.id);
    return agentNote ? { ...thread, agentNote } : thread;
  });
