import type { OrchestrationShellStreamItem } from "@cp/contracts";
import type * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

export interface ShellLiveBatchOptions<A> {
  readonly maxItems: number;
  /** Longest wait before a batch holding anything not throttled is emitted. */
  readonly window: Duration.Duration;
  /** Minimum spacing between two batches that carry the same throttled key. */
  readonly throttleWindow: Duration.Duration;
  /** Key for items that may be throttled, such as a streaming thread. Undefined never waits. */
  readonly throttleKey: (item: A) => string | undefined;
}

/**
 * Batch a live queue like `Stream.groupedWithin(maxItems, window)`, except
 * that a batch holding only items whose key went out less than
 * `throttleWindow` ago waits until that spacing has passed. The first item of
 * a quiet key and every unkeyed item still go out within `window`.
 *
 * Batches stay in queue order, so per-batch coalescing keeps increasing
 * sequences, and the last items always go out (trailing flush) because the
 * wait is bounded by `throttleWindow` rather than by further input.
 */
export const batchShellLiveQueue = <A, E>(
  queue: Queue.Dequeue<A, E>,
  options: ShellLiveBatchOptions<A>,
): Stream.Stream<Arr.NonEmptyReadonlyArray<A>, Exclude<E, Cause.Done>> => {
  const windowMs = Duration.toMillis(options.window);
  const throttleMs = Duration.toMillis(options.throttleWindow);
  return Stream.fromPull(
    Effect.sync(() => {
      const lastSentAt = new Map<string, number>();
      // A failure seen after a batch has started is raised on the next pull,
      // so the items already taken are not lost.
      let pendingFailure: Cause.Cause<E> | undefined;

      const deadlineFor = (items: ReadonlyArray<A>, startedAt: number) => {
        let throttledUntil = Number.POSITIVE_INFINITY;
        for (const item of items) {
          const key = options.throttleKey(item);
          const sentAt = key === undefined ? undefined : lastSentAt.get(key);
          if (sentAt === undefined || startedAt - sentAt >= throttleMs) {
            return startedAt + windowMs;
          }
          throttledUntil = Math.min(throttledUntil, sentAt + throttleMs);
        }
        return Math.max(startedAt + windowMs, throttledUntil);
      };

      return Effect.gen(function* () {
        if (pendingFailure !== undefined) return yield* Effect.failCause(pendingFailure);
        const items: Array<A> = yield* Queue.takeBetween(queue, 1, options.maxItems);
        const startedAt = yield* Clock.currentTimeMillis;
        while (items.length < options.maxItems) {
          const remaining = deadlineFor(items, startedAt) - (yield* Clock.currentTimeMillis);
          if (remaining <= 0) break;
          const next = yield* Queue.takeBetween(queue, 1, options.maxItems - items.length).pipe(
            Effect.timeoutOption(Duration.millis(remaining)),
            Effect.exit,
          );
          if (Exit.isFailure(next)) {
            pendingFailure = next.cause;
            break;
          }
          if (Option.isNone(next.value)) break;
          items.push(...next.value.value);
        }
        const sentAt = yield* Clock.currentTimeMillis;
        for (const item of items) {
          const key = options.throttleKey(item);
          if (key !== undefined) lastSentAt.set(key, sentAt);
        }
        if (lastSentAt.size > 1_000) {
          for (const [key, at] of lastSentAt) {
            if (sentAt - at >= throttleMs) lastSentAt.delete(key);
          }
        }
        // Stream.fromPull treats the returned array as one chunk of elements;
        // this stream's single element per pull is the whole batch.
        const batch = items as unknown as Arr.NonEmptyReadonlyArray<A>;
        return [batch] as const;
      });
    }),
  ) as Stream.Stream<Arr.NonEmptyReadonlyArray<A>, Exclude<E, Cause.Done>>;
};

/**
 * Remembers the last thread shell sent on one subscription so an upsert that
 * changes nothing the client can see is not sent again. Removal forgets it.
 *
 * While the session runs, every streamed piece and tool update moves
 * `updatedAt`, so a change of that time alone is not sent either. Leaving
 * "running" changes the status, so the next row always goes out with the
 * current time. Outside a running session the time still counts: clients match
 * a linked agent's finished plan by its exact `updatedAt`.
 */
export const makeUnchangedThreadFilter = () => {
  const lastSent = new Map<string, string>();
  return (
    items: ReadonlyArray<OrchestrationShellStreamItem>,
  ): ReadonlyArray<OrchestrationShellStreamItem> =>
    items.filter((item) => {
      if (item.kind === "snapshot") lastSent.clear();
      if (item.kind === "thread-removed") {
        lastSent.delete(item.threadId);
        return true;
      }
      if (item.kind !== "thread-upserted") return true;
      const { thread } = item;
      const encoded = JSON.stringify(
        thread.session?.status === "running" ? { ...thread, updatedAt: undefined } : thread,
      );
      if (lastSent.get(item.thread.id) === encoded) return false;
      lastSent.set(item.thread.id, encoded);
      return true;
    });
};
