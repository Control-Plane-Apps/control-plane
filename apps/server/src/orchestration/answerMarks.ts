/**
 * The lines a Project coordinator puts around its answer to another Project's
 * coordinator, and the one rule for what counts as such a line. Reading the
 * answer and hiding the lines from the user both use it, so they never
 * disagree. Stored text keeps the lines: the server finds the answer in it.
 *
 * A mark is a whole line of its own, outside a code block or quote. Only a mark
 * whose key belongs to a question in the same thread is ever hidden.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

export const ANSWER_KEY_LENGTH = 8;
const MARK_LINE = /^ {0,3}\[(\/?)answer ([^\s\]]{8})\][ \t]*\r?$/;
const ANY_MARK = /\[\/?answer ([^\s\]]{8})\]/g;
/** "answer " alone is an ordinary word, so only the bracket form counts as a possible mark. */
const MAY_HAVE_MARK = /\[\/?answer /;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

export const answerKey = (questionId: string) => questionId.slice(-ANSWER_KEY_LENGTH);

export const answerMarks = (questionId: string) => {
  const key = answerKey(questionId);
  return { open: `[answer ${key}]`, close: `[/answer ${key}]` };
};

/** Starts every question between Project coordinators. */
export const PROJECT_QUESTION_START = 'Question from the coordinator of the Project "';

/** Tells the asked coordinator's model how to mark its answer. */
export const answerRule = (questionId: string) => {
  const { open, close } = answerMarks(questionId);
  return `When this turn ends, only the part of your reply between these two lines goes back to it, once:\n${open}\n${close}\nPut the whole answer between them and nothing about other work. Each must be a line of its own, outside any code block or quote. Without them it is told only that there is no separate answer. Do not send the answer with cp_thread_send.`;
};

/** What the user reads in place of `answerRule`. */
export const SHOWN_ANSWER_RULE = "The answer goes back to it once, when this turn ends.";

/** A question as the user sees it, without the instructions about marks. */
export const shownQuestion = (messageId: string, text: string) =>
  text.startsWith(PROJECT_QUESTION_START)
    ? text.replace(answerRule(messageId), () => SHOWN_ANSWER_RULE)
    : text;

const SOME_KEY = "????????";

/** SQL for a message's text without what is hidden, to search in. Approximate for replies. */
export const searchedText = (sql: SqlClient.SqlClient) => sql`CASE
  WHEN messages.role != 'user'
    THEN replace(replace(messages.text, '[answer ', char(10)), '[/answer ', char(10))
  WHEN substr(messages.text, 1, ${PROJECT_QUESTION_START.length}) = ${PROJECT_QUESTION_START}
    THEN replace(messages.text,
      replace(${answerRule(SOME_KEY)}, ${SOME_KEY}, substr(messages.message_id, ${-ANSWER_KEY_LENGTH})),
      ${SHOWN_ANSWER_RULE})
  ELSE messages.text END`;

type Fence = { readonly char: string; readonly length: number } | null;

const nextFence = (fence: Fence, line: string): Fence => {
  const [, run, rest] = FENCE.exec(line) ?? [];
  if (run === undefined || rest === undefined) return fence;
  const char = run[0]!;
  if (fence)
    return char === fence.char && run.length >= fence.length && rest.trim() === "" ? null : fence;
  return char === "`" && rest.includes("`") ? null : { char, length: run.length };
};

const markOf = (fence: Fence, line: string) => {
  const mark = fence ? null : MARK_LINE.exec(line);
  return mark ? { closes: mark[1] === "/", key: mark[2]! } : null;
};

/** The marked answer in `reply`. Null unless exactly one is complete and has text. */
export const markedAnswer = (questionId: string, reply: string) => {
  const key = answerKey(questionId);
  let fence: Fence = null;
  let start: number | null = null;
  let answer: string | null = null;
  let at = 0;
  for (const line of reply.split("\n")) {
    const mark = markOf(fence, line);
    if (mark?.key === key) {
      if (mark.closes) {
        if (start === null || answer !== null) return null;
        answer = reply.slice(start, at);
      } else {
        if (start !== null) return null;
        start = at + line.length + 1;
      }
    } else fence = nextFence(fence, line);
    at += line.length + 1;
  }
  return answer?.trim() || null;
};

/** Whether more text could still turn `line` into a mark. */
const mayBecomeMark = (line: string) => {
  const text = line.replace(/^ {0,3}/, "");
  return ["[answer ", "[/answer "].some((start) =>
    text.length <= start.length
      ? start.startsWith(text)
      : text.startsWith(start) &&
        /^[^\s\]]{0,8}$|^[^\s\]]{8}\][ \t]*\r?$/.test(text.slice(start.length)),
  );
};

/**
 * Shows a reply without its mark lines as it streams. What it has shown only
 * ever grows, and the start of a possible mark waits until the line is clear.
 */
export class ShownReply {
  shown = "";
  private line = "";
  /** Part of the current line is already shown, so it can no longer be a mark. */
  private lineShown = false;
  private fence: Fence = null;

  /** Keys in `delta` that decide what is shown next. Look them up before `add`. */
  keysIn(delta: string): ReadonlyArray<string> {
    if (this.lineShown && !delta.includes("\n")) return [];
    const text = this.line + delta;
    return MAY_HAVE_MARK.test(text) ? [...text.matchAll(ANY_MARK)].map((match) => match[1]!) : [];
  }

  /** Adds `delta` and returns the text to show after what was shown before. */
  add(delta: string, isKey: (key: string) => boolean, final = false): string {
    let added = "";
    const parts = delta.split("\n");
    parts.forEach((part, index) => {
      const ends = index < parts.length - 1;
      this.line += part;
      const mark = ends || final ? markOf(this.fence, this.line) : null;
      if (mark && isKey(mark.key)) {
        // An empty line keeps the text on both sides in separate paragraphs.
        if (ends && (this.shown || added)) added += "\n";
      } else if (ends || final || this.lineShown || this.fence || !mayBecomeMark(this.line)) {
        added += this.lineShown ? part : this.line;
        if (ends) {
          added += "\n";
          this.fence = nextFence(this.fence, this.line);
        } else if (this.line) this.lineShown = true;
      }
      if (ends) {
        this.line = "";
        this.lineShown = false;
      }
    });
    this.shown += added;
    return added;
  }
}

/** `text` without mark lines. `partial` text can end inside one, which is left out. */
export const withoutMarks = (text: string, isKey: (key: string) => boolean, partial = false) => {
  if (!partial && !MAY_HAVE_MARK.test(text)) return text;
  const reply = new ShownReply();
  reply.add(text, isKey, !partial);
  return reply.shown;
};

/** Reads a thread's index of user messages, and the text only of those whose key is asked for. */
export const questionKeyRows = (
  sql: SqlClient.SqlClient,
  threadId: string,
  keys: ReadonlyArray<string>,
) => sql<{ key: string }>`
  SELECT substr(m.message_id, ${-ANSWER_KEY_LENGTH}) AS key
  FROM projection_thread_messages m INDEXED BY idx_projection_thread_messages_user_requests
  WHERE m.thread_id = ${threadId} AND m.role = 'user'
    AND substr(m.message_id, ${-ANSWER_KEY_LENGTH}) IN ${sql.in([...new Set(keys)])}
    AND substr(m.text, 1, ${PROJECT_QUESTION_START.length}) = ${PROJECT_QUESTION_START}`;

/** Which of `keys` belong to a question in this thread. */
export const questionKeys = (
  sql: SqlClient.SqlClient,
  threadId: string,
  keys: ReadonlyArray<string>,
): Effect.Effect<ReadonlySet<string>> =>
  keys.length === 0
    ? Effect.succeed(new Set())
    : questionKeyRows(sql, threadId, keys).pipe(
        Effect.map((rows) => new Set(rows.map((row) => row.key))),
        // Better to hide a line that looks like a mark than to show a real one.
        Effect.orElseSucceed(() => new Set(keys)),
      );

/** Most keys looked up for one preview, so a reply full of made-up marks stays cheap. */
export const PREVIEW_KEY_LIMIT = 32;

/**
 * Which marks to hide in a preview's source. Null, without a read, when it has
 * none. Past the limit every mark is hidden, since a real one must not show.
 */
export const previewMarks = (sql: SqlClient.SqlClient, threadId: string, source: string) => {
  const keys = [...new Set(new ShownReply().keysIn(source))];
  if (keys.length === 0) return Effect.succeed(null);
  const checked = keys.slice(0, PREVIEW_KEY_LIMIT);
  return Effect.map(
    questionKeys(sql, threadId, checked),
    (known) => (key: string) => known.has(key) || !checked.includes(key),
  );
};

/** The thread's oldest question, or null. Reads message text only for requests that want a reply. */
export const firstQuestion = (sql: SqlClient.SqlClient, threadId: string) =>
  Effect.map(
    sql<{ id: string }>`
      SELECT m.message_id AS id
      FROM projection_thread_messages m INDEXED BY idx_projection_thread_messages_user_requests
      WHERE m.thread_id = ${threadId} AND m.role = 'user'
        AND json_extract(m.source_json, '$.replyTo') IS NOT NULL
        AND substr(m.text, 1, ${PROJECT_QUESTION_START.length}) = ${PROJECT_QUESTION_START}
      ORDER BY m.rowid LIMIT 1`,
    (rows) => rows[0]?.id ?? null,
  );

/**
 * Whether a message began after a question, so it may hold an answer. Only then
 * is anything held back while it streams. Uses the order of storing, not time,
 * so a snapshot and a live subscription always agree on it.
 */
export const mayAnswer = (sql: SqlClient.SqlClient, messageId: string, question: string | null) =>
  question === null
    ? Effect.succeed(false)
    : Effect.map(
        sql<{ after: number }>`
          SELECT m.rowid > q.rowid AS after
          FROM projection_thread_messages m, projection_thread_messages q
          WHERE m.message_id = ${messageId} AND q.message_id = ${question}`,
        (rows) => rows[0]?.after !== 0,
      );

interface ShownMessage {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly streaming: boolean;
}

/** One thread's messages as the user may see them. Without a possible mark it reads nothing. */
export const shownMessages = <M extends ShownMessage>(
  sql: SqlClient.SqlClient,
  threadId: string,
  messages: ReadonlyArray<M>,
): Effect.Effect<ReadonlyArray<M>> =>
  Effect.gen(function* () {
    const keys = yield* questionKeys(
      sql,
      threadId,
      messages.flatMap((message) =>
        message.role === "user" ? [] : new ShownReply().keysIn(message.text),
      ),
    );
    let changed = false;
    const shown: Array<M> = [];
    for (const message of messages) {
      let text =
        message.role === "user"
          ? shownQuestion(message.id, message.text)
          : withoutMarks(message.text, (key) => keys.has(key), message.streaming);
      if (message.streaming && message.role !== "user" && text !== message.text) {
        const answers = yield* firstQuestion(sql, threadId).pipe(
          Effect.flatMap((question) => mayAnswer(sql, message.id, question)),
          Effect.orElseSucceed(() => true),
        );
        if (!answers) text = message.text;
      }
      if (text !== message.text) changed = true;
      shown.push(text === message.text ? message : { ...message, text });
    }
    return changed ? shown : messages;
  });

/** One reply as the user may see it, for text that goes to another agent or a summary. */
export const shownReply = (sql: SqlClient.SqlClient, threadId: string, text: string) =>
  Effect.map(questionKeys(sql, threadId, new ShownReply().keysIn(text)), (keys) =>
    withoutMarks(text, (key) => keys.has(key)),
  );
