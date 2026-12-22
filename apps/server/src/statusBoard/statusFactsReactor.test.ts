import {
  CommandId,
  MessageId,
  type ThreadPullRequestLink,
  type ThreadPullRequestSnapshot,
} from "@cp/contracts";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { makeMemoryRemoteAgentStore } from "../agentMachines/testFixtures.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import {
  StatusProgressSinks,
  makeLinkedProgress,
  type RoutedPullRequestChange,
  type StatusProgressSink,
} from "./linkedProgress.ts";
import {
  hasOtherPullRequests,
  pullRequestBaselinePage,
  pullRequestFactCommand,
  readPullRequestBaseline,
  recordedPullRequest,
} from "./pullRequestFacts.ts";
import {
  AGENT,
  OWNER,
  PROJECT,
  T0,
  expectIndexed,
  fillDatabase,
  history,
  id,
  link,
  linkLocally,
  routed,
  setLine,
  shipLine,
  snapshot,
  test,
} from "./statusFacts.fixture.ts";
import { make } from "./statusFactsReactor.ts";

/** One server run: restart by opening another. */
const server = (sinks = new Set<StatusProgressSink>()) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const reactor = yield* make.pipe(Effect.provideService(Scope.Scope, scope));
    yield* reactor.start.pipe(
      Effect.provideService(StatusProgressSinks, sinks),
      Effect.provideService(Scope.Scope, scope),
    );
    return {
      drain: reactor.drain,
      stop: Scope.close(scope, Exit.void),
      change: (
        previous: ThreadPullRequestLink | null,
        current: ThreadPullRequestLink,
        fields: Partial<RoutedPullRequestChange> = {},
      ) =>
        Effect.gen(function* () {
          for (const sink of sinks) yield* sink.pullRequest!(routed(previous, current, fields));
          yield* reactor.drain;
        }),
    };
  });

test(
  "records each pull request state once, across agents, repeats and a restart",
  Effect.gen(function* () {
    yield* shipLine();
    const first = yield* server();
    const open = link();
    const failing = link({ checksState: "failing" });
    const pending = link({ checksState: "pending" });
    const passing = link({ checksState: "passing" });
    yield* first.change(null, open);
    yield* first.change(null, open, { threadId: "other-agent" });
    yield* first.change(open, passing);
    yield* first.change(passing, failing);
    yield* first.change(passing, failing, { threadId: "other-agent" });
    yield* first.change(failing, pending);
    yield* first.change(pending, passing);
    yield* first.change(passing, failing, { at: "1970-01-01T02:00:00.000Z" });
    const said = [
      "A pull request is open.",
      "The pull request's checks are failing.",
      "The pull request's checks are passing again.",
      "The pull request's checks are failing.",
    ];
    expect((yield* history).toReversed()).toEqual(said);
    yield* first.stop;

    const second = yield* server();
    yield* second.change(null, failing);
    yield* second.change(passing, failing, { threadId: "other-agent" });
    expect(yield* history).toHaveLength(said.length);
    yield* second.change(failing, link({ state: "merged" }));
    yield* second.change(null, link({ state: "merged" }), { threadId: "other-agent" });
    expect(yield* history).toEqual(["The pull request is merged.", ...said.toReversed()]);
    // The line itself never moved.
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ at: string }>`SELECT json_extract(
      assistant_json,'$.statuses[0].updatedAt') AS at FROM projection_projects`;
    expect(row?.at).toBe(T0);
  }),
);

test(
  "does not replay old pull requests at startup, and still sees the next change",
  Effect.gen(function* () {
    yield* shipLine();
    yield* TestClock.setTime(Date.parse("2026-12-22T00:00:00.000Z"));
    const old = "2026-12-01T00:00:00.000Z";
    yield* linkLocally(link({}, "acme/app", old));
    const run = yield* server();
    yield* run.change(null, link({}, "acme/app", old));
    // Linked long ago and unknown here: nothing says when it merged.
    yield* run.change(null, link({ state: "merged" }, "acme/other", old));
    expect(yield* history).toEqual([]);
    yield* run.stop;
    const next = yield* server();
    yield* next.change(null, link({ state: "merged" }, "acme/app", old));
    expect(yield* history).toEqual(["The pull request is merged."]);
  }),
);

test(
  "catches up on a linked machine from what the line last said",
  Effect.gen(function* () {
    yield* shipLine();
    const linked = { machineId: "desk", baseline: true };
    const synced = (syncedAt: string, fields: Partial<ThreadPullRequestSnapshot> = {}) =>
      link({ syncedAt, ...fields });
    const later = "2026-12-23T00:00:00.000Z";
    const run = yield* server();
    // Never mentioned on this line, so nothing says it is news.
    yield* run.change(null, link({ state: "merged" }, "acme/other"), linked);
    expect(yield* history).toEqual([]);
    yield* run.change(null, link(), { machineId: "desk" });
    yield* run.change(link(), link({ checksState: "failing" }), { machineId: "desk" });
    yield* run.stop;

    const next = yield* server();
    const said = ["The pull request's checks are failing.", "A pull request is open."];
    yield* next.change(null, synced(later, { checksState: "failing" }), linked);
    expect(yield* history).toEqual(said);
    yield* next.change(
      null,
      synced(later, { checksState: "passing", reviewDecision: "approved" }),
      linked,
    );
    said.unshift("The pull request's checks are passing again.", "The pull request is approved.");
    expect((yield* history).toSorted()).toEqual(said.toSorted());

    // A merge is final, whatever the other machine's clock says.
    yield* next.change(null, synced(T0, { state: "merged" }), linked);
    yield* next.change(null, synced(later, { state: "merged" }), linked);
    expect((yield* history)[0]).toBe("The pull request is merged.");
    // Another agent read it before the merge. That is not a reopening.
    yield* next.change(null, synced(T0), linked);
    expect(yield* history).toHaveLength(said.length + 1);
  }),
);

test(
  "records a local merge that was stored just before a restart, once",
  Effect.gen(function* () {
    yield* shipLine();
    const old = "2026-12-01T00:00:00.000Z";
    const run = yield* server();
    yield* run.change(null, link());
    expect(yield* history).toEqual(["A pull request is open."]);
    yield* run.stop;
    // Stored, but the server stopped before the line said so.
    const stored = link({ state: "merged" }, "acme/app", old);
    yield* linkLocally(stored);
    yield* linkLocally(link({ state: "merged" }, "acme/other", old));
    const at = "2026-12-22T00:00:00.000Z";
    yield* TestClock.setTime(Date.parse(at));
    const next = yield* server();
    yield* next.change(null, stored, { baseline: true, at });
    yield* next.change(null, stored, { baseline: true, at });
    // The line never mentioned this one, so it is old and stays silent.
    yield* next.change(null, link({ state: "merged" }, "acme/other", old), { baseline: true, at });
    // History only reaches back a few days, so the opening is no longer in it.
    expect(yield* history).toEqual(["The pull request is merged."]);
  }),
);

test(
  "keeps a merge final and ignores an agent that is behind",
  Effect.gen(function* () {
    yield* shipLine();
    const run = yield* server();
    const read = (minute: number, fields: Partial<ThreadPullRequestSnapshot> = {}) =>
      link({ syncedAt: `2026-12-22T00:${String(minute).padStart(2, "0")}:00.000Z`, ...fields });
    const behind = { threadId: "behind" };
    yield* run.change(null, read(10));
    yield* run.change(read(1), read(5, { checksState: "failing" }), behind);
    yield* run.change(null, read(6, { state: "closed" }), behind);
    expect(yield* history).toEqual(["A pull request is open."]);
    yield* run.change(read(6), read(7, { state: "merged" }), behind);
    const said = ["The pull request is merged.", "A pull request is open."];
    expect(yield* history).toEqual(said);
    yield* run.change(read(10), read(20, { checksState: "failing", reviewDecision: "approved" }));
    yield* run.change(read(20, { state: "merged" }), read(21));
    expect(yield* history).toEqual(said);
  }),
);

test(
  "leaves a stack's other pull requests to their own agents, and says when there are several",
  Effect.gen(function* () {
    yield* shipLine();
    const run = yield* server();
    yield* run.change(null, link());
    yield* run.change(null, { ...link({ state: "merged" }), number: 8, source: "stack" });
    expect(yield* history).toEqual(["A pull request is open."]);
    yield* run.change(null, { ...link(), number: 70 });
    yield* run.change(link(), link({ state: "merged" }));
    expect((yield* history)[0]).toBe("One of the pull requests is merged.");
  }),
);

test(
  "says flapping checks once an hour, and ends on the true state",
  Effect.gen(function* () {
    yield* shipLine();
    const run = yield* server();
    const failing = link({ checksState: "failing" });
    const passing = link({ checksState: "passing" });
    yield* run.change(null, link());
    yield* run.change(link(), failing);
    yield* run.change(failing, passing);
    const said = [
      "The pull request's checks are passing again.",
      "The pull request's checks are failing.",
      "A pull request is open.",
    ];
    for (let flip = 0; flip < 3; flip++) {
      yield* run.change(passing, failing);
      yield* run.change(failing, passing);
    }
    yield* TestClock.adjust("61 minutes");
    yield* run.drain;
    // It ended on passing, which the line already says.
    expect(yield* history).toEqual(said);

    const at = "1970-01-01T01:01:00.000Z";
    yield* run.change(passing, failing, { at });
    yield* run.change(failing, passing, { at });
    yield* run.change(passing, failing, { at });
    expect((yield* history)[0]).toBe(said[0]);
    yield* TestClock.adjust("61 minutes");
    yield* run.drain;
    expect(yield* history).toEqual([said[1], said[0], said[1], ...said]);
  }),
);

test(
  "does not count a refused fact as said, and does not keep trying a closed line",
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* shipLine();
    const run = yield* server();
    yield* run.change(null, link());
    yield* shipLine({ statusKind: "done" });
    yield* setLine({ id: "ship", close: "closed" });
    const merged = link({ state: "merged" });
    for (let again = 0; again < 3; again++) yield* run.change(link(), merged);
    const refused = sql<{ id: string }>`SELECT command_id AS id FROM orchestration_command_receipts
      WHERE command_id GLOB 'status-model:fact:*' AND status='rejected'`;
    expect(yield* refused).toHaveLength(1);
    yield* setLine({ id: "ship", close: "reopen" });
    yield* run.change(link(), merged, { at: "1970-01-01T02:00:00.000Z" });
    expect(yield* history).toEqual(["The pull request is merged.", "A pull request is open."]);
    expect(yield* refused).toHaveLength(1);
  }),
);

test(
  "asks for review again when an approval is dismissed",
  Effect.gen(function* () {
    yield* shipLine();
    const run = yield* server();
    const approved = link({ reviewDecision: "approved" });
    const waiting = link({ reviewDecision: "review-required" });
    yield* run.change(null, waiting);
    expect(yield* history).toEqual(["A pull request is open."]);
    yield* run.change(waiting, approved);
    yield* run.change(approved, waiting);
    expect((yield* history).slice(0, 2)).toEqual([
      "The pull request needs review again.",
      "The pull request is approved.",
    ]);
  }),
);

test(
  "puts a stored change on the line through the agent progress feed, with no model",
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* shipLine();
    const sinks = new Set<StatusProgressSink>();
    const run = yield* server(sinks);
    const progress = yield* makeLinkedProgress(() => Effect.succeed([])).pipe(
      Effect.provideService(StatusProgressSinks, sinks),
      Effect.provideService(RemoteAgentStore, yield* makeMemoryRemoteAgentStore),
    );
    // The first look after a start is a baseline.
    yield* progress.drain;
    const key = { host: "github.com", repository: "acme/app", number: 7 };
    yield* engine.dispatch({
      type: "thread.pull-request.link",
      commandId: id(),
      threadId: AGENT,
      ...key,
      url: "https://github.com/acme/app/pull/7",
      source: "agent",
    });
    const sync = (fields: Partial<ThreadPullRequestSnapshot>) =>
      Effect.gen(function* () {
        const from = yield* engine.latestSequence;
        yield* engine.dispatch({
          type: "thread.pull-request-link.sync",
          commandId: id(),
          threadId: AGENT,
          ...key,
          snapshot: snapshot(fields),
          stack: null,
        });
        yield* engine
          .readEvents(from)
          .pipe(Stream.runForEach((e) => Effect.sync(() => progress.record(e))));
        yield* progress.drain;
        yield* run.drain;
      });
    yield* sync({});
    yield* sync({ state: "merged" });
    expect(yield* history).toEqual(["The pull request is merged.", "A pull request is open."]);
  }),
);

test(
  "ignores unrouted agents, unsynced links and lines that are gone",
  Effect.gen(function* () {
    yield* shipLine();
    const run = yield* server();
    yield* run.change(null, link(), { route: { kind: "unrouted", agentThreadId: AGENT } });
    yield* run.change(null, link(null));
    yield* run.change(null, link(), { route: { kind: "routed", statusIds: ["gone"], via: AGENT } });
    yield* run.change(null, { ...link(), source: "stack-dismissed" });
    expect(yield* history).toEqual([]);
    yield* run.change(link(null), link());
    expect(yield* history).toEqual(["A pull request is open."]);
  }),
);

test(
  "does not hold back the coordinator's next update, unlike an edit by someone else",
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* shipLine();
    yield* engine.dispatch({
      type: "thread.turn.start",
      commandId: id(),
      threadId: OWNER,
      // Only a turn an agent started is checked against newer edits.
      message: {
        messageId: MessageId.make("go"),
        role: "user",
        text: "Go",
        attachments: [],
        source: { kind: "agent", threadId: AGENT, threadTitle: "Agent" },
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: T0,
    });
    const run = yield* server();
    yield* run.change(null, link());
    expect(yield* history).toHaveLength(1);
    yield* shipLine({ summary: "Nearly there" });
    const other = {
      type: "project.status.track" as const,
      commandId: CommandId.make("someone-else"),
      projectId: PROJECT,
      statusId: "ship",
      createdAt: T0,
      expectedRevision: null,
      track: { kind: "fact" as const, text: "Someone else wrote this." },
    };
    yield* engine.dispatch(other);
    const refused = yield* Effect.flip(shipLine({ summary: "Older news" }));
    expect(String(refused)).toContain("changed after the message");
  }),
);

test(
  "finds everything it reads on a large database through an index",
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* shipLine();
    yield* fillDatabase;
    yield* expectIndexed(pullRequestBaselinePage(sql, 0));
    expect((yield* readPullRequestBaseline(sql)).size).toBe(8000);
    const merged = { aspect: "stage", state: "merged", text: "" } as const;
    yield* expectIndexed(pullRequestFactCommand(sql, PROJECT, "ship", link(), merged, T0));
    yield* expectIndexed(hasOtherPullRequests(sql, PROJECT, "ship", link()));
    yield* expectIndexed(
      recordedPullRequest(sql, PROJECT, "ship", link({ syncedAt: "2026-12-23T00:00:00.000Z" })),
    );
  }),
);
