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
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as TestClock from "effect/testing/TestClock";

import {
  makeMemoryRemoteAgentStore,
  makePeerThread,
  makeRecord,
} from "../agentMachines/testFixtures.ts";
import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { AgentNotes, makeAgentNotes, withAgentNotes } from "./agentNotes.ts";
import {
  StatusProgressSinks,
  addStatusProgressSink,
  makeLinkedProgress,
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
  readonly sent: RoutedAgentProgress[];
  readonly pullRequests: RoutedPullRequestChange[];
  readonly local: Map<string, OrchestrationThreadShell>;
  readonly publish: (event: OrchestrationEvent) => void;
  readonly poll: (machine: string, ...threads: OrchestrationThreadShell[]) => Effect.Effect<void>;
}

const world = <A, E>(
  options: { projects: OrchestrationProjectShell[]; records?: RemoteAgentRecord[] },
  test: (w: World) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<OrchestrationEvent>();
    const local = new Map<string, OrchestrationThreadShell>();
    const store = yield* makeMemoryRemoteAgentStore;
    for (const record of options.records ?? []) yield* store.put(record);
    const sent: RoutedAgentProgress[] = [];
    const pullRequests: RoutedPullRequestChange[] = [];
    yield* Effect.gen(function* () {
      yield* addStatusProgressSink({
        progress: (p) => Effect.sync(() => void sent.push(p)),
        pullRequest: (p) => Effect.sync(() => void pullRequests.push(p)),
      });
      const progress = yield* makeLinkedProgress;
      yield* test({
        progress,
        sent,
        pullRequests,
        local,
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
            getProjectShellById: (id) =>
              Effect.succeed(Option.fromNullishOr(options.projects.find((p) => p.id === id))),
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
          const long = "The importer is done. See https://example.test/x " + "word ".repeat(200);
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
          const home = (id: string, creator: string) =>
            running(id, undefined, {
              projectId: ProjectId.make("project-1"),
              createdByThreadId: ThreadId.make(creator),
            });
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
          yield* TestClock.adjust("9 seconds");
          expect(sent).toHaveLength(0);
          yield* TestClock.adjust("1 second");
          expect(sent).toHaveLength(1);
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
