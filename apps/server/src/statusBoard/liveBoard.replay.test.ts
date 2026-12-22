/**
 * A release from first progress to installed, with made-up data: one home, two
 * linked machines, lines on both tabs, and no status model. The bridge, its
 * poll loop, the engine, the database and the fact reactors are the real ones.
 * Only the machines, the code host and the coordinator's words are scripted.
 */
import {
  CommandId,
  OrchestrationShellSnapshot,
  ProjectStatusId,
  ThreadId,
  TurnId,
  type OrchestrationEvent,
  type OrchestrationThreadShell,
  type ProjectStatus,
  type ProjectStatusChange,
  type ThreadPullRequestLink,
  type ThreadPullRequestSnapshot,
} from "@cp/contracts";
import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import packageJson from "../../package.json" with { type: "json" };
import { PeerError } from "../agentMachines/AgentMachineClient.ts";
import { AgentMachines } from "../agentMachines/AgentMachines.ts";
import { makeRemoteAgentBridge } from "../agentMachines/RemoteAgentBridge.ts";
import { RemoteAgentsLive } from "../agentMachines/RemoteAgents.ts";
import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import {
  MemoryRemoteAgentStore,
  makeFakePeer,
  makePeerThread,
  makeRecord,
} from "../agentMachines/testFixtures.ts";
import { AgentCompletionReactor } from "../orchestration/AgentCompletionReactor.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { readStatusUpdates } from "../orchestration/statusUpdates.ts";
import { AgentNotes, makeAgentNotes, withAgentNotes } from "./agentNotes.ts";
import { InstalledVersions, appRepository } from "./installedVersions.ts";
import { StatusProgressSinks } from "./linkedProgress.ts";
import {
  AddStatusEvidence,
  ReportNewWork,
  startLiveWiring,
  type AgentEvidence,
} from "./liveWiring.ts";
import { PublishedReleases } from "./releaseFacts.ts";
import * as ReleaseFactsReactor from "./releaseFactsReactor.ts";
import { FACT_PREFIX } from "./statusFact.ts";
import {
  AGENT,
  OWNER,
  PROJECT,
  TestLayer,
  id,
  link,
  seed,
  snapshot,
} from "./statusFacts.fixture.ts";
import * as StatusFactsReactor from "./statusFactsReactor.ts";

const START = "2030-01-01T09:00:00.000Z";
const BEFORE = "2030-01-01T08:00:00.000Z";
const VERSION = "9.4.0";
const REPOSITORY = appRepository(packageJson.repository.url)!.split("/").slice(1).join("/");

const encodeShell = Schema.encodeEffect(OrchestrationShellSnapshot);
const decodeShell = Schema.decodeUnknownEffect(OrchestrationShellSnapshot);

const pullRequest = (
  number: number,
  fields: Partial<ThreadPullRequestSnapshot> = {},
  linkedAt = START,
): ThreadPullRequestLink => ({ ...link(fields, REPOSITORY, linkedAt), number });

/** A linked machine: real notes and the real wire format around made-up threads. */
const makeMachine = (machineId: string) => {
  const peer = makeFakePeer({ machineId });
  const notes = makeAgentNotes();
  const wait = { ms: 20, misses: 0 };
  let messages = 0;
  const event = (type: string, payload: object, at: string) =>
    notes.record({
      type,
      payload,
      metadata: {},
      occurredAt: at,
    } as unknown as OrchestrationEvent);
  const change = (threadId: string, fields: Partial<OrchestrationThreadShell>) =>
    peer.threads.set(threadId, { ...peer.threads.get(threadId)!, ...fields });
  return {
    peer,
    wait,
    change,
    /** Starts a turn on a thread this home placed, or on one its manager started. */
    begin: (threadId: string, title: string, creator?: string) => {
      const turnId = TurnId.make(`${threadId}-turn`);
      const turn = { turnId, state: "running" as const, assistantMessageId: null };
      peer.threads.set(
        threadId,
        makePeerThread(threadId, {
          title,
          createdAt: BEFORE,
          ...(creator ? { createdByThreadId: ThreadId.make(creator) } : {}),
          latestTurn: { ...turn, requestedAt: BEFORE, startedAt: BEFORE, completedAt: null },
          session: {
            threadId: ThreadId.make(threadId),
            status: "running",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: BEFORE,
          },
        }),
      );
      const message = { threadId, messageId: `cp-remote-send:${threadId}:1`, role: "user" };
      event("thread.message-sent", { ...message, text: "Go", streaming: false }, BEFORE);
    },
    say: (threadId: string, text: string, at: string) =>
      event(
        "thread.message-sent",
        { threadId, messageId: `m${++messages}`, role: "assistant", text, streaming: false },
        at,
      ),
    shell: peer.service.shell(machineId).pipe(
      Effect.map((shell) => ({ ...shell, threads: withAgentNotes(shell.threads, notes) })),
      Effect.flatMap((shell) => encodeShell(shell).pipe(Effect.flatMap(decodeShell), Effect.orDie)),
      Effect.tap(() => Effect.sleep(wait.ms)),
      Effect.flatMap((shell) =>
        wait.misses-- > 0
          ? Effect.fail(new PeerError({ kind: "timeout", detail: "No answer in time." }))
          : Effect.succeed(shell),
      ),
    ),
  };
};

const makeWorld = () => {
  const machines = { tower: makeMachine("tower"), laptop: makeMachine("laptop") };
  const at = (machineId: string) => machines[machineId as keyof typeof machines];
  const base = machines.tower.peer.service;
  const service: typeof base = {
    ...base,
    shell: (machineId) => at(machineId).shell,
    thread: (machineId, ...rest) => at(machineId).peer.service.thread(machineId, ...rest),
    dispatch: (machineId, ...rest) => at(machineId).peer.service.dispatch(machineId, ...rest),
    isReachable: (machineId) => at(machineId).peer.service.isReachable(machineId),
    linked: Effect.succeed([
      { id: "tower", label: "Tower" },
      { id: "laptop", label: "Laptop" },
    ]),
  };
  const host = {
    tags: new Map<string, string>(),
    contains: [] as number[],
    own: "9.3.0",
    linked: { tower: "9.3.0", laptop: "9.3.0" } as Record<string, string>,
  };
  return { machines, service, host };
};
type World = ReturnType<typeof makeWorld>;

const test = <A, E>(
  name: string,
  effect: (
    world: World,
  ) => Effect.Effect<
    A,
    E,
    | Layer.Success<typeof TestLayer>
    | Layer.Success<typeof MemoryRemoteAgentStore>
    | Layer.Success<typeof RemoteAgentsLive>
    | AgentMachines
    | AgentCompletionReactor
  >,
) => {
  const world = makeWorld();
  return it.effect(name, () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(START));
      yield* seed;
      return yield* effect(world);
    }).pipe(
      Effect.provide(
        RemoteAgentsLive.pipe(
          Layer.provideMerge(Layer.succeed(AgentMachines, world.service)),
          Layer.provideMerge(
            Layer.mock(AgentCompletionReactor)({ enqueueProject: () => Effect.void }),
          ),
          // Below the engine, which checks a line's linked agents against it.
          Layer.provideMerge(TestLayer),
          Layer.provideMerge(MemoryRemoteAgentStore),
        ),
      ),
    ),
  );
};

const now = Effect.map(DateTime.now, DateTime.formatIso);

/** Moves time in small steps, so the poll loop, the feed and the database keep their order. */
const pass = (ms: number) =>
  Effect.gen(function* () {
    for (let left = ms; left > 0; left -= 50) {
      yield* TestClock.adjust(Math.min(50, left));
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
    }
  });

/** One run of the home's server. Close it and open another for a restart. */
const openHome = ({ host }: World) =>
  Effect.gen(function* () {
    const evidence: AgentEvidence[] = [];
    const newWork = new Set<string>();
    const scope = yield* Scope.make();
    const facts = yield* Effect.gen(function* () {
      const bridge = yield* makeRemoteAgentBridge;
      const pullRequests = yield* StatusFactsReactor.make;
      const releases = yield* ReleaseFactsReactor.make;
      yield* bridge.start();
      yield* pullRequests.start;
      yield* releases.start;
      yield* startLiveWiring;
      return { pullRequests, releases };
    }).pipe(
      Effect.provideService(StatusProgressSinks, new Set()),
      Effect.provideService(AgentNotes, makeAgentNotes()),
      Effect.provideService(AddStatusEvidence, (found) =>
        Effect.sync(() => void evidence.push(found)),
      ),
      Effect.provideService(ReportNewWork, (_project, agent) =>
        Effect.sync(() => void newWork.add(agent)),
      ),
      Effect.provideService(PublishedReleases, {
        tags: () => Effect.sync(() => new Map(host.tags)),
        contains: (_repository, _tag, number) => Effect.sync(() => host.contains.includes(number)),
      }),
      Effect.provideService(InstalledVersions, {
        own: Effect.sync(() => ({ id: "home", label: "Desk", version: host.own })),
        linkedIds: Effect.sync(() => Object.keys(host.linked)),
        linked: Effect.sync(() =>
          Object.entries(host.linked).map(([key, version]) => ({ id: key, label: key, version })),
        ),
      }),
      Effect.provideService(Scope.Scope, scope),
    );
    return {
      newWork,
      /** What agents said since the last call, as the model would have got it. */
      heard: () => evidence.splice(0).map((e) => [e.statusId as string, e.text]),
      /** Two polls at their slowest, then everything they caused. */
      settle: pass(8_000).pipe(
        Effect.andThen(facts.pullRequests.drain),
        Effect.andThen(facts.releases.drain),
      ),
      close: Scope.close(scope, Exit.void),
    };
  });

const coordinator = (change: Omit<Extract<ProjectStatusChange, { kind: "upsert" }>, "kind">) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* engine.dispatch({
      type: "project.status.set",
      commandId: CommandId.make(`mcp-status:${id()}`),
      projectId: PROJECT,
      actorThreadId: OWNER,
      change: { kind: "upsert", ...change },
      createdAt: yield* now,
    });
  });

const lines = Effect.gen(function* () {
  const snapshots = yield* ProjectionSnapshotQuery;
  const project = Option.getOrThrow(yield* snapshots.getProjectShellById(PROJECT));
  return project.assistant?.statuses ?? [];
});

const brief = (line: ProjectStatus) =>
  [
    line.id,
    line.kind,
    ...(line.deployVersion ? [line.deployVersion] : []),
    ...(line.closed ? [line.closed.as] : []),
    `"${line.summary}"`,
  ].join(" ");

/** The whole board as its two tabs show it, with what already left it. */
const board = Effect.map(lines, (all) => {
  const tab = (nextDeploy: boolean) =>
    all.filter((l) => !l.dismissedAt && (l.nextDeploy ?? false) === nextDeploy).map(brief);
  return {
    nextDeploy: tab(true),
    everythingElse: tab(false),
    gone: all.filter((l) => l.dismissedAt).map(brief),
  };
});

/** Newest first. */
const historyOf = (statusId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { updates } = yield* readStatusUpdates(sql, { projectId: PROJECT, statusId, limit: 50 });
    return updates.map((update) => update.text);
  });

const localPullRequest = (number: number, fields: Partial<ThreadPullRequestSnapshot>) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    const key = { host: "github.com", repository: REPOSITORY, number };
    yield* engine.dispatch({
      type: "thread.pull-request.link",
      commandId: id(),
      threadId: AGENT,
      ...key,
      url: `https://github.com/${REPOSITORY}/pull/${number}`,
      source: "agent",
    });
    yield* engine.dispatch({
      type: "thread.pull-request-link.sync",
      commandId: id(),
      threadId: AGENT,
      ...key,
      snapshot: snapshot(fields),
      stack: null,
    });
  });

const place = (threadId: string, machineId: string, title: string, manager = false) =>
  Effect.gen(function* () {
    const store = yield* RemoteAgentStore;
    yield* store.put(
      makeRecord({
        threadId,
        machineId,
        title,
        homeProjectId: PROJECT,
        creatorThreadId: OWNER,
        createdAt: BEFORE,
        lastPhase: "running",
        ...(manager ? { manager: true } : {}),
      }),
    );
  });

test("replays a release on both tabs while the status model is unavailable", (world) =>
  Effect.gen(function* () {
    const { tower, laptop } = world.machines;
    const { host } = world;

    yield* place("totals-agent", "tower", "Totals");
    yield* place("search-lead", "tower", "Search", true);
    yield* place("shared-agent", "laptop", "Export and docs");
    tower.begin("totals-agent", "Totals");
    tower.begin("search-lead", "Search");
    tower.begin("search-reviewer", "Review search", "search-lead");
    laptop.begin("shared-agent", "Export and docs");

    const line = (statusId: string, title: string, agents: string[], nextDeploy: boolean) =>
      coordinator({
        id: ProjectStatusId.make(statusId),
        title,
        summary: `${title} started`,
        statusKind: "in-progress",
        agents: agents.map((agent) => ThreadId.make(agent)),
        nextDeploy,
        ...(nextDeploy ? { deployVersion: VERSION } : {}),
      });
    yield* line("totals", "Totals", ["totals-agent"], true);
    yield* line("search", "Search", ["search-lead"], true);
    yield* line("polish", "Polish", [], true);
    yield* line("export", "Export", ["shared-agent"], false);
    yield* line("docs", "Docs", ["shared-agent", AGENT], false);

    const expected = {
      nextDeploy: [
        `totals in-progress ${VERSION} "Totals started"`,
        `search in-progress ${VERSION} "Search started"`,
        `polish in-progress ${VERSION} "Polish started"`,
      ],
      everythingElse: [`export in-progress "Export started"`, `docs in-progress "Docs started"`],
      gone: [] as string[],
    };
    const histories: Record<string, string[]> = {};
    for (const { id: key } of yield* lines) histories[key] = yield* historyOf(key);
    /** After every step: both tabs in full, and every line's history. Soft, so one gap hides no other. */
    const check = (step: string, added: Record<string, string[]> = {}) =>
      Effect.gen(function* () {
        for (const [key, texts] of Object.entries(added))
          histories[key] = [...texts, ...(histories[key] ?? [])];
        expect.soft(yield* board, step).toEqual(expected);
        const found: Record<string, string[]> = {};
        for (const { id: key } of yield* lines) found[key] = yield* historyOf(key);
        expect.soft(found, step).toEqual(histories);
      });

    let home = yield* openHome(world);
    yield* home.settle;
    expect.soft(home.heard()).toEqual([]);
    yield* check("start");

    // Without a model, words reach the queue and the line keeps what it last said.
    tower.say("totals-agent", "The totals now add up.", yield* now);
    yield* home.settle;
    expect.soft(home.heard()).toEqual([["totals", "The totals now add up."]]);
    yield* check("progress");

    tower.change("totals-agent", { hasPendingUserInput: true });
    yield* home.settle;
    expect.soft(home.heard()).toEqual([["totals", "Waiting for an answer."]]);
    yield* check("blocker");

    tower.change("totals-agent", { hasPendingUserInput: false });
    yield* home.settle;
    expect.soft(home.heard()).toEqual([["totals", "The agent is working again."]]);
    yield* check("resolution");

    // One agent on two lines: each line gets its own evidence and its own fact.
    laptop.say("shared-agent", "The export and its guide are drafted.", yield* now);
    laptop.change("shared-agent", { pullRequests: [pullRequest(20)] });
    yield* home.settle;
    expect.soft(home.heard()).toEqual([
      ["export", "The export and its guide are drafted."],
      ["docs", "The export and its guide are drafted."],
    ]);
    yield* check("one report for two lines", {
      export: ["A pull request is open."],
      docs: ["A pull request is open."],
    });

    // The coordinator finishes a line, then drops it from the release.
    yield* coordinator({ id: ProjectStatusId.make("polish"), statusKind: "done" });
    yield* coordinator({ id: ProjectStatusId.make("polish"), nextDeploy: false });
    yield* home.settle;
    expected.nextDeploy.splice(2, 1);
    expected.everythingElse.unshift(`polish done "Polish started"`);
    yield* check("dropped");
    // Moving it back brings its release back, and dropping it again leaves it out.
    yield* coordinator({ id: ProjectStatusId.make("polish"), nextDeploy: true });
    expect
      .soft((yield* board).nextDeploy[2], "moved back")
      .toBe(`polish done ${VERSION} "Polish started"`);
    yield* coordinator({ id: ProjectStatusId.make("polish"), nextDeploy: false });
    yield* check("dropped again");

    yield* coordinator({
      id: ProjectStatusId.make("export"),
      nextDeploy: true,
      deployVersion: VERSION,
    });
    expected.everythingElse.splice(1, 1);
    expected.nextDeploy.push(`export in-progress ${VERSION} "Export started"`);
    yield* check("pulled forward");
    // A result that was already on its way moves nothing back.
    laptop.say("shared-agent", "The export was planned for later.", yield* now);
    laptop.change("shared-agent", { pullRequests: [pullRequest(20, { checksState: "failing" })] });
    yield* pass(20_000);
    yield* home.settle;
    expect.soft(home.heard()).toHaveLength(2);
    yield* check("late result", {
      export: ["The pull request's checks are failing."],
      docs: ["The pull request's checks are failing."],
    });

    // New work is offered once to whoever places it. The app adds no line by itself here.
    yield* place("billing-agent", "laptop", "Billing");
    laptop.begin("billing-agent", "Billing");
    laptop.say("billing-agent", "Invoices load again.", yield* now);
    // A small reviewer belongs to its manager's line.
    tower.say("search-reviewer", "The search review found nothing.", yield* now);
    yield* home.settle;
    expect.soft([...home.newWork]).toEqual(["billing-agent"]);
    expect.soft(home.heard()).toEqual([["search", "The search review found nothing."]]);
    yield* check("new work and a reviewer");

    // A merge, seen through one slow and one missed poll.
    tower.wait.ms = 2_900;
    tower.wait.misses = 1;
    tower.change("totals-agent", { pullRequests: [pullRequest(7, { state: "merged" })] });
    yield* localPullRequest(9, { state: "merged" });
    yield* pass(8_000);
    tower.wait.ms = 20;
    yield* home.settle;
    yield* check("merge", {
      totals: ["The pull request is merged."],
      docs: ["The pull request is merged."],
    });

    // The home is down while the manager's pull request merges.
    tower.change("search-lead", { pullRequests: [pullRequest(8, {}, yield* now)] });
    yield* home.settle;
    yield* check("second pull request", { search: ["A pull request is open."] });
    yield* home.close;
    yield* TestClock.adjust("1 hour");
    tower.change("search-lead", {
      pullRequests: [pullRequest(8, { state: "merged" }, START)],
    });
    home = yield* openHome(world);
    yield* home.settle;
    yield* check("merge during a restart", { search: ["The pull request is merged."] });

    for (const statusId of ["totals", "search"])
      yield* coordinator({ id: ProjectStatusId.make(statusId), statusKind: "done" });
    expected.nextDeploy.splice(
      0,
      2,
      `totals done ${VERSION} "Totals started"`,
      `search done ${VERSION} "Search started"`,
    );
    yield* check("ready to ship");

    host.contains = [7, 8];
    host.tags.set(`v${VERSION}`, yield* now);
    yield* pass(61_000);
    yield* home.settle;
    expected.gone = expected.nextDeploy
      .splice(0, 2)
      .map((text) => text.replace(VERSION, `${VERSION} shipped`));
    yield* check("published", {
      totals: ["Shipped in the published release."],
      search: ["Shipped in the published release."],
      export: ["The release is published. This work still needs its ready check."],
    });

    host.own = VERSION;
    host.linked = { tower: VERSION, laptop: "9.3.0" };
    yield* pass(61_000);
    yield* home.settle;
    const installed = ["Installed on tower.", "Installed on Desk."];
    yield* check("installed", { totals: installed, search: installed, export: installed });
    yield* home.close;
  }));

test("shows facts within a few seconds, also through slow and missed polls", (world) =>
  Effect.gen(function* () {
    const { tower } = world.machines;
    const engine = yield* OrchestrationEngineService;
    yield* place("totals-agent", "tower", "Totals");
    tower.begin("totals-agent", "Totals");
    yield* coordinator({
      id: ProjectStatusId.make("totals"),
      title: "Totals",
      summary: "Totals started",
      statusKind: "in-progress",
      agents: [ThreadId.make("totals-agent")],
    });
    const seen: number[] = [];
    const scope = yield* Scope.make();
    const events = yield* engine.subscribeDomainEvents.pipe(Scope.provide(scope));
    yield* events.pipe(
      Stream.runForEach((event) =>
        event.commandId?.startsWith(FACT_PREFIX)
          ? Clock.currentTimeMillis.pipe(Effect.map((at) => void seen.push(at)))
          : Effect.void,
      ),
      Effect.forkIn(scope, { startImmediately: true }),
    );
    const home = yield* openHome(world);
    yield* home.settle;
    const delays: number[] = [];
    for (let i = 0; i < 100; i++) {
      // One poll in ten is slow and one in twenty gets no answer.
      tower.wait.ms = i % 10 === 5 ? 2_900 : 40;
      tower.wait.misses = i % 20 === 10 ? 1 : 0;
      yield* pass(50 * (1 + ((i * 37) % 60)));
      const from = yield* Clock.currentTimeMillis;
      const before = seen.length;
      tower.change("totals-agent", {
        pullRequests: [pullRequest(7, { state: i % 2 ? "closed" : "open" })],
      });
      while (seen.length === before && (yield* Clock.currentTimeMillis) - from < 60_000)
        yield* pass(50);
      delays.push((yield* Clock.currentTimeMillis) - from);
    }
    delays.sort((a, b) => a - b);
    const summary = {
      median: delays[50]!,
      p95: delays[94]!,
      worst: delays.at(-1)!,
      within10: delays.filter((ms) => ms <= 10_000).length,
    };
    yield* Effect.logInfo("fact delay in ms", summary);
    expect(summary.median).toBeLessThan(5_000);
    expect(summary.worst).toBeLessThan(15_000);
    expect(summary.within10).toBeGreaterThanOrEqual(95);
    yield* home.close;
    yield* Scope.close(scope, Exit.void);
  }));
