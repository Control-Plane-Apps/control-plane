import {
  OrchestrationShellSnapshot,
  OrchestrationThreadShell,
  ProjectId,
  ThreadId,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type RemoteAgentRecord,
  type ThreadPullRequestLink,
} from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as TestClock from "effect/testing/TestClock";

import {
  makeMemoryRemoteAgentStore,
  makePeerThread,
  makeRecord,
} from "../agentMachines/testFixtures.ts";
import { RemoteAgentStore, type RemoteAgentStoreShape } from "../agentMachines/RemoteAgentStore.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { AgentNotes, makeAgentNotes, withAgentNotes } from "./agentNotes.ts";
import {
  StatusProgressSinks,
  addStatusProgressSink,
  linkedAgents,
  makeLinkedProgress,
  type AgentPullRequestChange,
  type LinkedProgressShape,
  type RoutedAgentProgress,
  type RoutedPullRequestChange,
} from "./linkedProgress.ts";

const encodeSnapshot = Schema.encodeSync(OrchestrationShellSnapshot);
const T0 = "1970-01-01T00:00:00.000Z";
const COORDINATOR = ThreadId.make("coordinator");

const running = (id: string, note?: string, overrides: Partial<OrchestrationThreadShell> = {}) =>
  makePeerThread(id, {
    session: {
      threadId: ThreadId.make(id),
      status: "running",
      providerName: "codex",
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: null,
      updatedAt: T0,
    },
    ...(note ? { agentNote: { text: note, at: T0 } } : {}),
    ...overrides,
  });
const withStatus = (
  thread: OrchestrationThreadShell,
  status: "starting" | "error" | "ready",
): OrchestrationThreadShell => ({ ...thread, session: { ...thread.session!, status } });

const line = (id: string, ...agents: string[]) => ({
  id,
  title: id,
  summary: id,
  state: "working",
  agents,
  updatedAt: T0,
});
const project = (id: string, statuses: ReturnType<typeof line>[]) =>
  ({
    id: ProjectId.make(id),
    title: id,
    workspaceRoot: "/work/" + id,
    defaultModelSelection: null,
    assistant: { coordinatorThreadId: COORDINATOR, statuses },
    scripts: [],
    createdAt: T0,
    updatedAt: T0,
  }) as unknown as OrchestrationProjectShell;

const pullRequest = (state: "open" | "merged", syncedAt = T0) =>
  ({
    host: "github.com",
    repository: "acme/app",
    number: 7,
    url: "https://github.com/acme/app/pull/7",
    source: "agent",
    linkedAt: T0,
    stack: null,
    snapshot: {
      state,
      title: "Totals",
      headBranch: "totals",
      baseBranch: "main",
      isDraft: false,
      updatedAt: null,
      syncedAt,
    },
  }) as ThreadPullRequestLink;

interface World {
  readonly progress: LinkedProgressShape;
  readonly store: RemoteAgentStoreShape;
  readonly sent: RoutedAgentProgress[];
  readonly pullRequests: RoutedPullRequestChange[];
  readonly local: Map<string, OrchestrationThreadShell>;
  /** Project reads that fail before the next one works. */
  readonly breakReads: (times: number) => void;
  readonly requested: string[];
  readonly publish: (event: OrchestrationEvent) => void;
  readonly poll: (machine: string, ...threads: OrchestrationThreadShell[]) => Effect.Effect<void>;
}

const world = <A, E>(
  options: {
    projects: OrchestrationProjectShell[];
    records?: RemoteAgentRecord[];
    local?: OrchestrationThreadShell[];
    machines?: (machineId: string) => Effect.Effect<OrchestrationThreadShell[], string>;
  },
  test: (w: World) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<OrchestrationEvent>();
    const local = new Map((options.local ?? []).map((t) => [t.id as string, t]));
    const requested: string[] = [];
    let broken = 0;
    const store = yield* makeMemoryRemoteAgentStore;
    for (const record of options.records ?? []) yield* store.put(record);
    const sent: RoutedAgentProgress[] = [];
    const pullRequests: RoutedPullRequestChange[] = [];
    yield* Effect.gen(function* () {
      yield* addStatusProgressSink({
        progress: (p) => Effect.sync(() => void sent.push(p)),
        pullRequest: (p) => Effect.sync(() => void pullRequests.push(p)),
      });
      const progress = yield* makeLinkedProgress((id) =>
        Effect.suspend(() => {
          requested.push(id);
          return options.machines?.(id) ?? Effect.fail("offline");
        }),
      );
      yield* test({
        progress,
        store,
        sent,
        pullRequests,
        local,
        requested,
        breakReads: (times) => void (broken = times),
        publish: (event) => Queue.offerUnsafe(events, event),
        poll: (machine, ...threads) =>
          Effect.sync(() => progress.observe(machine, threads)).pipe(
            Effect.andThen(progress.drain),
          ),
      });
    }).pipe(
      Effect.provideService(StatusProgressSinks, new Set()),
      Effect.provideService(AgentNotes, makeAgentNotes()),
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(RemoteAgentStore, store),
          Layer.mock(OrchestrationEngineService)({
            subscribeDomainEvents: Effect.succeed(Stream.fromQueue(events)),
          }),
          Layer.mock(ProjectionSnapshotQuery)({
            getProjectShells: () => Effect.succeed(options.projects),
            getProjectShellById: (id) =>
              broken-- > 0
                ? Effect.die("database is locked")
                : Effect.succeed(Option.fromNullishOr(options.projects.find((p) => p.id === id))),
            getThreadShellById: (id) => Effect.succeed(Option.fromNullishOr(local.get(id))),
          }),
        ),
      ),
    );
  }).pipe(Effect.scoped);

const brief = (sent: readonly RoutedAgentProgress[]) =>
  sent.map((p) => [p.threadId, p.kind, p.text, p.route.kind === "routed" && p.route.statusIds]);

const event = (type: string, payload: object) =>
  ({ type, payload, metadata: {}, occurredAt: T0 }) as unknown as OrchestrationEvent;
const says = (progress: LinkedProgressShape, threadId: string, messageId: string, text: string) => {
  const message = { threadId, messageId, role: "assistant" };
  progress.record(event("thread.message-sent", { ...message, text, streaming: true }));
  progress.record(event("thread.message-sent", { ...message, text: "", streaming: false }));
};

describe("linked agent progress", () => {
  it.effect("routes agents on three machines, including a remote manager's own worker", () =>
    world(
      {
        projects: [
          project("project-1", [line("pricing", "manager"), line("search", "solo", "other")]),
          project("project-2", [line("billing", "elsewhere")]),
        ],
        records: [
          makeRecord({ threadId: "manager", machineId: "laptop", manager: true }),
          // A worker the remote manager placed on a third machine, through this home.
          makeRecord({ threadId: "far", machineId: "tower", creatorThreadId: "manager" }),
          makeRecord({ threadId: "solo", machineId: "mini" }),
          makeRecord({
            threadId: "elsewhere",
            machineId: "mini",
            homeProjectId: "project-2",
            peerProjectId: "peer-2",
          }),
        ],
      },
      ({ poll, sent }) =>
        Effect.gen(function* () {
          const worker = { createdByThreadId: ThreadId.make("manager") };
          const other = { projectId: ProjectId.make("peer-2") };
          yield* poll("laptop", running("manager"), running("native", undefined, worker));
          yield* poll("tower", running("far"));
          yield* poll("mini", running("solo"), running("elsewhere", undefined, other));
          expect(sent).toEqual([]);

          yield* poll(
            "laptop",
            running("manager"),
            running("native", "The totals now add up.", worker),
          );
          yield* poll("tower", running("far", "The import is faster."));
          yield* poll(
            "mini",
            running("solo", "Search finds old orders."),
            running("elsewhere", "Invoices are ready.", other),
          );
          expect(brief(sent)).toEqual([
            ["native", "note", "The totals now add up.", ["pricing"]],
            ["far", "note", "The import is faster.", ["pricing"]],
            ["solo", "note", "Search finds old orders.", ["search"]],
            ["elsewhere", "note", "Invoices are ready.", ["billing"]],
          ]);
          expect(sent.map((p) => p.projectId)).toEqual([
            "project-1",
            "project-1",
            "project-1",
            "project-2",
          ]);
        }),
    ),
  );

  it.effect("ignores reused threads, other machines, moves and unknown agents", () =>
    world(
      {
        projects: [project("project-1", [line("pricing", "a", "b", "c", "d", "stranger")])],
        records: [
          makeRecord({ threadId: "a" }),
          makeRecord({ threadId: "b" }),
          makeRecord({ threadId: "c", machineId: "tower" }),
          makeRecord({ threadId: "d", stoppingAt: T0 }),
        ],
      },
      ({ poll, sent }) =>
        Effect.gen(function* () {
          const seen = (note?: string) => [
            running("a", note, { projectId: ProjectId.make("another-project") }),
            running("a-worker", note, {
              projectId: ProjectId.make("another-project"),
              createdByThreadId: ThreadId.make("a"),
            }),
            running("b", note, { createdAt: "2026-01-01T00:00:00.000Z" }),
            running("c", note),
            running("d", note),
            running("stranger", note, { createdByThreadId: ThreadId.make("nobody") }),
          ];
          yield* poll("mini", ...seen());
          yield* poll("mini", ...seen("This must stay out."));
          expect(sent).toEqual([]);
        }),
    ),
  );

  it.effect("starts silently, and a reconnect replays nothing", () =>
    world(
      { projects: [project("project-1", [line("x", "remote-1")])], records: [makeRecord()] },
      ({ poll, sent }) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("1 hour");
          yield* poll("mini", running("remote-1", "Old news from before."));
          yield* poll("mini", running("remote-1", "Old news from before."));
          // An hour unreachable, then the same note, then a session that dropped its note.
          yield* TestClock.adjust("1 hour");
          yield* poll("mini", running("remote-1", "Old news from before."));
          yield* poll("mini", running("remote-1"));
          yield* poll("mini", running("remote-1", "Old news from before."));
          expect(sent).toEqual([]);
          yield* poll("mini", running("remote-1", "The fix works now."));
          expect(brief(sent)).toEqual([["remote-1", "note", "The fix works now.", ["x"]]]);
        }),
    ),
  );

  it.effect("reports an agent placed after the start even on the first poll", () =>
    world({ projects: [project("project-1", [line("x", "remote-1")])] }, ({ poll, sent }) =>
      Effect.gen(function* () {
        const createdAt = "1970-01-01T00:00:10.000Z";
        const store = yield* Effect.serviceOption(RemoteAgentStore);
        yield* TestClock.adjust("10 seconds");
        yield* Option.getOrThrow(store).put(makeRecord({ createdAt })).pipe(Effect.orDie);
        yield* poll("mini", withStatus(running("remote-1", undefined, { createdAt }), "error"));
        expect(sent.map((p) => p.kind)).toEqual(["failed"]);
      }),
    ),
  );

  it.effect("sends the first note at once, then only the newest after the interval", () =>
    world(
      { projects: [project("project-1", [line("x", "remote-1")])], records: [makeRecord()] },
      ({ poll, sent, progress }) =>
        Effect.gen(function* () {
          yield* poll("mini", running("remote-1"));
          yield* poll("mini", running("remote-1", "First useful note."));
          for (const text of ["Second useful note.", "Third useful note.", "First useful note."]) {
            yield* TestClock.adjust("3 seconds");
            yield* poll("mini", running("remote-1", text));
          }
          expect(sent.map((p) => p.text)).toEqual(["First useful note."]);
          // No further poll is needed: the held note goes when its time comes.
          yield* TestClock.adjust("10 seconds");
          yield* progress.drain;
          expect(sent).toHaveLength(1);
          yield* TestClock.adjust("1 second");
          yield* progress.drain;
          expect(sent.map((p) => p.text)).toEqual(["First useful note.", "Third useful note."]);
          yield* TestClock.adjust("1 minute");
          yield* progress.drain;
          expect(sent).toHaveLength(2);
        }),
    ),
  );

  it.effect("sends waiting, failed and resumed inside the interval and drops the held note", () =>
    world(
      { projects: [project("project-1", [line("x", "remote-1")])], records: [makeRecord()] },
      ({ poll, sent, progress }) =>
        Effect.gen(function* () {
          yield* poll("mini", running("remote-1"));
          yield* poll("mini", running("remote-1", "First useful note."));
          yield* poll("mini", running("remote-1", "Second useful note."));
          const waiting = running("remote-1", "Second useful note.", { hasPendingUserInput: true });
          yield* poll("mini", waiting);
          yield* poll("mini", waiting);
          yield* poll("mini", withStatus(running("remote-1"), "starting"));
          yield* poll("mini", running("remote-1"));
          yield* poll("mini", withStatus(running("remote-1"), "error"));
          yield* TestClock.adjust("1 minute");
          yield* progress.drain;
          expect(sent.map((p) => p.kind)).toEqual(["note", "waiting", "resumed", "failed"]);
        }),
    ),
  );

  it.effect("follows plan steps and phases from an older machine without notes", () =>
    world(
      { projects: [project("project-1", [line("x", "remote-1")])], records: [makeRecord()] },
      ({ poll, sent }) =>
        Effect.gen(function* () {
          const step = (text: string) =>
            running("remote-1", undefined, {
              planProgress: { step: text, completedSteps: 1, totalSteps: 3 },
            });
          yield* poll("mini", step("Read the importer"));
          yield* poll("mini", step("Fix the totals"));
          yield* TestClock.adjust("20 seconds");
          yield* poll("mini", step("git push origin main"));
          yield* poll("mini", { ...step("Fix the totals"), hasPendingApprovals: true });
          expect(brief(sent)).toEqual([
            ["remote-1", "step", "Fix the totals", ["x"]],
            ["remote-1", "waiting", "Waiting for approval.", ["x"]],
          ]);
        }),
    ),
  );

  it.effect("cleans a note again when the machine that sent it did not", () =>
    world(
      { projects: [project("project-1", [line("x", "remote-1")])], records: [makeRecord()] },
      ({ poll, sent }) =>
        Effect.gen(function* () {
          yield* poll("mini", running("remote-1"));
          const long =
            "The importer is done. See https://example.test/x now. " + "word ".repeat(200);
          yield* poll("mini", running("remote-1", long));
          expect(sent[0]!.text).toContain("The importer is done.");
          expect(sent[0]!.text).not.toContain("example");
          expect(sent[0]!.text.length).toBeLessThanOrEqual(240);
        }),
    ),
  );

  it.effect("sends pull request changes separately, also when the merge settles the agent", () =>
    world(
      { projects: [project("project-1", [line("x", "remote-1")])], records: [makeRecord()] },
      ({ poll, sent, pullRequests }) =>
        Effect.gen(function* () {
          const has = (link: ThreadPullRequestLink, settledAt: string | null = null) =>
            running("remote-1", undefined, { pullRequests: [link], settledAt });
          yield* poll("mini", running("remote-1"));
          yield* poll("mini", has(pullRequest("open")));
          yield* poll("mini", has(pullRequest("open", "1970-01-01T00:01:00.000Z")));
          yield* poll("mini", has(pullRequest("merged"), T0));
          expect(
            pullRequests.map((p) => [p.previous?.snapshot?.state, p.current.snapshot?.state]),
          ).toEqual([
            [undefined, "open"],
            ["open", "merged"],
          ]);
          expect(sent).toEqual([]);
        }),
    ),
  );

  it.effect("marks pull requests found on the silent first look, once, as a baseline", () =>
    world(
      { projects: [project("project-1", [line("x", "remote-1")])], records: [makeRecord()] },
      ({ poll, sent, pullRequests }) =>
        Effect.gen(function* () {
          const has = (state: "open" | "merged") =>
            running("remote-1", "Old news from before.", { pullRequests: [pullRequest(state)] });
          yield* poll("mini", has("open"));
          yield* poll("mini", has("open"));
          yield* poll("mini", has("merged"));
          expect(
            pullRequests.map((p) => [p.baseline, p.previous?.snapshot?.state, p.route.kind]),
          ).toEqual([
            [true, undefined, "routed"],
            [false, "open", "routed"],
          ]);
          expect(sent).toEqual([]);
        }),
    ),
  );

  it.effect("puts local agents through the same rules", () =>
    world(
      { projects: [project("project-1", [line("x", "manager")])] },
      ({ progress, sent, local }) =>
        Effect.gen(function* () {
          local.set("manager", home("manager", "coordinator"));
          local.set("worker", home("worker", "manager"));
          local.set("loose", home("loose", "coordinator"));
          // Placed here by another machine: its creator is not known here.
          local.set("guest", home("guest", "far-away"));
          for (const id of ["worker", "loose", "guest"])
            says(progress, id, id + "-1", "The totals now add up.");
          yield* progress.drain;
          expect(sent.map((p) => [p.threadId, p.machineId, p.route])).toEqual([
            ["worker", null, { kind: "routed", statusIds: ["x"], via: "manager" }],
            ["loose", null, { kind: "unrouted", agentThreadId: "loose" }],
          ]);
          says(progress, "worker", "worker-2", "The totals now add up.");
          yield* TestClock.adjust("1 minute");
          yield* progress.drain;
          expect(sent).toHaveLength(2);
        }),
    ),
  );

  it.effect("delivers live events by itself, and the held note without another event", () =>
    world(
      { projects: [project("project-1", [line("x", "worker")])] },
      ({ progress, publish, sent, local }) =>
        Effect.gen(function* () {
          local.set(
            "worker",
            running("worker", undefined, {
              projectId: ProjectId.make("project-1"),
              createdByThreadId: COORDINATOR,
            }),
          );
          yield* Effect.forkScoped(progress.run, { startImmediately: true });
          const say = (messageId: string, text: string) =>
            publish(
              event("thread.message-sent", {
                threadId: "worker",
                messageId,
                role: "assistant",
                text,
                streaming: false,
              }),
            );
          say("m1", "The import dropped rows.");
          yield* TestClock.adjust("1 second");
          expect(sent.map((p) => p.text)).toEqual(["The import dropped rows."]);
          say("m2", "The totals now add up.");
          yield* TestClock.adjust("10 seconds");
          expect(sent).toHaveLength(1);
          yield* TestClock.adjust("10 seconds");
          expect(sent.map((p) => p.text)).toEqual([
            "The import dropped rows.",
            "The totals now add up.",
          ]);
        }).pipe(Effect.scoped),
    ),
  );

  it.effect("gives up on a stuck sink and carries on", () =>
    world(
      { projects: [project("project-1", [line("x", "remote-1")])], records: [makeRecord()] },
      ({ poll, sent }) =>
        Effect.gen(function* () {
          const sinks = yield* StatusProgressSinks;
          const good = [...sinks];
          sinks.clear();
          sinks.add({ progress: () => Effect.never });
          for (const sink of good) sinks.add(sink);
          yield* poll("mini", running("remote-1"));
          yield* Effect.forkChild(poll("mini", running("remote-1", "Still delivered fine.")), {
            startImmediately: true,
          });
          yield* TestClock.adjust("1 second");
          expect(sent).toHaveLength(1);
          yield* TestClock.adjust("9 seconds");
          // The stuck one had its time. News keeps going to the others at once.
          const waiting = running("remote-1", undefined, { hasPendingUserInput: true });
          yield* poll("mini", waiting);
          expect(sent.map((p) => p.kind)).toEqual(["note", "waiting"]);
        }),
    ),
  );

  it.effect("survives a failing sink", () =>
    world(
      { projects: [project("project-1", [line("x", "remote-1")])], records: [makeRecord()] },
      ({ poll, sent }) =>
        Effect.gen(function* () {
          const sinks = yield* StatusProgressSinks;
          const good = [...sinks];
          sinks.clear();
          sinks.add({ progress: () => Effect.die("broken") });
          for (const sink of good) sinks.add(sink);
          yield* poll("mini", running("remote-1"));
          yield* poll("mini", running("remote-1", "Still delivered fine."));
          expect(sent).toHaveLength(1);
        }),
    ),
  );
});

const home = (id: string, creator: string, overrides: Partial<OrchestrationThreadShell> = {}) =>
  running(id, undefined, {
    projectId: ProjectId.make("project-1"),
    createdByThreadId: ThreadId.make(creator),
    ...overrides,
  });
const states = (changes: readonly AgentPullRequestChange[]) =>
  changes.map((p) => [
    p.threadId,
    p.baseline,
    p.previous?.snapshot?.state,
    p.current.snapshot?.state,
  ]);

describe("the first look after a start", () => {
  it.effect("reports a merge from while the home was down, linked and local, once", () =>
    world(
      {
        projects: [
          project("project-1", [
            line("x", "settled-far", "settled-near", "live-far"),
            { ...line("gone", "hidden"), dismissedAt: T0 } as never,
          ]),
        ],
        records: [
          makeRecord({ threadId: "settled-far", machineId: "tower", state: "settled" }),
          makeRecord({ threadId: "loose", machineId: "laptop", state: "settled" }),
          makeRecord({ threadId: "live-far", machineId: "mini" }),
        ],
        local: [
          home("settled-near", "coordinator", {
            settledAt: T0,
            pullRequests: [pullRequest("merged")],
          }),
          home("hidden", "coordinator", { pullRequests: [pullRequest("merged")] }),
        ],
        machines: () =>
          Effect.succeed([
            running("settled-far", "Old news from before.", {
              settledAt: T0,
              pullRequests: [pullRequest("merged")],
            }),
          ]),
      },
      ({ progress, poll, pullRequests, requested, sent, local }) =>
        Effect.gen(function* () {
          yield* Effect.forkScoped(progress.run, { startImmediately: true });
          // The look, then the machine's answer.
          yield* TestClock.adjust("1 second");
          yield* TestClock.adjust("1 second");
          // No event and no poll was needed. Only the machine nothing else asks was asked.
          expect(requested).toEqual(["tower"]);
          expect(states(pullRequests)).toEqual([
            ["settled-near", true, undefined, "merged"],
            ["settled-far", true, undefined, "merged"],
          ]);
          yield* poll(
            "mini",
            running("live-far", "Old news from before.", { pullRequests: [pullRequest("merged")] }),
          );
          expect(states(pullRequests).slice(2)).toEqual([["live-far", true, undefined, "merged"]]);
          // The same agent speaking later repeats nothing.
          local.set("settled-near", { ...local.get("settled-near")!, settledAt: null });
          progress.record(event("thread.pull-request-synced", { threadId: "settled-near" }));
          yield* TestClock.adjust("10 minutes");
          expect(pullRequests).toHaveLength(3);
          expect(requested).toEqual(["tower"]);
          expect(sent).toEqual([]);
        }).pipe(Effect.scoped),
    ),
  );

  it.effect("says a machine was read only after its pull requests were taken", () => {
    const heard: string[] = [];
    let failures = 1;
    const linked = running("linked", undefined, { pullRequests: [pullRequest("merged")] });
    return world(
      {
        projects: [project("project-1", [line("pricing", "linked", "gone")])],
        records: [
          makeRecord({ threadId: "linked" }),
          makeRecord({ threadId: "gone", machineId: "tower" }),
        ],
      },
      ({ poll }) =>
        Effect.gen(function* () {
          yield* addStatusProgressSink({
            pullRequest: () =>
              failures-- > 0 ? Effect.die("busy") : Effect.sync(() => void heard.push("change")),
            looked: (machineId) => void heard.push(machineId),
          });
          yield* poll("mini", linked);
          expect(heard).toEqual([]);
          yield* TestClock.adjust("20 seconds");
          yield* poll("mini", linked);
          yield* poll("mini", linked);
          expect(heard).toEqual(["change", "mini"]);
          // Given up on: the listener must never take the silence for an answer.
          failures = Number.POSITIVE_INFINITY;
          const lost = running("gone", undefined, { pullRequests: [pullRequest("open")] });
          for (let i = 0; i < 5; i++) {
            yield* poll("tower", lost);
            yield* TestClock.adjust("20 seconds");
          }
          expect(heard).toEqual(["change", "mini"]);
        }),
    );
  });

  it.effect("starts with the first listener and asks an offline machine again later", () => {
    let online = false;
    return world(
      {
        projects: [project("project-1", [line("x", "remote-1")])],
        records: [makeRecord({ state: "settled" })],
        machines: () =>
          online
            ? Effect.succeed([
                running("remote-1", undefined, {
                  settledAt: T0,
                  pullRequests: [pullRequest("merged")],
                }),
              ])
            : Effect.fail("offline"),
      },
      ({ progress, requested }) =>
        Effect.gen(function* () {
          (yield* StatusProgressSinks).clear();
          yield* Effect.forkScoped(progress.run, { startImmediately: true });
          yield* TestClock.adjust("1 minute");
          expect(requested).toEqual([]);
          const seen: RoutedPullRequestChange[] = [];
          yield* addStatusProgressSink({
            pullRequest: (p) => Effect.sync(() => void seen.push(p)),
          });
          yield* TestClock.adjust("1 second");
          yield* TestClock.adjust("1 second");
          expect(requested).toHaveLength(1);
          online = true;
          yield* TestClock.adjust("5 minutes");
          yield* TestClock.adjust("1 second");
          expect(requested).toHaveLength(2);
          expect(states(seen)).toEqual([["remote-1", true, undefined, "merged"]]);
        }).pipe(Effect.scoped),
    );
  });

  it.effect("marks an agent that was already waiting", () =>
    world(
      { projects: [project("project-1", [line("x", "remote-1")])], records: [makeRecord()] },
      ({ poll, sent }) =>
        Effect.gen(function* () {
          const waiting = running("remote-1", "Old news here.", { hasPendingUserInput: true });
          yield* poll("mini", waiting);
          yield* poll("mini", waiting);
          expect(sent.map((p) => [p.kind, p.baseline])).toEqual([["waiting", true]]);
        }),
    ),
  );
});

describe("delivery", () => {
  const board = {
    projects: [project("project-1", [line("x", "remote-1")])],
    records: [makeRecord()],
  };
  const waiting = (note?: string) => running("remote-1", note, { hasPendingUserInput: true });

  it.effect("sends no note over a waiting agent", () =>
    world(board, ({ poll, sent, progress }) =>
      Effect.gen(function* () {
        yield* poll("mini", running("remote-1"));
        yield* poll("mini", waiting("The export is ready."));
        yield* poll("mini", waiting("The import is ready."));
        yield* TestClock.adjust("1 minute");
        yield* progress.drain;
        expect(sent.map((p) => p.kind)).toEqual(["waiting"]);
      }),
    ),
  );

  it.effect("tries again after a failed board read, unless the agent moved on", () =>
    world(board, ({ poll, sent, progress, breakReads }) =>
      Effect.gen(function* () {
        yield* poll("mini", running("remote-1"));
        breakReads(1);
        yield* poll("mini", waiting());
        expect(sent).toEqual([]);
        yield* TestClock.adjust("20 seconds");
        yield* progress.drain;
        expect(sent.map((p) => p.kind)).toEqual(["waiting"]);

        yield* poll("mini", running("remote-1"));
        breakReads(1);
        yield* poll("mini", waiting());
        yield* poll("mini", withStatus(running("remote-1"), "ready"));
        yield* TestClock.adjust("1 minute");
        yield* progress.drain;
        expect(sent.map((p) => p.kind)).toEqual(["waiting", "resumed"]);
      }),
    ),
  );

  it.effect("limits the whole batch, and tells of waiting before pull requests", () =>
    world(board, ({ poll }) =>
      Effect.gen(function* () {
        const seen: string[] = [];
        const sinks = yield* StatusProgressSinks;
        sinks.clear();
        sinks.add({
          progress: (p) => Effect.sync(() => void seen.push(p.kind)),
          pullRequest: (p) =>
            Effect.sleep("4 seconds").pipe(
              Effect.andThen(Effect.sync(() => void seen.push("#" + p.current.number))),
            ),
        });
        const links = [1, 2, 3, 4, 5].map((number) => ({ ...pullRequest("open"), number }));
        yield* poll("mini", running("remote-1"));
        const drained = yield* Effect.forkChild(
          poll(
            "mini",
            running("remote-1", undefined, { hasPendingUserInput: true, pullRequests: links }),
          ),
          { startImmediately: true },
        );
        yield* TestClock.adjust("10 seconds");
        expect(drained.pollUnsafe()).toBeDefined();
        expect(seen).toEqual(["waiting", "#1", "#2"]);
      }),
    ),
  );

  it.effect("a missed pull request change is folded into the next one", () =>
    world(board, ({ poll, pullRequests, breakReads }) =>
      Effect.gen(function* () {
        const has = (state: "open" | "merged", syncedAt = T0) =>
          running("remote-1", undefined, { pullRequests: [pullRequest(state, syncedAt)] });
        yield* poll("mini", running("remote-1"));
        breakReads(1);
        yield* poll("mini", has("open"));
        yield* TestClock.adjust("20 seconds");
        yield* poll("mini", has("merged"));
        expect(states(pullRequests)).toEqual([["remote-1", false, undefined, "merged"]]);
      }),
    ),
  );

  it.effect("keeps a machine from speaking for an agent that lives elsewhere", () =>
    world(
      {
        projects: [project("project-1", [line("x", "manager", "rogue")])],
        records: [
          makeRecord({ threadId: "manager", machineId: "laptop", manager: true }),
          makeRecord({ threadId: "rogue", machineId: "tower", manager: true }),
        ],
        local: [home("near", "coordinator")],
      },
      ({ poll, sent }) =>
        Effect.gen(function* () {
          const under = (id: string, creator: string, note?: string) =>
            running(id, note, { createdByThreadId: ThreadId.make(creator) });
          yield* poll("laptop", running("manager"), under("native", "manager"));
          yield* poll("tower", running("rogue"));
          yield* poll(
            "tower",
            running("rogue"),
            under("native", "rogue", "This must stay out."),
            under("near", "rogue", "This must stay out."),
          );
          expect(sent).toEqual([]);
          yield* poll(
            "laptop",
            running("manager"),
            under("native", "manager", "The totals now add up."),
          );
          expect(sent.map((p) => [p.threadId, p.machineId])).toEqual([["native", "laptop"]]);
        }),
    ),
  );
});

describe("what one machine can make this server hold", () => {
  const under = (id: string, creator: string, overrides: Partial<OrchestrationThreadShell> = {}) =>
    running(id, undefined, { createdByThreadId: ThreadId.make(creator), ...overrides });
  const numbered = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ ...pullRequest("open"), number: i + 1 }));

  it("follows a worker through 16 managers and no further", () => {
    const chain = Array.from({ length: 40 }, (_, i) => under(`w${i + 1}`, i ? `w${i}` : "manager"));
    const found = linkedAgents(
      "mini",
      [running("manager"), ...chain],
      [makeRecord({ threadId: "manager", manager: true })],
    );
    expect(found.map((agent) => agent.thread.id)).toEqual([
      "manager",
      ...Array.from({ length: 16 }, (_, i) => `w${i + 1}`),
    ]);
  });

  it("looks at 1,000 agents on one machine", () => {
    const workers = Array.from({ length: 1_200 }, (_, i) => under(`w${i}`, "manager"));
    const records = [makeRecord({ threadId: "manager", manager: true })];
    expect(linkedAgents("mini", [running("manager"), ...workers], records)).toHaveLength(1_000);
  });

  it.effect("reports 50 pull requests of one agent", () =>
    world(
      { projects: [project("project-1", [line("x", "remote-1")])], records: [makeRecord()] },
      ({ poll, pullRequests }) =>
        Effect.gen(function* () {
          yield* poll("mini", running("remote-1"));
          yield* poll("mini", running("remote-1", undefined, { pullRequests: numbered(60) }));
          expect(pullRequests.map((p) => p.current.number)).toEqual(
            numbered(50).map((link) => link.number),
          );
        }),
    ),
  );

  it.effect("forgets a pull request once its link is removed", () =>
    world(
      { projects: [project("project-1", [line("x", "remote-1")])], records: [makeRecord()] },
      ({ poll, pullRequests }) =>
        Effect.gen(function* () {
          const has = (...links: ThreadPullRequestLink[]) =>
            running("remote-1", undefined, { pullRequests: links });
          yield* poll("mini", has());
          yield* poll("mini", has(...numbered(2)));
          yield* poll("mini", has(...numbered(1)));
          yield* poll("mini", has(...numbered(2)));
          // The one that stayed is known. The one that came back is new again.
          expect(pullRequests.map((p) => [p.current.number, p.previous])).toEqual([
            [1, null],
            [2, null],
            [2, null],
          ]);
        }),
    ),
  );

  it.effect("forgets a machine's agents once none of them is this home's", () =>
    world(
      {
        projects: [project("project-1", [line("x", "manager", "other")])],
        records: [
          makeRecord({ threadId: "manager", manager: true }),
          makeRecord({ threadId: "other", machineId: "tower" }),
        ],
      },
      ({ poll, store, progress, pullRequests }) =>
        Effect.gen(function* () {
          const links = { pullRequests: numbered(1) };
          const machine = [running("manager"), under("native", "manager", links)];
          const tower = running("other", undefined, links);
          yield* poll("mini", ...machine);
          yield* poll("tower", tower);
          yield* store.remove("manager");
          yield* progress.drain;
          // The worker now runs on the other machine, which may speak for it from here on.
          yield* store.put(makeRecord({ threadId: "manager", machineId: "tower", manager: true }));
          yield* poll("tower", tower, ...machine);
          yield* store.put(makeRecord({ threadId: "manager", manager: true }));
          yield* poll("mini", running("manager", undefined, links));
          expect(pullRequests.map((p) => [p.machineId, p.threadId, p.baseline])).toEqual([
            ["mini", "native", true],
            ["tower", "other", true],
            ["tower", "native", false],
            ["mini", "manager", true],
          ]);
        }),
    ),
  );

  it.effect("cleans and shortens a linked agent's title", () =>
    world(
      { projects: [project("project-1", [line("x", "remote-1")])], records: [makeRecord()] },
      ({ poll, sent }) =>
        Effect.gen(function* () {
          const secret = "ghp_" + "a1B2".repeat(9);
          const title = `Fix\n  the login ${secret} ` + "again ".repeat(100);
          yield* poll("mini", running("remote-1", undefined, { title }));
          yield* poll("mini", running("remote-1", "The login works again.", { title }));
          expect(sent[0]!.title).toMatch(/^Fix the login \S+ again/);
          expect(sent[0]!.title).not.toContain(secret);
          expect(sent[0]!.title.length).toBeLessThanOrEqual(200);
        }),
    ),
  );
});

describe("the polled snapshot", () => {
  const notes = makeAgentNotes();
  const snapshot = (threads: OrchestrationThreadShell[]) => ({
    snapshotSequence: 1,
    projects: [],
    threads,
    updatedAt: T0,
  });
  const fleet = Array.from({ length: 750 }, (_, i) =>
    i < 50
      ? running("agent-" + i, undefined, { createdByThreadId: ThreadId.make("manager") })
      : makePeerThread("agent-" + i, { createdByThreadId: ThreadId.make("manager") }),
  );
  // Idle agents have a note here too, so leaving it out is the snapshot's doing.
  for (const thread of fleet.slice(0, 100)) {
    const message = { threadId: thread.id, messageId: "m-" + thread.id, role: "assistant" };
    notes.record(
      event("thread.message-sent", {
        ...message,
        text: "The totals now add up for every order. ".repeat(6).trim(),
        streaming: true,
      }),
    );
    notes.record(event("thread.message-sent", { ...message, text: "", streaming: false }));
  }

  it("decodes on a machine that does not know the field", () => {
    const older = Schema.Struct({
      ...OrchestrationShellSnapshot.fields,
      threads: Schema.Array(
        Schema.Struct(Struct.omit(OrchestrationThreadShell.fields, ["agentNote"])),
      ),
    });
    const threads = withAgentNotes(fleet, notes);
    expect(threads[0]!.agentNote).toBeDefined();
    const wire = JSON.parse(JSON.stringify(encodeSnapshot(snapshot(threads))));
    const decoded = Schema.decodeUnknownSync(older)(wire);
    expect(decoded.threads).toHaveLength(750);
    expect(decoded.threads[0]).not.toHaveProperty("agentNote");
  });

  it("drops a note it can't read and keeps the rest", () => {
    const wire = JSON.parse(JSON.stringify(encodeSnapshot(snapshot(withAgentNotes(fleet, notes)))));
    wire.threads[0].agentNote = { text: 5 };
    wire.threads[1].agentNote = "words";
    const { threads } = Schema.decodeUnknownSync(OrchestrationShellSnapshot)(wire);
    expect(threads.slice(0, 3).map((thread) => thread.agentNote !== undefined)).toEqual([
      false,
      false,
      true,
    ]);
  });

  it("adds notes to running agents only and stays small", () => {
    const threads = withAgentNotes(fleet, notes);
    expect(threads.filter((thread) => thread.agentNote)).toHaveLength(50);
    expect(threads[60]).toBe(fleet[60]);
    const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    const added = size(snapshot(threads)) - size(snapshot(fleet));
    // Each note is at most 240 characters plus its key and time.
    expect(added).toBeLessThanOrEqual(50 * 310);
  });
});
