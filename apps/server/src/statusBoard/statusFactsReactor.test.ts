import {
  CommandId,
  MessageId,
  PullRequestUnavailableError,
  type PullRequestSummary,
  type ThreadPullRequestLink,
  type ThreadPullRequestSnapshot,
} from "@cp/contracts";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { makeMemoryRemoteAgentStore } from "../agentMachines/testFixtures.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { readStatusUpdates } from "../orchestration/statusUpdates.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import {
  StatusProgressSinks,
  makeLinkedProgress,
  type RoutedPullRequestChange,
  type StatusProgressSink,
} from "./linkedProgress.ts";
import {
  factLines,
  linesWithPullRequest,
  pullRequestBaselinePage,
  pullRequestFactCommand,
  pullRequestFactPrefix,
  readPullRequestBaseline,
  recordedPullRequest,
  recordedPullRequests,
} from "./pullRequestFacts.ts";
import {
  AGENT,
  OWNER,
  PROJECT,
  T0,
  expectFast,
  fillDatabase,
  history,
  id,
  link,
  linkLocally,
  queryPlan,
  routed,
  setLine,
  shipLine,
  snapshot,
  test,
} from "./statusFacts.fixture.ts";
import { make } from "./statusFactsReactor.ts";

type HostSummary = Pick<PullRequestSummary, "state" | "isDraft" | "checksState">;

/** One server run: restart by opening another. The host has no answer unless given one. */
const server = (sinks = new Set<StatusProgressSink>(), host: { answer?: HostSummary } = {}) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const asked: string[] = [];
    const reactor = yield* make.pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.provide(
        Layer.mock(PullRequestService.PullRequestService)({
          summary: ({ repository, number }) => {
            asked.push(`${repository}#${number}`);
            return host.answer
              ? Effect.succeed({
                  provider: "github",
                  projectId: PROJECT,
                  repository,
                  number,
                  title: "Totals",
                  url: `https://github.com/${repository}/pull/${number}`,
                  headBranch: "totals",
                  baseBranch: "main",
                  updatedAt: T0,
                  ...host.answer,
                })
              : Effect.fail(new PullRequestUnavailableError({ reason: "cli-missing" }));
          },
        }),
      ),
    );
    yield* reactor.start.pipe(
      Effect.provideService(StatusProgressSinks, sinks),
      Effect.provideService(Scope.Scope, scope),
    );
    return {
      asked,
      host,
      /** What the server does every minute. */
      watch: TestClock.adjust("1 minute").pipe(
        Effect.andThen(reactor.watch),
        Effect.andThen(reactor.drain),
      ),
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
    yield* first.change(passing, failing);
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
    yield* run.change(null, synced(later, { state: "merged" }), linked);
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
  "sees a merge after the author's agent settled, and then stops asking",
  Effect.gen(function* () {
    yield* shipLine();
    const run = yield* server();
    yield* run.change(null, link());
    // The host does not answer. Nothing is claimed.
    yield* run.watch;
    expect(yield* history).toEqual(["A pull request is open."]);
    run.host.answer = { state: "open", checksState: "failing" };
    yield* run.watch;
    run.host.answer = { state: "merged" };
    yield* run.watch;
    const said = [
      "The pull request is merged.",
      "The pull request's checks are failing.",
      "A pull request is open.",
    ];
    expect(yield* history).toEqual(said);
    const asked = run.asked.length;
    expect(new Set(run.asked)).toEqual(new Set(["acme/app#7"]));
    yield* run.watch;
    // The settled agent's own late copy says nothing new.
    yield* run.change(link(), link({ state: "merged" }));
    expect(run.asked).toHaveLength(asked);
    expect(yield* history).toEqual(said);
  }),
);

test(
  "sees a merge that happened during a restart, with no agent left to report it",
  Effect.gen(function* () {
    yield* shipLine();
    const run = yield* server();
    yield* run.change(null, link());
    yield* run.stop;
    const next = yield* server(new Set(), { answer: { state: "merged" } });
    yield* next.watch;
    expect(yield* history).toEqual(["The pull request is merged.", "A pull request is open."]);
  }),
);

test(
  "puts a merge another agent reports on the line that has the pull request",
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* shipLine();
    yield* setLine({
      id: "release",
      title: "Release",
      summary: "Releasing",
      statusKind: "in-progress",
    });
    const run = yield* server();
    yield* run.change(null, link());
    const releaser = {
      threadId: "releaser",
      route: { kind: "routed", statusIds: ["release"], via: "releaser" },
    } as const;
    yield* run.change(null, link(), releaser);
    yield* run.change(link(), link({ state: "merged" }), releaser);
    expect(yield* history).toEqual(["The pull request is merged.", "A pull request is open."]);
    // Also from an agent on no line at all, once.
    yield* run.change(link(), link({ state: "merged" }), {
      threadId: "helper",
      route: { kind: "unrouted", agentThreadId: "helper" },
    });
    expect(yield* history).toHaveLength(2);
    const { updates } = yield* readStatusUpdates(sql, { projectId: PROJECT, statusId: "release" });
    expect(updates.filter((update) => update.actor === "status-model")).toEqual([]);
  }),
);

test(
  "asks once for a pull request several lines have, and never for a line that left the board",
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    const other = {
      id: "other",
      title: "Other",
      summary: "Building",
      statusKind: "in-progress",
    } as const;
    yield* shipLine();
    yield* setLine(other);
    for (const statusId of ["ship", "other"])
      yield* engine.dispatch({
        type: "project.status.track",
        commandId: CommandId.make(
          `${pullRequestFactPrefix(PROJECT, statusId)}github.com/acme/app#7:stage:000001:open`,
        ),
        projectId: PROJECT,
        statusId,
        createdAt: T0,
        expectedRevision: null,
        track: { kind: "fact", text: "A pull request is open." },
      });
    const run = yield* server(new Set(), { answer: { state: "open" } });
    yield* run.watch;
    // At the start, a minute later, and the direct call. Not once per line.
    expect(run.asked).toHaveLength(3);
    const sql = yield* SqlClient.SqlClient;
    expect((yield* factLines(sql)).map((line) => line.statusId)).toEqual(["ship", "other"]);
    expect(yield* linesWithPullRequest(sql, PROJECT, link())).toEqual(["ship", "other"]);
    yield* setLine({ id: "other", statusKind: "done" });
    yield* setLine({ id: "other", close: "closed" });
    expect((yield* factLines(sql)).map((line) => line.statusId)).toEqual(["ship"]);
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
  "keeps every read on a large database short and on an index",
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* shipLine();
    yield* fillDatabase;
    yield* expectFast(50, pullRequestBaselinePage(sql, 0));
    expect((yield* readPullRequestBaseline(sql)).size).toBe(8000);
    yield* expectFast(
      5,
      pullRequestFactCommand(sql, PROJECT, "ship", link(), {
        aspect: "stage",
        state: "merged",
        text: "",
      }),
    );
    yield* expectFast(
      5,
      recordedPullRequest(sql, PROJECT, "ship", link({ syncedAt: "2026-12-23T00:00:00.000Z" })),
    );
    yield* expectFast(5, linesWithPullRequest(sql, PROJECT, link()));
    yield* expectFast(50, recordedPullRequests(sql, PROJECT, "ship"));
    const run = yield* server();
    let number = 100_000;
    yield* expectFast(
      250,
      Effect.suspend(() => run.change(null, { ...link(), number: ++number })),
    );

    const receipts = yield* queryPlan(
      `SELECT command_id FROM orchestration_command_receipts WHERE command_id>='a' AND command_id<'b' ORDER BY command_id DESC LIMIT 1`,
    );
    expect(receipts).toContain("SEARCH");
    expect(receipts).not.toContain("TEMP B-TREE");
  }),
);
