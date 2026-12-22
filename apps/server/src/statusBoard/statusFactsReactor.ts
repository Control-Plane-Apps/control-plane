/**
 * Records what happened to a line's pull requests in its history. No model
 * takes part. Each state is recorded once, under an ID its receipt keeps
 * across restarts, and missing data records nothing.
 *
 * @module statusFactsReactor
 */
import { ProjectId } from "@cp/contracts";
import { makeDrainableWorker } from "@cp/shared/DrainableWorker";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { forkParked } from "../serverActivation.ts";
import { addStatusProgressSink, type RoutedPullRequestChange } from "./linkedProgress.ts";
import {
  factLines,
  linesWithPullRequest,
  pullRequestFactCommand,
  pullRequestFacts,
  readPullRequestBaseline,
  recordedPullRequest,
  recordedPullRequests,
  threadPullRequestKey,
  type LinePullRequest,
  type PullRequestState,
  type SeenPullRequest,
} from "./pullRequestFacts.ts";
import { quietly, recordFact } from "./statusFact.ts";

interface StatusFactsShape {
  readonly start: Effect.Effect<void, never, Scope.Scope>;
  /** Ask about every open pull request on a visible line now. */
  readonly watch: Effect.Effect<void>;
  readonly drain: Effect.Effect<void>;
}

export const StatusFactsReactor = Context.Reference<StatusFactsShape>(
  "cp/statusBoard/StatusFactsReactor",
  { defaultValue: () => ({ start: Effect.void, watch: Effect.void, drain: Effect.void }) },
);

export const make = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const sql = yield* SqlClient.SqlClient;
  const pullRequests = yield* PullRequestService.PullRequestService;
  let startedAtMs = 0;
  let baseline = new Map<string, PullRequestState | null>();

  const record = Effect.fnUntraced(function* (
    projectId: string,
    statusId: string,
    seen: SeenPullRequest,
    previous: PullRequestState | null,
    at: string,
  ) {
    for (const fact of pullRequestFacts(previous, seen.snapshot)) {
      const commandId = yield* pullRequestFactCommand(sql, projectId, statusId, seen, fact);
      if (commandId)
        yield* recordFact(engine, sql, { projectId, statusId, commandId, text: fact.text, at });
    }
  });

  /** For a sighting with no history of its own: say only what the line does not say yet. */
  const catchUp = Effect.fnUntraced(function* (
    projectId: string,
    statusId: string,
    seen: SeenPullRequest,
    at: string,
  ) {
    const said = yield* recordedPullRequest(sql, projectId, statusId, seen);
    if (said) yield* record(projectId, statusId, seen, said, at);
  });

  const onPullRequest = Effect.fn("StatusFacts.onPullRequest")(function* (
    change: RoutedPullRequestChange,
  ) {
    const { current, route, projectId, at } = change;
    if (current.source === "stack-dismissed") return;
    const key = threadPullRequestKey(change.threadId, current);
    let previous: PullRequestState | null = change.previous?.snapshot ?? null;
    // Nothing says when this happened, so it is news only to a line that says otherwise.
    let undated = change.baseline;
    if (!undated && change.previous === null) {
      if (baseline.has(key)) previous = baseline.get(key)!;
      else undated = Date.parse(current.linkedAt) < startedAtMs;
    }
    if (current.snapshot) baseline.delete(key);
    const own = route.kind === "routed" ? route.statusIds : [];
    // A release worker that merges another agent's work reports on that agent's line.
    const having = yield* linesWithPullRequest(sql, projectId, current);
    for (const statusId of having.length ? having : own)
      yield* undated || !own.includes(statusId)
        ? catchUp(projectId, statusId, current, at)
        : record(projectId, statusId, current, previous, at);
  });

  const worker = yield* makeDrainableWorker((step: Effect.Effect<void>) => step);

  /**
   * Ask the host about open pull requests on visible lines. A merge usually
   * comes after the author's agent is finished, when nothing else asks often.
   */
  const watch = Effect.gen(function* () {
    const open = new Map<
      string,
      {
        readonly pullRequest: LinePullRequest;
        readonly lines: { projectId: string; statusId: string }[];
      }
    >();
    for (const line of yield* factLines(sql))
      for (const [key, pullRequest] of yield* recordedPullRequests(
        sql,
        line.projectId,
        line.statusId,
      )) {
        if (pullRequest.state !== "open") continue;
        const entry = open.get(key) ?? { pullRequest, lines: [] };
        entry.lines.push(line);
        open.set(key, entry);
      }
    yield* Effect.forEach(
      open.values(),
      ({ pullRequest: { host, repository, number }, lines }) =>
        Effect.gen(function* () {
          const at = DateTime.formatIso(yield* DateTime.now);
          const summary = yield* pullRequests.summary(
            { projectId: ProjectId.make(lines[0]!.projectId), host, repository, number },
            { recoverTransientFailure: false },
          );
          const { state, isDraft = false, reviewDecision, checksState } = summary;
          const snapshot = {
            state,
            isDraft,
            syncedAt: at,
            ...(reviewDecision === undefined ? {} : { reviewDecision }),
            ...(checksState === undefined ? {} : { checksState }),
          };
          const seen = { host, repository, number, snapshot };
          for (const { projectId, statusId } of lines)
            yield* worker.enqueue(
              catchUp(projectId, statusId, seen, at).pipe(quietly("pull request watch")),
            );
        }).pipe(
          // The service holds back a host that limits it. The next minute asks again.
          Effect.catch((error) =>
            Effect.logDebug("pull request watch skipped", { detail: String(error) }),
          ),
        ),
      { concurrency: 4, discard: true },
    );
  }).pipe(quietly("pull request watch"));

  const start = Effect.gen(function* () {
    startedAtMs = yield* Clock.currentTimeMillis;
    baseline = yield* readPullRequestBaseline(sql);
    yield* addStatusProgressSink({
      pullRequest: (change) =>
        worker.enqueue(onPullRequest(change).pipe(quietly("pull request"))).pipe(Effect.asVoid),
    });
    yield* forkParked(watch.pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.asVoid));
  }).pipe(quietly("start"));

  return { start, watch, drain: worker.drain } satisfies StatusFactsShape;
});

export const layer = Layer.effect(StatusFactsReactor, make);
