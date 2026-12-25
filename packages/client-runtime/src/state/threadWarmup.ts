import {
  type EnvironmentId,
  isArchivedAssistant,
  isGlobalAssistant,
  isRetiredAssistant,
  type ThreadId,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { ThreadSnapshotLoader } from "./threadSnapshotHttp.ts";

// Fork-owned. Saves a first copy of the threads the user switches between most,
// so opening one paints from disk instead of waiting for the server.

/**
 * The Assistant's thread, then each Project's coordinator, most recently active
 * first. Archived and retired Projects are left out.
 */
export function selectCoordinatorThreads<T extends EnvironmentThreadShell>(
  projects: ReadonlyArray<EnvironmentProject>,
  threads: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const ranks = new Map<string, number>();
  for (const project of projects) {
    if (project.assistant == null) continue;
    if (isArchivedAssistant(project) || isRetiredAssistant(project)) continue;
    ranks.set(
      `${project.environmentId}:${project.assistant.coordinatorThreadId}`,
      isGlobalAssistant(project) ? 0 : 1,
    );
  }
  if (ranks.size === 0) return [];
  const rank = (thread: T) => ranks.get(`${thread.environmentId}:${thread.id}`);
  return threads
    .filter((thread) => thread.archivedAt === null && rank(thread) !== undefined)
    .sort(
      (left, right) => rank(left)! - rank(right)! || right.updatedAt.localeCompare(left.updatedAt),
    );
}

/**
 * Saves the latest turns of each thread that has no saved copy yet, one at a
 * time. A thread with a copy costs the server nothing, and nothing stays in
 * memory: opening the thread reads the copy and catches up as usual.
 *
 * Fails when the environment has no session, so the caller can try again after
 * the next connection.
 */
export const saveMissingThreadCopies = Effect.fn("clientRuntime.state.saveMissingThreadCopies")(
  function* (input: {
    readonly environmentId: EnvironmentId;
    readonly threadIds: ReadonlyArray<ThreadId>;
    readonly turnLimit: number;
  }) {
    const cache = yield* EnvironmentCacheStore;
    const loader = yield* ThreadSnapshotLoader;
    const supervisor = yield* EnvironmentSupervisor;
    const hasCopy = (threadId: ThreadId) =>
      cache.loadThread(input.environmentId, threadId).pipe(Effect.map(Option.isSome));

    for (const threadId of input.threadIds) {
      if (yield* hasCopy(threadId)) continue;
      const session = yield* SubscriptionRef.get(supervisor.session).pipe(
        Effect.flatMap(Effect.fromOption),
      );
      const prepared = yield* SubscriptionRef.get(supervisor.prepared).pipe(
        Effect.flatMap(Effect.fromOption),
      );
      const config = yield* session.initialConfig;
      // Without turn windows this would download whole histories.
      if (config.threadSnapshotPagination !== true) return;
      const snapshot = yield* loader.load(
        prepared,
        threadId,
        { turnLimit: input.turnLimit },
        config.reasoningMessages === true,
      );
      // The user may have opened the thread meanwhile. Its own copy is newer.
      if (Option.isNone(snapshot) || (yield* hasCopy(threadId))) continue;
      yield* cache.saveThread(input.environmentId, snapshot.value);
    }
  },
);
