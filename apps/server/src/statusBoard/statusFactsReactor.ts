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
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { addStatusProgressSink, type RoutedPullRequestChange } from "./linkedProgress.ts";
import {
  pullRequestFactCommand,
  pullRequestFacts,
  readPullRequestBaseline,
  recordedPullRequest,
  threadPullRequestKey,
  type PullRequestState,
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
  let startedAtMs = 0;
  let baseline = new Map<string, PullRequestState | null>();

  const onPullRequest = Effect.fn("StatusFacts.onPullRequest")(function* (
    change: RoutedPullRequestChange,
  ) {
    const { current, route } = change;
    if (current.source === "stack-dismissed") return;
    // This server's own agents are compared with their stored state instead.
    if (change.baseline && change.machineId === null) return;
    const key = threadPullRequestKey(change.threadId, current);
    let previous: PullRequestState | null = change.previous?.snapshot ?? null;
    if (!change.baseline && change.previous === null) {
      if (baseline.has(key)) previous = baseline.get(key)!;
      // Linked before this start and never seen: its state is old, not news.
      else if (Date.parse(current.linkedAt) < startedAtMs) return;
    }
    if (current.snapshot) baseline.delete(key);
    if (route.kind !== "routed") return;
    for (const statusId of route.statusIds) {
      if (change.baseline) {
        // Nothing says when this happened, except that the line does not say it yet.
        previous = yield* recordedPullRequest(sql, change.projectId, statusId, current);
        if (!previous) continue;
      }
      for (const fact of pullRequestFacts(previous, current.snapshot)) {
        const commandId = yield* pullRequestFactCommand(
          sql,
          change.projectId,
          statusId,
          current,
          fact,
        );
        if (commandId)
          yield* recordFact(engine, sql, {
            projectId: change.projectId,
            statusId,
            commandId,
            text: fact.text,
            at: change.at,
          });
      }
    }
  });

  const worker = yield* makeDrainableWorker((change: RoutedPullRequestChange) =>
    onPullRequest(change).pipe(quietly("pull request")),
  );

  const start = Effect.gen(function* () {
    startedAtMs = yield* Clock.currentTimeMillis;
    baseline = yield* readPullRequestBaseline(sql);
    yield* addStatusProgressSink({
      pullRequest: (change) => worker.enqueue(change).pipe(Effect.asVoid),
    });
  }).pipe(quietly("start"));

  return { start, drain: worker.drain } satisfies StatusFactsShape;
});

export const layer = Layer.effect(StatusFactsReactor, make);
