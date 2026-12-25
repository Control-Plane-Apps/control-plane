/** Hides answer marks in the live events of one thread subscription. */
import type { OrchestrationEvent, OrchestrationThreadStreamItem, ThreadId } from "@cp/contracts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { questionKeys, ShownReply, shownQuestion } from "./answerMarks.ts";
import type { OrchestrationEngineShape } from "./Services/OrchestrationEngine.ts";

type MessageSent = Extract<OrchestrationEvent, { type: "thread.message-sent" }>;

/**
 * The subscription's items as the user may see them. A snapshot already is.
 * Holds one small state per message that is still streaming. The first event it
 * sees of a message costs one read by key. Only a message that was already
 * streaming then also costs a read of the thread's events after that one.
 */
export const shownThreadStream = (
  sql: SqlClient.SqlClient,
  engine: Pick<OrchestrationEngineShape, "readThreadEvents">,
  threadId: ThreadId,
) => {
  const replies = new Map<string, ShownReply>();
  const known = new Set<string>();
  let sequence = -1;

  const lookUp = (keys: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const unknown = keys.filter((key) => !known.has(key));
      if (unknown.length > 0)
        for (const key of yield* questionKeys(sql, threadId, unknown)) known.add(key);
    });
  const isKey = (key: string) => known.has(key);

  /** The stored text of a message before `event`. */
  const before = (event: MessageSent) =>
    Effect.gen(function* () {
      const { messageId, text, createdAt, streaming } = event.payload;
      const row = yield* sql<{ text: string; createdAt: string }>`
        SELECT text, created_at AS "createdAt" FROM projection_thread_messages
        WHERE message_id = ${messageId} AND thread_id = ${threadId}`;
      if (!row[0] || (streaming && row[0].createdAt === createdAt)) return "";
      const later = yield* engine
        .readThreadEvents({
          threadId,
          fromSequenceExclusive: event.sequence,
          toSequenceInclusive: Number.MAX_SAFE_INTEGER,
          limit: Number.MAX_SAFE_INTEGER,
        })
        .pipe(
          Stream.runFold(
            () => "",
            (all, next) =>
              next.type === "thread.message-sent" &&
              next.payload.messageId === messageId &&
              next.payload.streaming
                ? all + next.payload.text
                : all,
          ),
        );
      const added = text + later;
      return row[0].text.endsWith(added)
        ? row[0].text.slice(0, row[0].text.length - added.length)
        : "";
    }).pipe(
      sql.withTransaction,
      Effect.orElseSucceed(() => ""),
    );

  const show = (event: MessageSent) =>
    Effect.gen(function* () {
      const { messageId, text, streaming } = event.payload;
      let reply = replies.get(messageId);
      if (!reply) {
        reply = new ShownReply();
        const prior = yield* before(event);
        yield* lookUp(reply.keysIn(prior));
        reply.add(prior, isKey);
        replies.set(messageId, reply);
      }
      if (streaming) {
        yield* lookUp(reply.keysIn(text));
        return reply.add(text, isKey);
      }
      replies.delete(messageId);
      if (text) {
        // The final text replaces everything streamed before it.
        const whole = new ShownReply();
        yield* lookUp(whole.keysIn(text));
        whole.add(text, isKey, true);
        return whole.shown;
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
    return event.payload.role === "user"
      ? Effect.succeed(withText(shownQuestion(event.payload.messageId, event.payload.text)))
      : Effect.map(show(event), withText);
  };

  return <E, R>(stream: Stream.Stream<OrchestrationThreadStreamItem, E, R>) =>
    stream.pipe(
      Stream.mapArrayEffect((items: Arr.NonEmptyReadonlyArray<OrchestrationThreadStreamItem>) =>
        Effect.forEach(items, item),
      ),
    );
};
