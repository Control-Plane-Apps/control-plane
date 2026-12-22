/**
 * Records what happened to a line's pull requests in its history. No model
 * takes part. Each state is recorded once, under an ID its receipt keeps
 * across restarts, and missing data records nothing.
 *
 * @module statusFactsReactor
 */
import { makeDrainableWorker } from "@cp/shared/DrainableWorker";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { addStatusProgressSink, type RoutedPullRequestChange } from "./linkedProgress.ts";
import {
  hasOtherPullRequests,
  pullRequestFactCommand,
  pullRequestFacts,
  pullRequestKey,
  readPullRequestBaseline,
  recordedPullRequest,
  threadPullRequestKey,
  type PullRequestState,
  type SeenPullRequest,
} from "./pullRequestFacts.ts";
import { quietly, recordFact } from "./statusFact.ts";

interface StatusFactsShape {
  readonly start: Effect.Effect<void, never, Scope.Scope>;
  readonly drain: Effect.Effect<void>;
}

export const StatusFactsReactor = Context.Reference<StatusFactsShape>(
  "cp/statusBoard/StatusFactsReactor",
  { defaultValue: () => ({ start: Effect.void, drain: Effect.void }) },
);

export const make = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const sql = yield* SqlClient.SqlClient;
  const scope = yield* Effect.scope;
  let startedAtMs = 0;
  let baseline = new Map<string, PullRequestState | null>();

  /** When each pull request was last read from its host, by whichever agent. */
  const readAt = new Map<string, number>();
  /** Failing checks a line could not say yet, with the newest state seen since. */
  const held = new Map<string, SeenPullRequest>();

  const record: (
    projectId: string,
    statusId: string,
    seen: SeenPullRequest,
    previous: PullRequestState | null,
    at: string,
  ) => Effect.Effect<void, SqlError> = Effect.fnUntraced(
    function* (projectId, statusId, seen, previous, at) {
      const key = `${projectId}\n${statusId}\n${pullRequestKey(seen)}`;
      if (held.has(key)) held.set(key, seen);
      const several = yield* hasOtherPullRequests(sql, projectId, statusId, seen);
      for (const fact of pullRequestFacts(previous, seen.snapshot, several)) {
        const next = yield* pullRequestFactCommand(sql, projectId, statusId, seen, fact, at);
        if (!next) continue;
        if (next.commandId !== undefined) {
          const { commandId } = next;
          yield* recordFact(engine, sql, { projectId, statusId, commandId, text: fact.text, at });
        } else if (!held.has(key)) {
          held.set(key, seen);
          const wait = Math.max(0, next.againAt - (yield* Clock.currentTimeMillis));
          yield* Effect.sleep(wait).pipe(
            Effect.andThen(worker.enqueue(sayHeld(key, projectId, statusId))),
            Effect.forkIn(scope),
          );
        }
      }
    },
  );

  /** The hour is over: end on the true state, not on an old one. */
  const sayHeld = (key: string, projectId: string, statusId: string) =>
    Effect.gen(function* () {
      const seen = held.get(key);
      held.delete(key);
      if (seen?.snapshot?.state !== "open" || seen.snapshot.checksState !== "failing") return;
      const { checksState: _failing, ...before } = seen.snapshot;
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* record(projectId, statusId, seen, before, at);
    }).pipe(quietly("held checks"));

  /** Another agent already read this pull request later. A merge is true however old. */
  const isBehind = (seen: SeenPullRequest) => {
    if (!seen.snapshot) return false;
    const key = pullRequestKey(seen);
    const at = Date.parse(seen.snapshot.syncedAt);
    const newest = readAt.get(key) ?? at;
    readAt.set(key, Math.max(newest, at));
    return at < newest && seen.snapshot.state !== "merged";
  };

  const onPullRequest = Effect.fn("StatusFacts.onPullRequest")(function* (
    change: RoutedPullRequestChange,
  ) {
    const { current, route, projectId, at } = change;
    // A stack link belongs to a sibling, whose own agent reports it.
    if (current.source === "stack" || current.source === "stack-dismissed") return;
    const key = threadPullRequestKey(change.threadId, current);
    let previous: PullRequestState | null = change.previous?.snapshot ?? null;
    if (!change.baseline && change.previous === null) {
      if (baseline.has(key)) previous = baseline.get(key)!;
      // Linked before this start and never seen: its state is old, not news.
      else if (Date.parse(current.linkedAt) < startedAtMs) return;
    }
    if (current.snapshot) baseline.delete(key);
    if (isBehind(current) || route.kind !== "routed") return;
    for (const statusId of route.statusIds) {
      if (change.baseline) {
        // Nothing says when this happened, except that the line does not say it yet.
        previous = yield* recordedPullRequest(sql, projectId, statusId, current);
        if (!previous) continue;
      }
      yield* record(projectId, statusId, current, previous, at);
    }
  });

  const worker = yield* makeDrainableWorker((step: Effect.Effect<void>) => step);

  const start = Effect.gen(function* () {
    startedAtMs = yield* Clock.currentTimeMillis;
    baseline = yield* readPullRequestBaseline(sql);
    yield* addStatusProgressSink({
      pullRequest: (change) => worker.enqueue(onPullRequest(change).pipe(quietly("pull request"))),
    });
  }).pipe(quietly("start"));

  return { start, drain: worker.drain } satisfies StatusFactsShape;
});

export const layer = Layer.effect(StatusFactsReactor, make);
