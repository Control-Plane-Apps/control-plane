/** Hides answer marks in the live events of one thread subscription. */
import type { OrchestrationEvent, OrchestrationThreadStreamItem, ThreadId } from "@cp/contracts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  firstQuestion,
  mayAnswer,
  PROJECT_QUESTION_START,
  questionKeys,
  ShownReply,
  shownQuestion,
  shownReply,
} from "./answerMarks.ts";
import type { OrchestrationEngineShape } from "./Services/OrchestrationEngine.ts";

type MessageSent = Extract<OrchestrationEvent, { type: "thread.message-sent" }>;

/**
 * The subscription's items as the user may see them. A snapshot already is.
 * A thread without a question passes through unchanged after one index read, and
 * so does a message that began before the thread's first question.
 * Otherwise it holds one small state per message that is still streaming. The first event it
 * sees of a message costs one read by key. If the message has other text too, the
 * thread's later events are read once, for every message in them.
 */
export const shownThreadStream = (
  sql: SqlClient.SqlClient,
  engine: Pick<OrchestrationEngineShape, "readThreadEvents">,
  threadId: ThreadId,
) => {
  const replies = new Map<string, ShownReply>();
  /** Messages whose text before the first event here could not be told. */
  const unknown = new Set<string>();
  const known = new Set<string>();
  /** Messages that began before the first question. */
  const unchanged = new Set<string>();
  let question: string | null | undefined;
  let sequence = -1;

  const lookUp = (keys: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const wanted = keys.filter((key) => !known.has(key));
      if (wanted.length > 0)
        for (const key of yield* questionKeys(sql, threadId, wanted)) known.add(key);
    });
  const isKey = (key: string) => known.has(key);

  /** Text from before the events read ahead, by message. Null when it cannot be told. */
  const priors = new Map<string, string | null>();
  let readTo = -1;

  const storedText = (messageId: string) =>
    Effect.map(
      sql<{ text: string }>`SELECT text FROM projection_thread_messages
        WHERE message_id = ${messageId} AND thread_id = ${threadId}`,
      (rows) => rows[0]?.text,
    );

  /**
   * The text of a message before `event`, its first event here. Null when it
   * cannot be told. Timestamps cannot tell: several deltas may share one.
   */
  const before = (event: MessageSent) =>
    Effect.gen(function* () {
      const { messageId, text } = event.payload;
      if (event.sequence <= readTo) {
        const prior = priors.get(messageId);
        priors.delete(messageId);
        return prior === undefined ? "" : prior;
      }
      const stored = yield* storedText(messageId);
      if (stored === undefined) return null;
      if (stored === text) return "";
      // Text added from here on, by message. Null once a final text replaced it.
      const added = new Map<string, string | null>([[messageId, text]]);
      let last = event.sequence;
      yield* engine
        .readThreadEvents({
          threadId,
          fromSequenceExclusive: event.sequence,
          toSequenceInclusive: Number.MAX_SAFE_INTEGER,
          limit: Number.MAX_SAFE_INTEGER,
        })
        .pipe(
          Stream.runForEach((next) =>
            Effect.sync(() => {
              last = next.sequence;
              if (next.type !== "thread.message-sent" || next.payload.role === "user") return;
              const { messageId: id, text: more, streaming } = next.payload;
              const all = added.get(id);
              if (all === null) return;
              added.set(id, streaming ? (all ?? "") + more : more ? null : (all ?? ""));
            }),
          ),
        );
      const found = new Map<string, string | null>();
      for (const [id, all] of added) {
        if (id !== messageId && replies.has(id)) continue;
        const whole = all === null ? undefined : id === messageId ? stored : yield* storedText(id);
        const prior =
          all !== null && whole?.endsWith(all) ? whole.slice(0, whole.length - all.length) : null;
        if (prior !== "") found.set(id, prior);
      }
      const prior = found.get(messageId);
      found.delete(messageId);
      priors.clear();
      for (const [id, text] of found) priors.set(id, text);
      readTo = last;
      return prior === undefined ? "" : prior;
    }).pipe(
      sql.withTransaction,
      Effect.orElseSucceed(() => null),
    );

  /** Whether `event`'s message can hold an answer. When in doubt it can. */
  const canAnswer = ({ payload: { messageId, streaming } }: MessageSent) =>
    Effect.gen(function* () {
      if (question === null) return false;
      if (replies.has(messageId)) return true;
      if (unchanged.has(messageId)) {
        if (!streaming) unchanged.delete(messageId);
        return false;
      }
      question ??= yield* firstQuestion(sql, threadId);
      const can = yield* mayAnswer(sql, messageId, question);
      if (!can && streaming && question !== null) unchanged.add(messageId);
      return can;
    }).pipe(Effect.orElseSucceed(() => true));

  const show = (event: MessageSent) =>
    Effect.gen(function* () {
      const { messageId, text, streaming } = event.payload;
      if (!(yield* canAnswer(event))) return text;
      if (!streaming && text) {
        // The final text replaces everything streamed before it.
        replies.delete(messageId);
        const whole = new ShownReply();
        yield* lookUp(whole.keysIn(text));
        whole.add(text, isKey, true);
        return whole.shown;
      }
      let reply = replies.get(messageId);
      if (!reply) {
        reply = new ShownReply();
        const prior = yield* before(event);
        if (prior === null) unknown.add(messageId);
        else {
          yield* lookUp(reply.keysIn(prior));
          reply.add(prior, isKey);
        }
        replies.set(messageId, reply);
      }
      if (streaming) {
        yield* lookUp(reply.keysIn(text));
        return reply.add(text, isKey);
      }
      replies.delete(messageId);
      if (unknown.delete(messageId)) {
        // `reply` lacks the start, so send the stored reply instead of it.
        const stored = yield* Effect.orElseSucceed(storedText(messageId), () => undefined);
        return stored ? yield* shownReply(sql, threadId, stored) : "";
      }
      yield* lookUp(reply.keysIn(""));
      // Empty means "keep what was streamed", unless some of it was held back.
      return reply.add("", isKey, true) ? reply.shown : "";
    });

  const item = (
    entry: OrchestrationThreadStreamItem,
  ): Effect.Effect<OrchestrationThreadStreamItem> => {
    if (entry.kind !== "event" || entry.event.type !== "thread.message-sent")
      return Effect.succeed(entry);
    const { event } = entry;
    // The client ignores a repeated event, and it must not count twice here.
    if (event.sequence <= sequence) return Effect.succeed(entry);
    sequence = event.sequence;
    const withText = (text: string) =>
      text === event.payload.text
        ? entry
        : { ...entry, event: { ...event, payload: { ...event.payload, text } } };
    if (event.payload.role !== "user") return Effect.map(show(event), withText);
    // Look again at the next message, now that the thread may have its first question.
    if (question === null && event.payload.text.startsWith(PROJECT_QUESTION_START))
      question = undefined;
    return Effect.succeed(withText(shownQuestion(event.payload.messageId, event.payload.text)));
  };

  return <E, R>(stream: Stream.Stream<OrchestrationThreadStreamItem, E, R>) =>
    stream.pipe(
      Stream.mapArrayEffect((items: Arr.NonEmptyReadonlyArray<OrchestrationThreadStreamItem>) =>
        Effect.forEach(items, item),
      ),
    );
};
