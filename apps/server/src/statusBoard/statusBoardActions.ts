/**
 * Moves and new lines the status model proposes for a Project's board.
 *
 * The model only points at a message. The server reads that message itself and
 * acts only when it knows every word of it: a short list of plain commands with
 * the line's full title. Anything else does nothing. The coordinator reads the
 * same message, so a missed move is cheap and a wrong one is not.
 *
 * @module statusBoardActions
 */
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  PROJECT_STATUS_SUMMARY_MAX,
  PROJECT_STATUS_TITLE_MAX,
  isStatusProgress,
  parseStatusReply,
  statusKindOf,
  type ProjectId,
  type ProjectStatus,
  type ThreadId,
} from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

/** One message the batch reports. The server sets `speaker`, never the text. */
export interface BoardEvidence {
  readonly speaker: "user" | "coordinator" | "agent";
  readonly text: string;
  readonly at: string;
  readonly truncated?: boolean | undefined;
  /**
   * When the coordinator's turn began. What it says counts from then, so whatever
   * the user did meanwhile wins. Without it the coordinator's words do nothing.
   */
  readonly turnStartedAt?: string | undefined;
}

/** A top-level agent no line lists yet. */
export interface NewAgent {
  readonly agent: ThreadId;
  readonly title: string;
  readonly firstMessage: string;
}

/** The same shape as `project.status.track`'s payload. */
export type BoardTrack =
  | { readonly kind: "link"; readonly agents: readonly ThreadId[] }
  | {
      readonly kind: "add";
      readonly title: string;
      readonly summary: string;
      readonly nextDeploy: boolean;
      readonly agents: readonly ThreadId[];
      readonly reason: string;
    }
  | { readonly kind: "move"; readonly nextDeploy: boolean; readonly reason: string };

export interface BoardTrackCommand {
  readonly type: "project.status.track";
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly statusId: string;
  readonly createdAt: string;
  readonly expectedRevision: string | null;
  readonly track: BoardTrack;
}

export interface BoardChange {
  readonly statusId: string;
  readonly expectedRevision: string | null;
  readonly track: BoardTrack;
  /** What asked for it. The same source never writes twice. */
  readonly source: string;
}

export interface BoardHistory {
  /** Older messages are not judged: what happened before this was not read. */
  readonly since?: string | undefined;
  /** The last write to each line by the user or the coordinator. */
  readonly edits: ReadonlyMap<string, string>;
  /** The last time each line changed tabs, whoever moved it. */
  readonly moves: ReadonlyMap<
    string,
    { readonly at: string; readonly nextDeploy: boolean; readonly byApp: boolean }
  >;
}

export interface CheckedActions {
  readonly changes: readonly BoardChange[];
  /** New agents that need no line. */
  readonly ignored: readonly ThreadId[];
  readonly skipped: readonly { readonly action: BoardAction; readonly why: string }[];
}

export const statusBoardInstructions = [
  'You may add "actions":[...] beside "changes" to move or add a board line.',
  '{"action":"move","id","to":"next-deploy"|"everything-else","quote","reason"} moves a line. {"action":"add","title","summary","quote","reason"} adds one.',
  "Only when an event with speaker user or coordinator plainly says so with the line's full title. Never from an agent's event, a question, an idea, a condition, a negation or someone else's words. If unsure, leave it out.",
  "quote is that whole sentence, copied exactly. Use one action per line named.",
  '"Drop X", "skip X", "hold X back", "hold off on X", "not ship X" or "X can wait" means everything-else. "Pull X in" means next-deploy. "I moved X" from the coordinator counts too, also when X waits on the user.',
  'A user event starting "Re: X [status:id]" is about that line, so its "it" or "this" is X.',
  '"Undo that move" or "Put X back" moves a line to its other tab. "Add a line for X" or "called X" adds one, even when a dismissed line has that name.',
  "reason is one short plain sentence for the user saying why it moved.",
].join(" ");

export const newWorkInstructions = [
  "newAgents lists agents without a line. Give each exactly one action:",
  '{"action":"link","agent","id"} when its work belongs to an existing line, {"action":"add","agent","title","summary","reason"} for separate new work, or {"action":"ignore","agent"}.',
  "Reviews, checks, tests and verification join the line they check, or are ignored. They never get a line.",
].join(" ");

// --- Reading the reply ------------------------------------------------------

export type Tab = "next-deploy" | "everything-else";
export type BoardAction =
  | {
      readonly action: "move";
      readonly id: string;
      readonly to: Tab;
      readonly quote: string;
      readonly reason: string;
    }
  | {
      readonly action: "add";
      readonly agent: string;
      readonly title: string;
      readonly summary: string;
      readonly quote: string;
      readonly reason: string;
    }
  | { readonly action: "link"; readonly agent: string; readonly id: string }
  | { readonly action: "ignore"; readonly agent: string };

const ACTIONS_MAX = 20;
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key.toLowerCase(), entry]))
    : undefined;
const string = (value: unknown) => (typeof value === "string" ? value.trim() : "");

function tabOf(value: unknown): Tab | undefined {
  const text = string(value).toLowerCase();
  if (/^next[\s_-]*deploy$/.test(text)) return "next-deploy";
  if (/^everything[\s_-]*else$/.test(text)) return "everything-else";
}

/** Reads the model's `actions`. One it cannot read never costs the others. */
export function parseBoardActions(raw: unknown): BoardAction[] {
  const list = Array.isArray(raw) ? raw : [record(raw)?.actions ?? raw].flat();
  return list.slice(0, ACTIONS_MAX).flatMap((item): BoardAction[] => {
    let entry = record(item);
    if (!entry) return [];
    let kind = string(entry.action ?? entry.type ?? entry.kind).toLowerCase();
    // Small models also write {"move":{...}}.
    const [key, inner] = Object.entries(entry)[0] ?? [];
    if (!kind && key && record(inner)) {
      kind = key;
      entry = record(inner)!;
    }
    const id = string(entry.id)
      .toLowerCase()
      .replace(/^\[?status:([^\]@]+).*$/, "$1");
    const agent = string(entry.agent);
    const text = { quote: string(entry.quote), reason: string(entry.reason) };
    const to = tabOf(entry.to);
    if (kind === "move" && id && to && text.quote) return [{ action: kind, id, to, ...text }];
    if (kind === "add" && (agent || text.quote))
      return [
        {
          action: kind,
          agent,
          title: string(entry.title),
          summary: string(entry.summary),
          ...text,
        },
      ];
    if (kind === "link" && agent && id) return [{ action: kind, agent, id }];
    if (kind === "ignore" && agent) return [{ action: kind, agent }];
    return [];
  });
}

// --- Titles -----------------------------------------------------------------

const FILLER = new Set(
  "a an the our my your this that these those one thing things stuff work line row item card task feature project workstream please also just all both of for on in to and with new whole entire it".split(
    " ",
  ),
);
function words(text: string) {
  return new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
      .filter((word) => !FILLER.has(word))
      .map((word) => (word.length > 3 ? word.replace(/(?<=[^s])s$/, "") : word)),
  );
}
const within = (inner: ReadonlySet<string>, outer: ReadonlySet<string>) =>
  [...inner].every((word) => outer.has(word));

function editDistance(a: string, b: string) {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++)
      current.push(
        Math.min(
          previous[j]! + 1,
          current[j - 1]! + 1,
          previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
        ),
      );
    previous = current;
  }
  return previous[b.length]!;
}

/** Whether two titles read as the same piece of work. */
export function isSameWork(left: string, right: string): boolean {
  const a = words(left);
  const b = words(right);
  if (!a.size || !b.size) return left.trim().toLowerCase() === right.trim().toLowerCase();
  const shared = [...a].filter((word) => b.has(word)).length;
  const smaller = Math.min(a.size, b.size);
  if (shared === smaller && (smaller > 1 || Math.max(a.size, b.size) <= 2)) return true;
  if (shared / (a.size + b.size - shared) >= 0.6) return true;
  const [x, y] = [[...a].sort().join(" "), [...b].sort().join(" ")];
  return 1 - editDistance(x, y) / Math.max(x.length, y.length) >= 0.85;
}

const isDone = (row: ProjectStatus) => row.state === "done" || statusKindOf(row) === "done";
/** On the board: not finished, dismissed or a schedule's own. */
export const isShownLine = (row: ProjectStatus) =>
  !isDone(row) && row.dismissedAt === undefined && row.scheduleId === undefined;
const waitsOnUser = (row: ProjectStatus) => {
  const kind = statusKindOf(row);
  return (
    kind === "your-move" ||
    (kind === "decide" && !row.decision?.answeredAt) ||
    (row.decision !== undefined && !row.decision.answeredAt) ||
    row.questions?.some((question) => !question.answeredAt) === true
  );
};

/** Shipped, closed or dismissed. It still counts as a match, but nothing may touch or reopen it. */
export const isClosedLine = (row: ProjectStatus) => row.dismissedAt !== undefined;

/** Why this line must stay on its tab. A finished or waiting line may move: only its tab changes. */
function fixed(row: ProjectStatus | undefined) {
  if (!row) return "No such line.";
  if (row.scheduleId !== undefined) return "The line belongs to a schedule.";
  if (isClosedLine(row)) return "The line is closed.";
}

/** Why no agent may join this line. */
function closed(row: ProjectStatus | undefined) {
  const why = fixed(row);
  if (why) return why;
  if (isDone(row!)) return "The line is finished.";
  if (waitsOnUser(row!)) return "The line waits on the user.";
}

/** A line the app may link agents to. */
export const isOpenLine = (row: ProjectStatus) => closed(row) === undefined;

/** "Drop it" can answer such a line's question, so a move there must name the tab. */
const asksUser = (row: ProjectStatus) =>
  waitsOnUser(row) || row.decision !== undefined || (row.questions?.length ?? 0) > 0;

// --- Reading a message ------------------------------------------------------

// Checked before any matching, so no message can be slow to read.
const MESSAGE_MAX = 600;
const OBJECT = "@";
const NEXT = "\uf8f1";
const LATER = "\uf8f2";
const NAMES = 0xe000;
const NAMES_MAX = 6000;
const PRIVATE = /[@\ue000-\uf8ff]/;

const normalize = (text: string) =>
  text
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[^\S\n]+/g, " ")
    .trim();
const flat = (text: string) => normalize(text).replaceAll("\n", " ");

/** Each full title becomes one private character, so no word in a title reads as a command. */
function maskTitles(text: string, rows: readonly ProjectStatus[]) {
  const titles = new Map<string, number[]>();
  rows.slice(0, NAMES_MAX).forEach((row, index) => {
    const title = flat(row.title);
    if (title && text.includes(title)) titles.set(title, [...(titles.get(title) ?? []), index]);
  });
  const named = new Map<string, readonly number[]>();
  let masked = text;
  for (const [title, indexes] of [...titles].sort(([a], [b]) => b.length - a.length)) {
    const char = String.fromCharCode(NAMES + indexes[0]!);
    named.set(char, indexes);
    masked = masked.replace(
      new RegExp(
        `(?<![\\p{L}\\p{N}-])(["']?)${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\1(?![\\p{L}\\p{N}]|-[\\p{L}\\p{N}])`,
        "gu",
      ),
      char,
    );
  }
  return { masked, named };
}

interface Form {
  readonly tab: Tab;
  /** False for "drop X", which on a line with a question may be the answer instead. */
  readonly saysTab: boolean;
}
/** Every command a user can give, word for word once titles and tabs are replaced. */
const COMMANDS: ReadonlyMap<string, Form> = (() => {
  const forms = new Map<string, Form>();
  const add = (tab: Tab, saysTab: boolean, texts: readonly string[]) => {
    for (const text of texts) forms.set(text, { tab, saysTab });
  };
  const each = (verbs: string, rests: readonly string[]) =>
    verbs.split(" ").flatMap((verb) => rests.map((rest) => `${verb} ${rest}`));
  add("next-deploy", true, [
    ...each("move put bring pull add get shift", [`@ to ${NEXT}`, `@ into ${NEXT}`]),
    ...each("put include ship get", [`@ in ${NEXT}`]),
    ...each("pull bring move", [`@ forward to ${NEXT}`, `@ forward into ${NEXT}`]),
    `move @ up to ${NEXT}`,
    `@ should ship in ${NEXT}`,
    `@ needs to be in ${NEXT}`,
    `@ needs to go in ${NEXT}`,
    ...["goes", "belongs", "should go", "should be"].map((verb) => `@ ${verb} in ${NEXT}`),
    `i want @ in ${NEXT}`,
    `i'd like @ in ${NEXT}`,
    `make sure @ is in ${NEXT}`,
  ]);
  add("next-deploy", false, ["pull @ in", "pull in @", "pull @ forward", "bring @ forward"]);
  add("everything-else", true, [
    ...each("move put push bump shift defer postpone", [`@ to ${LATER}`, `@ into ${LATER}`]),
    ...each("push move defer postpone", ["@ to later"]),
    ...each("drop pull take remove cut bump", [
      `@ from ${NEXT}`,
      `@ out of ${NEXT}`,
      `@ off ${NEXT}`,
    ]),
    `move @ out of ${NEXT}`,
    `leave @ out of ${NEXT}`,
    `keep @ out of ${NEXT}`,
    `i want @ out of ${NEXT}`,
    `i'd like @ out of ${NEXT}`,
    `don't ship @ in ${NEXT}`,
    ...each("hold save leave", [`@ for ${LATER}`, "@ for later"]),
    `skip @ for ${NEXT}`,
    `skip @ in ${NEXT}`,
    `not ship @ in ${NEXT}`,
    `@ goes in ${LATER}`,
    `@ should go in ${LATER}`,
  ]);
  add("everything-else", false, [
    "drop @",
    "defer @",
    "postpone @",
    "hold @ back",
    "hold off on @",
    "@ can wait",
    "@ should wait",
    "not ship @ this time",
  ]);
  return forms;
})();

const FILLERS = ["ok", "okay", "yes", "please", "thanks", "thank you", "let's", "lets"];
const ENDINGS = ["please", "thanks", "thank you", "for now"];
/** Removes the few words that never change what a command means. */
function withoutFillers(sentence: string) {
  let text = sentence;
  for (let again = true; again;) {
    again = false;
    for (const word of FILLERS) {
      if (text === word) return "";
      const rest = [", ", " "].find((gap) => text.startsWith(word + gap));
      if (!rest) continue;
      text = text.slice(word.length + rest.length);
      again = true;
    }
    for (const word of ENDINGS) {
      const rest = [", ", " "].find((gap) => text.endsWith(gap + word));
      if (!rest) continue;
      text = text.slice(0, -word.length - rest.length);
      again = true;
    }
  }
  return text;
}

const NEW_LINE = /^add a (?:new )?line (?:for|called) /;
// A title that carries on into a condition or a second thought is not a title.
const NOT_A_TITLE = new Set(
  "if unless when once whenever after before until till because since but or not no maybe perhaps only then i we you he she they it that this them".split(
    " ",
  ),
);

interface Message {
  readonly evidence: BoardEvidence;
  readonly at: number;
  readonly text: string;
  /** Every sentence is one the app knows. */
  readonly clear: boolean;
  readonly moves: ReadonlyMap<number, Tab>;
  readonly undo?: number | "last" | undefined;
  readonly adds: readonly { readonly title: string; readonly tab: Tab }[];
  /** Lines it names, or answers. */
  readonly about: ReadonlySet<number>;
}

function readMessage(evidence: BoardEvidence, rows: readonly ProjectStatus[]): Message {
  const coordinator = evidence.speaker === "coordinator";
  const at = Date.parse(coordinator ? (evidence.turnStartedAt ?? evidence.at) : evidence.at);
  // Counted even in a message it cannot read, because that one may hold a line back.
  const whole = flat(evidence.text);
  const about = new Set(
    rows.flatMap((row, index) => (row.title && whole.includes(flat(row.title)) ? [index] : [])),
  );
  const moves = new Map<number, Tab>();
  const adds: { title: string; tab: Tab }[] = [];
  const unread = (text = ""): Message => ({
    evidence,
    at,
    text,
    clear: false,
    moves: new Map(),
    adds: [],
    about,
  });
  if (evidence.truncated || evidence.text.length > MESSAGE_MAX || PRIVATE.test(evidence.text))
    return unread();
  if (coordinator && evidence.turnStartedAt === undefined) return unread();

  const reply = coordinator ? undefined : parseStatusReply(evidence.text);
  const text = normalize(reply?.body ?? evidence.text);
  const { masked, named } = maskTitles(text, rows);
  let answered: number | undefined;
  if (reply) {
    const matches = rows.flatMap((row, index) =>
      (
        reply.statusId === undefined
          ? flat(row.title) === flat(reply.title)
          : row.id === reply.statusId
      )
        ? [index]
        : [],
    );
    for (const index of matches) about.add(index);
    if (matches.length === 1) answered = matches[0];
  }
  /** The one line a title names. A closed namesake does not count. */
  const pick = (char: string) => {
    const movable = named.get(char)!.filter((index) => fixed(rows[index]) === undefined);
    return movable.length === 1 ? movable[0] : undefined;
  };

  const sentences = masked
    .split(/\n|(?<=[.!])\s/)
    .map((sentence) => sentence.trim().replace(/[.!]$/, ""))
    .filter(Boolean);
  let undo: Message["undo"];
  for (const sentence of sentences) {
    const command = withoutFillers(
      sentence
        .replace(
          /\b(?:(?:the|our) )?(?:next|upcoming|current|this) (?:deploy|deployment|release)(?: tab)?\b/g,
          NEXT,
        )
        .replace(/\b(?:the )?everything else(?: tab)?\b|\ba later (?:deploy|release)\b/g, LATER),
    );
    if (!command) continue;

    if (!coordinator) {
      if (command === "undo that move") {
        if (sentences.length > 1) return unread(text);
        undo = answered ?? "last";
        continue;
      }
      const back = /^put ([\ue000-\uf7ff]) back$/.exec(command);
      if (back) {
        const row = pick(back[1]!);
        if (row === undefined || sentences.length > 1) return unread(text);
        undo = row;
        continue;
      }
      if (NEW_LINE.test(command)) {
        const tab = command.endsWith(` to ${NEXT}`) ? "next-deploy" : "everything-else";
        const title = command
          .replace(NEW_LINE, "")
          .replace(/ to [\uf8f1\uf8f2]$/, "")
          .replace(/^"([^"]+)"$/, "$1")
          .replace(/[\ue000-\uf7ff]/g, (char) => rows[named.get(char)![0]!]!.title);
        const parts = title.toLowerCase().split(" ");
        if (
          !/^[\p{L}\p{N}][\p{L}\p{N} '-]*$/u.test(title) ||
          parts.length > 8 ||
          parts.some((word) => NOT_A_TITLE.has(word))
        )
          return unread(text);
        adds.push({ title, tab });
        continue;
      }
    }

    const objects: string[] = [];
    const clauses = command
      .replace(/(?:\bthe )?([\ue000-\uf7ff])(?: line\b)?/g, "$1")
      .replace(/[\ue000-\uf7ff](?:(?:, and |, | and )[\ue000-\uf7ff])*/g, (list) => {
        objects.push(list);
        return OBJECT;
      })
      .split(/, and then |, and |, | and then | and /);
    for (const clause of clauses) {
      // "It" is the line only when the whole message is this command, sent on that line.
      const it =
        answered !== undefined && sentences.length === 1 && clauses.length === 1
          ? clause.replace(/\b(?:it|this)\b/, OBJECT)
          : clause;
      const form = coordinator
        ? it === `i moved @ to ${NEXT}`
          ? { tab: "next-deploy" as const, saysTab: true }
          : it === `i moved @ to ${LATER}`
            ? { tab: "everything-else" as const, saysTab: true }
            : undefined
        : COMMANDS.get(it);
      if (!form) return unread(text);
      const targets =
        it === clause
          ? [...objects.shift()!.matchAll(/[\ue000-\uf7ff]/g)].map(([c]) => pick(c))
          : [answered];
      for (const row of targets) {
        if (row === undefined || (!form.saysTab && asksUser(rows[row]!))) return unread(text);
        // Both ways in one message is not a clear statement.
        if (moves.has(row) && moves.get(row) !== form.tab) return unread(text);
        moves.set(row, form.tab);
      }
    }
  }
  if (undo !== undefined && (moves.size || adds.length)) return unread(text);
  return { evidence, at, text: flat(text), clear: true, moves, undo, adds, about };
}

const UNDO_WINDOW_MS = 10 * 60_000;

// --- Checking ---------------------------------------------------------------

const CHECK_LEAD = new Set(
  "code independent second final full quick smoke regression double re a the of".split(" "),
);
const CHECK =
  /^(?:reviews?|reviewing|checks?|checking|verify|verifying|verification|tests?|testing|audit|auditing|qa|confirm|confirming|validate|validating|inspect|inspecting|rerun|recheck|run|baseline|doublecheck)$/;
/** Reviews and checks belong to the line they check, never a line of their own. */
export function isSmallCheck(title: string) {
  const parts =
    title
      .slice(0, 200)
      .toLowerCase()
      .replace(/^\s*manager:/, "")
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  const first = parts.find((word) => !CHECK_LEAD.has(word));
  return (
    (first !== undefined && CHECK.test(first)) ||
    /^(?:reviews?|verification|checks?|recheck|baseline)$/.test(parts.at(-1) ?? "")
  );
}

const MILESTONE =
  /\b(?:shipped|merged|released|deployed|published|installed|finished|completed?|done|passed|tested|in the build)\b/i;
const sentencesIn = new Intl.Segmenter("en", { granularity: "sentence" });
function plain(text: string, max: number) {
  return (
    text.length > 0 &&
    text.length <= max &&
    !/[\r\n\u2013\u2014`*{}[\]]/.test(text) &&
    !MILESTONE.test(text) &&
    isStatusProgress(text) &&
    [...sentencesIn.segment(text)].length <= 2
  );
}

function titleFrom(proposed: string, source: string) {
  const known = words(source);
  const wanted = words(proposed);
  if (
    proposed &&
    proposed.length <= PROJECT_STATUS_TITLE_MAX &&
    !/[\r\n]/.test(proposed) &&
    isStatusProgress(proposed) &&
    wanted.size > 0 &&
    within(wanted, known)
  )
    return proposed;
}

function objectTitle(object: string) {
  const text = object.replace(/^(?:a|an|the|our|some) /, "").trim();
  if (!words(text).size || text.length > PROJECT_STATUS_TITLE_MAX || !isStatusProgress(text))
    return;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function newId(title: string, taken: ReadonlySet<string>) {
  const base =
    title
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 34)
      .replace(/-+$/, "") || "line";
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

const ADDS_MAX = 3;
const time = (value: string) => Date.parse(value);

export function checkBoardActions(input: {
  readonly actions: readonly BoardAction[];
  readonly evidence: readonly BoardEvidence[];
  /** Messages that arrived while the model was working. They can only stop an action. */
  readonly newer?: readonly BoardEvidence[] | undefined;
  /** Every line, with shipped, dismissed and scheduled ones. */
  readonly rows: readonly ProjectStatus[];
  readonly history: BoardHistory;
  /** Server time. A message dated later does nothing. */
  readonly now: number;
  readonly newAgents?: readonly NewAgent[] | undefined;
}): CheckedActions {
  const { rows, history } = input;
  const agents = new Map(input.newAgents?.map((agent) => [agent.agent as string, agent]));
  const read = (list: readonly BoardEvidence[]) =>
    list
      .filter(({ speaker }) => speaker === "user" || speaker === "coordinator")
      .map((item) => readMessage(item, rows));
  const batch = read(input.evidence);
  const messages = [...batch, ...read(input.newer ?? [])];
  const since = history.since === undefined ? Number.NEGATIVE_INFINITY : time(history.since);
  /** Fully understood messages that hold these words, newest first. */
  const quoted = (quote: string) => {
    const wanted = flat(quote).replace(/[.!\s]+$/, "");
    return batch
      .filter(
        (message) =>
          wanted !== "" &&
          message.clear &&
          message.at >= since &&
          message.at <= input.now &&
          message.text.includes(wanted),
      )
      .sort((a, b) => b.at - a.at);
  };
  /** Whether anything said since puts this in doubt. The app need not understand it. */
  const doubted = (message: Message, row: number, tab: Tab) =>
    messages.some((other) => {
      if (other === message) return false;
      const user = other.evidence.speaker === "user";
      // The user's word stands against the coordinator's, whenever it was said.
      if (message.evidence.speaker === "coordinator" && user && other.about.has(row))
        return other.moves.get(row) !== tab;
      // Written so that a message without a readable time counts as later.
      if (other.at < message.at) return false;
      return user
        ? !other.clear || other.undo !== undefined || other.about.has(row)
        : other.moves.has(row) && other.moves.get(row) !== tab;
    });

  const changes = new Map<string, BoardChange>();
  const ignored = new Set<ThreadId>();
  const skipped: { action: BoardAction; why: string }[] = [];
  const placed = new Set<string>(rows.flatMap((row) => row.agents ?? []));
  let added = 0;

  const link = (statusId: string, agent: NewAgent): string | undefined => {
    const row = rows.find((entry) => entry.id === statusId);
    const pending = changes.get(statusId);
    if (pending?.track.kind === "move") return "The line is already changing.";
    if (pending) {
      if (pending.track.agents.includes(agent.agent)) return;
      changes.set(statusId, {
        ...pending,
        source: pending.source + agent.agent,
        track: { ...pending.track, agents: [...pending.track.agents, agent.agent] },
      });
      return;
    }
    const why = closed(row);
    if (why) return why;
    changes.set(statusId, {
      statusId,
      expectedRevision: row!.updatedAt,
      track: { kind: "link", agents: [agent.agent] },
      source: `link:${agent.agent}`,
    });
  };

  const move = (action: Extract<BoardAction, { action: "move" }>): string | undefined => {
    const index = rows.findIndex((row) => row.id === action.id);
    const row = rows[index];
    const stop = fixed(row);
    if (stop) return stop;
    if (changes.has(action.id)) return "The line is already changing.";
    const sources = quoted(action.quote);
    if (!sources.length) return "Neither the user nor the coordinator said that.";
    let why = "That is not a clear statement about this line.";
    const edited = history.edits.get(action.id);
    const last = history.moves.get(action.id);
    for (const message of sources) {
      let tab = message.moves.get(index);
      if (message.undo !== undefined) {
        const recent = [...history.moves].filter(
          ([, entry]) =>
            entry.byApp &&
            time(entry.at) < message.at &&
            message.at - time(entry.at) <= UNDO_WINDOW_MS,
        );
        const target =
          message.undo === "last"
            ? recent.length === 1 && recent[0]![0] === action.id
            : message.undo === index && recent.some(([id]) => id === action.id);
        if (!target || !last || last.nextDeploy !== (row!.nextDeploy ?? false)) continue;
        if (edited && time(edited) >= time(last.at)) {
          why = "The line changed after that move.";
          continue;
        }
        tab = last.nextDeploy ? "everything-else" : "next-deploy";
      }
      if (!tab) continue;
      if (tab !== action.to) {
        why = "The message says the other tab.";
        continue;
      }
      if (doubted(message, index, tab)) {
        why = "Another message puts that in doubt.";
        continue;
      }
      if ((edited && time(edited) >= message.at) || (last && time(last.at) >= message.at)) {
        why = "The line changed after that message.";
        continue;
      }
      const nextDeploy = tab === "next-deploy";
      if ((row!.nextDeploy ?? false) === nextDeploy) return "The line is already there.";
      const who = message.evidence.speaker === "user" ? "you" : "the coordinator";
      changes.set(action.id, {
        statusId: action.id,
        expectedRevision: row!.updatedAt,
        track: {
          kind: "move",
          nextDeploy,
          reason: plain(action.reason, 240)
            ? action.reason
            : `Moved ${nextDeploy ? "into" : "out of"} the next deploy as ${who} asked.`,
        },
        source: `move:${message.evidence.at}:${tab}`,
      });
      return;
    }
    return why;
  };

  const add = (action: Extract<BoardAction, { action: "add" }>): string | undefined => {
    const agent = agents.get(action.agent);
    if (action.agent && !agent) return "No such new agent.";
    if (added === ADDS_MAX) return "That is enough new lines for one reply.";
    const asked = agent
      ? undefined
      : quoted(action.quote).flatMap((message) =>
          messages.some(
            (other) =>
              other !== message &&
              other.evidence.speaker === "user" &&
              !(other.at < message.at) &&
              (!other.clear || other.undo !== undefined),
          )
            ? []
            : message.adds
                .filter(({ title }) => message.adds.length === 1 || isSameWork(title, action.title))
                .map((entry) => ({ ...entry, message })),
        )[0];
    if (!asked && !agent) return "Nobody clearly asked for that line.";
    const title = asked
      ? (titleFrom(action.title, asked.title) ?? objectTitle(asked.title))
      : (titleFrom(action.title, `${agent!.title} ${agent!.firstMessage}`) ??
        objectTitle(agent!.title));
    if (!title) return "The line needs a short title.";
    const twins = [
      ...rows,
      ...[...changes.values()].flatMap((change) =>
        change.track.kind === "add" ? [{ id: change.statusId, title: change.track.title }] : [],
      ),
    ].filter((row) => isSameWork(row.title, title));
    // Closed work may come back only as a new line the user asked for.
    const again = asked !== undefined && twins.every((row) => "state" in row && isClosedLine(row));
    if (twins.length && !again) {
      const open = twins.filter((row) => !("state" in row) || isShownLine(row));
      const why = agent && open.length === 1 ? link(open[0]!.id, agent) : undefined;
      return agent && open.length === 1 ? why : "A line for this already exists.";
    }
    if (agent && isSmallCheck(agent.title)) {
      ignored.add(agent.agent);
      return "Checks never get their own line.";
    }
    const id = newId(title, new Set([...rows.map((row) => row.id), ...changes.keys()]));
    changes.set(id, {
      statusId: id,
      expectedRevision: null,
      track: {
        kind: "add",
        title,
        summary: plain(action.summary, PROJECT_STATUS_SUMMARY_MAX)
          ? action.summary
          : agent
            ? "An agent has started on this."
            : "Added to the board.",
        nextDeploy: asked?.tab === "next-deploy",
        agents: agent ? [agent.agent] : [],
        reason: plain(action.reason, 240)
          ? action.reason
          : asked
            ? "You asked for this line."
            : "A new agent started this work.",
      },
      source: agent
        ? `add:${agent.agent}`
        : `add:${asked!.message.evidence.at}:${[...words(title)].sort().join(" ")}`,
    });
    added++;
  };

  // Moves first: a link to the same line can wait, the user's words should not.
  const order = { move: 0, add: 1, link: 2, ignore: 3 };
  for (const action of input.actions.toSorted((a, b) => order[a.action] - order[b.action])) {
    const agent = "agent" in action ? agents.get(action.agent) : undefined;
    let why: string | undefined;
    if (agent && placed.has(agent.agent)) why = "That agent already has a line.";
    else if (action.action === "move") why = move(action);
    else if (action.action === "add") why = add(action);
    else if (!agent) why = "No such new agent.";
    else if (action.action === "link") why = link(action.id, agent);
    else ignored.add(agent.agent);
    if (why) skipped.push({ action, why });
    else if (agent) placed.add(agent.agent);
  }
  return { changes: [...changes.values()], ignored: [...ignored], skipped };
}

// --- Reading history and writing --------------------------------------------

const HISTORY_MAX = 500;

/** Reads who last edited and moved each line. Runs only when the model proposes a move. */
export const readBoardHistory = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
) {
  const newest = yield* sql<{
    status_id: string;
    command_id: string | null;
    occurred_at: string;
    present: string | null;
    next_deploy: number | null;
  }>`
    SELECT json_extract(payload_json,'$.statusId') AS status_id, command_id, occurred_at,
      json_type(payload_json,'$.status') AS present,
      json_extract(payload_json,'$.status.nextDeploy') AS next_deploy
    FROM orchestration_events
    WHERE aggregate_kind='project' AND stream_id=${projectId}
      AND event_type='project.status-updated'
    ORDER BY sequence DESC LIMIT ${HISTORY_MAX}`;
  const events = newest.toReversed();
  const cut = events.length === HISTORY_MAX;
  const edits = new Map<string, string>();
  const moves = new Map<string, { at: string; nextDeploy: boolean; byApp: boolean }>();
  const tabs = new Map<string, boolean>();
  for (const event of events) {
    const id = event.status_id;
    // Without the events before it, a line's first one may have been a move.
    if (/^(?:mcp-status|status-move):/.test(event.command_id ?? "") || (cut && !tabs.has(id)))
      edits.set(id, event.occurred_at);
    if (event.present !== "object") {
      tabs.delete(id);
      moves.delete(id);
      continue;
    }
    const nextDeploy = event.next_deploy === 1;
    const previous = tabs.get(id);
    if (previous !== undefined && previous !== nextDeploy)
      moves.set(id, {
        at: event.occurred_at,
        nextDeploy,
        byApp: event.command_id?.startsWith(COMMAND) ?? false,
      });
    tabs.set(id, nextDeploy);
  }
  return { edits, moves, ...(cut ? { since: events[0]!.occurred_at } : {}) } satisfies BoardHistory;
});

const COMMAND = "status-model:board:";

/**
 * Writes checked changes one by one, so a refused one never costs the rest. The
 * command id comes from what asked for it, so a retry or a restart cannot repeat it.
 */
export const writeBoardChanges = Effect.fnUntraced(function* <E, R>(input: {
  readonly projectId: ProjectId;
  readonly changes: readonly BoardChange[];
  readonly dispatch: (command: BoardTrackCommand) => Effect.Effect<unknown, E, R>;
}) {
  const written: BoardChange[] = [];
  for (const change of input.changes) {
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const { track, expectedRevision } = change;
    // The engine keeps refusing an id it refused once. A changed line may be tried
    // again, and so may a new agent whose machine could not be verified yet.
    const key = [
      input.projectId,
      ...(track.kind === "add" ? [] : [change.statusId]),
      expectedRevision ?? (track.kind === "add" && track.agents.length ? createdAt : ""),
      change.source,
    ].join("\n");
    const saved = yield* input
      .dispatch({
        type: "project.status.track",
        commandId: CommandId.make(
          COMMAND + NodeCrypto.createHash("sha256").update(key).digest("hex").slice(0, 32),
        ),
        projectId: input.projectId,
        statusId: change.statusId,
        createdAt,
        expectedRevision,
        track,
      })
      .pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logDebug("status board change refused", { statusId: change.statusId, error }).pipe(
            Effect.as(false),
          ),
        ),
      );
    if (saved) written.push(change);
  }
  return written;
});

/** Everything between the model's raw `actions` and the board. Pass the result to `settle`. */
export const applyBoardActions = Effect.fnUntraced(function* <E, R>(input: {
  readonly projectId: ProjectId;
  readonly actions: unknown;
  readonly evidence: readonly BoardEvidence[];
  readonly newer?: readonly BoardEvidence[] | undefined;
  readonly rows: readonly ProjectStatus[];
  readonly newAgents?: readonly NewAgent[] | undefined;
  readonly sql: SqlClient.SqlClient;
  readonly dispatch: (command: BoardTrackCommand) => Effect.Effect<unknown, E, R>;
}) {
  const actions = parseBoardActions(input.actions);
  const history: BoardHistory = actions.some((action) => action.action === "move")
    ? yield* readBoardHistory(input.sql, input.projectId)
    : { edits: new Map(), moves: new Map() };
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  const checked = checkBoardActions({ ...input, actions, history, now });
  const written = yield* writeBoardChanges({
    projectId: input.projectId,
    changes: checked.changes,
    dispatch: input.dispatch,
  });
  return { ...checked, written };
});
