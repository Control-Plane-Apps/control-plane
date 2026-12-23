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

import { AGENT_FIRST_MESSAGE_PREFIX } from "../orchestration/agentProtocol.ts";
import { REDACTED, scrubSecrets } from "../memory/secrets.ts";

export const AGENT_NOTE_MAX = 240;
/** Enough to find a first sentence. A longer message is a report, not a note. */
const BUFFER_CHARS = 1_500;
const MAX_BUFFERS = 200;
const MAX_NOTES = 500;

export interface AgentNote {
  readonly text: string;
  readonly at: string;
}

const SUBCOMMAND =
  "(?:-|\\S*[/=:@]|(?:run|install|add|commit|push|pull|fetch|checkout|merge|rebase|status|diff|log|test|exec|clone|view|create|build|start|stop|restart|apply|plan|destroy|deploy|delete|get|upgrade|s3)\\b)";
const COMMAND_LINE = new RegExp(
  `^\\s*(?:[$>#%]\\s*)?(?:sudo\\s+)?(?:pnpm|npm|npx|yarn|bun|node|git|gh|vp|bash|sh|zsh|ssh|scp|curl|wget|docker|kubectl|helm|terraform|ansible|aws|gcloud|psql|cargo|python3?|pip|cd|ls|cat|rm|cp|mv|mkdir|grep|rg|sed|awk|export|chmod|systemctl|brew|xcrun|eas)\\s+${SUBCOMMAND}`,
);
/** Fewer names than above: inside a sentence, many of those are ordinary words. */
const COMMAND = new RegExp(
  `\\b(?:sudo\\s+\\S|(?:pnpm|npm|npx|yarn|git|gh|ssh|curl|wget|docker|kubectl|terraform|aws|gcloud|psql|pip|systemctl|brew)\\s+${SUBCOMMAND})`,
);
const CODE =
  /[{};]\s*[.…]?\s*$|^\s*(?:const|let|var|function|return|import|export|def|fn)\s+[\w{*]+\s*[({=]|\b(?:DROP|ALTER|CREATE|TRUNCATE)\s+(?:TABLE|DATABASE|INDEX|VIEW|SCHEMA)\b|\bDELETE\s+FROM\b|\bINSERT\s+INTO\b|\bSELECT\b.{1,200}\bFROM\b|\bUPDATE\s+\S+\s+SET\b/;

/** A credential described in prose has no recognizable shape, so its words give it away. */
const NAMED_SECRET =
  /(?<!\p{L})(?:pass(?:word|wd|phrase|code)?|pwd|passwort|kennwort|contraseña|senha|mot de passe|secret|token|credential|(?:api|access|private|signing)[ _-]?key)s?(?!\p{L})[^.!?]{0,40}?(?:(?<!\p{L})(?:is|are|was|to|as|ist|lautet|war|es|est|é)(?!\p{L})|[:=])\s*\S/iu;

const TOP_FOLDER =
  /^(?:src|lib|apps?|packages?|tests?|docs|scripts?|bin|etc|usr|home|dist|config)$/i;

/** Whether one word of a sentence is a path, address, host, flag, key or piece of code. */
function unsafeWord(raw: string): boolean {
  const word = raw.replace(/^["'“”‘’([*_]+|["'“”‘’)\]*_.,;:!?…]+$/g, "");
  if (!word) return false;
  if (word.length > 60) return true;
  if (/^[<>~$]\d[\d.,]*\p{L}{0,3}$/u.test(word)) return false;
  if (/[`{}\\=<>$|~@_[\]]/.test(word) || /^(?:--?[a-z]|\.)/i.test(word)) return true;
  if (word.includes("(") && !/^\p{L}+\(\p{L}{1,3}$/u.test(word)) return true;
  if (word.includes("/")) {
    const sides = word.split("/");
    return (
      sides.length > 2 ||
      TOP_FOLDER.test(sides[0]!) ||
      !(sides.every((side) => /^\p{L}{1,14}$/u.test(side)) || /^\d+\/\d+$/.test(word))
    );
  }
  // Colons: a clock time is fine, a port, an address or a key is not.
  if (word.includes(":") && !/^\d{1,2}(?::\d{2}){1,2}$/.test(word)) return true;
  if (/^\d+(?:\.\d+){3,}$/.test(word)) return true;
  // Files and hosts, but not "e.g" or a version.
  if (/[\p{L}\d-]\.\p{L}/u.test(word) && !/^(?:\p{L}\.)+\p{L}$/u.test(word)) return true;
  const letters = /[a-z]/i.test(word);
  const digits = /\d/.test(word);
  if (letters && digits && (/^[a-f\d-]{7,}$/i.test(word) || word.length >= 20)) return true;
  if (word.length >= 24 && /[a-z]/.test(word) && /[A-Z]/.test(word)) return true;
  return word.length >= 32;
}

/**
 * Plain words from an agent's message, or undefined when nothing readable is
 * left. A sentence that seems to hold code, a command, a path, an address or a
 * credential is left out whole. This goes by patterns, so it lowers the risk
 * and proves nothing. Safe to run again on its own output, so a home cleans
 * what it receives.
 */
export function publicNote(raw: string): string | undefined {
  const prose = raw
    .slice(0, BUFFER_CHARS)
    .replace(/-----BEGIN [\s\S]*?(?:-----END [^\n]*|$)/g, "")
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, "\n")
    .split("\n")
    .filter((line) => !/^(?: {4}|\t|\s*\|)/.test(line) && !COMMAND_LINE.test(line))
    .map((line) => line.replace(/^\s*(?:[-*+>]|#{1,6}|\d+[.)])\s+/, "").trim())
    .filter(Boolean)
    // A heading or list item without punctuation still ends a thought.
    .map((line) => (/[.!?:,;…]$/.test(line) ? line : line + "."))
    .join(" ")
    .replace(/!?\[([^\]]{0,200})\]\([^)]{0,500}\)/g, "$1")
    .replace(/\*+/g, "");
  const kept: string[] = [];
  let length = 0;
  for (const sentence of scrubSecrets(prose).text.match(
    /[^.!?]+(?:[.!?](?!\s|$)[^.!?]*)*[.!?]*/g,
  ) ?? []) {
    const text = sentence.replace(/\s+/g, " ").trim();
    if (
      sentence.includes(REDACTED) ||
      NAMED_SECRET.test(text) ||
      COMMAND_LINE.test(text) ||
      COMMAND.test(text) ||
      CODE.test(text) ||
      text.split(" ").some(unsafeWord) ||
      // One word on its own says nothing.
      (text.match(/\p{L}{2,}/gu)?.length ?? 0) < 2
    )
      continue;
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
  /** Whether a linked home placed this thread here, as far as this process has seen. */
  readonly placed: (threadId: string) => boolean;
}

export function makeAgentNotes(): AgentNotesShape {
  const buffers = new Map<string, { readonly threadId: string; text: string }>();
  const notes = new Map<string, AgentNote>();
  const placed = new Map<string, true>();
  const clear = (threadId: string) => {
    notes.delete(threadId);
    for (const [id, buffer] of buffers) if (buffer.threadId === threadId) buffers.delete(id);
  };
  return {
    get: (threadId) => notes.get(threadId),
    placed: (threadId) => placed.has(threadId),
    record: (event) => {
      if (event.metadata.historyImport) return;
      switch (event.type) {
        case "thread.message-sent": {
          const { messageId, role, streaming, text, threadId } = event.payload;
          // A home names no creator for an agent it places, only these message IDs.
          if (
            role === "user" &&
            (messageId.startsWith(AGENT_FIRST_MESSAGE_PREFIX) ||
              messageId.startsWith(`cp-remote-send:${threadId}:`))
          )
            putBounded(placed, threadId, true, MAX_NOTES);
          if (role !== "assistant") return;
          const buffer = buffers.get(messageId);
          if (streaming) {
            if (!buffer) {
              const first = text.slice(0, BUFFER_CHARS);
              putBounded(buffers, messageId, { threadId, text: first }, MAX_BUFFERS);
            } else if (buffer.text.length < BUFFER_CHARS) buffer.text += text;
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

/** Adds notes to running agents only, never a user's own thread. Other threads keep their identity and size. */
export const withAgentNotes = (
  threads: readonly OrchestrationThreadShell[],
  notes: AgentNotesShape,
): OrchestrationThreadShell[] =>
  threads.map((thread) => {
    if (!isRunningAgent(thread) || !(thread.createdByThreadId || notes.placed(thread.id)))
      return thread;
    const agentNote = notes.get(thread.id);
    return agentNote ? { ...thread, agentNote } : thread;
  });
