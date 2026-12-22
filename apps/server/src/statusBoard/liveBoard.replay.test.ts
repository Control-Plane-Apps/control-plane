/**
 * A release from first progress to installed, with made-up data: one home, two
 * linked machines and lines on both tabs. It runs once without a status model
 * and once with scripted replies. The bridge, its poll loop, the engine, the
 * database, the fact reactors, new work and the coordinator's status tool are
 * the real ones. The machines, the code host and the model's words are not.
 */
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  MessageId,
  OrchestrationShellSnapshot,
  ProjectStatusId,
  ThreadId,
  TurnId,
  type OrchestrationEvent,
  type OrchestrationThreadShell,
  type ProjectId,
  type ProjectStatus,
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
import {
  parseChanges,
  statusQueue,
  statusWrite,
  validatedChanges,
  type Evidence,
} from "../orchestration/statusModel.ts";
import { readStatusUpdates } from "../orchestration/statusUpdates.ts";
import { makeStatusCore } from "../mcp/toolkits/agents/statusHandlers.ts";
import type { StatusSetInput } from "../mcp/toolkits/agents/tools.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AgentNotes, makeAgentNotes, withAgentNotes } from "./agentNotes.ts";
import { InstalledVersions, appRepository } from "./installedVersions.ts";
import { StatusProgressSinks } from "./linkedProgress.ts";
import * as LiveWiring from "./liveWiring.ts";
import { PublishedReleases } from "./releaseFacts.ts";
import * as ReleaseFactsReactor from "./releaseFactsReactor.ts";
import type { NewAgent } from "./statusBoardActions.ts";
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
    | ServerSettings.ServerSettingsService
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
          Layer.provideMerge(ServerSettings.layerTest()),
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

const PROMPT_WAKE = "New agents are waiting.";
const encodeReply = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface Script {
  /** How long each reply takes, in turn. */
  readonly delays: readonly number[];
  /** Raw changes and actions, as a model would write them. */
  readonly reply: (
    events: readonly Evidence[],
    agents: readonly NewAgent[],
  ) => { readonly changes: readonly object[]; readonly actions?: readonly object[] };
}

/**
 * Stands in for the status model's reactor, which can't take evidence yet. The
 * queue, the reply checks and the write rules are the real ones.
 */
const attachModel = (wiring: LiveWiring.LiveWiringShape, script: Script) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    const scope = yield* Effect.scope;
    const state = { replies: 0, busy: false };
    const enqueue = statusQueue(
      (projectId, batch, superseded) =>
        Effect.gen(function* () {
          const before = (yield* lines).filter((l) => !l.dismissedAt && !l.scheduleId);
          const events = batch.filter((event) => event.text !== PROMPT_WAKE);
          const agents = yield* wiring.pending(projectId);
          state.busy = true;
          yield* Effect.sleep(script.delays[state.replies++ % script.delays.length]!);
          state.busy = false;
          const { changes, actions } = script.reply(events, agents);
          const proposed = (yield* parseChanges(encodeReply({ changes }))).changes;
          for (const change of validatedChanges(before, events, proposed)) {
            const old = before.find((l) => l.id === change.id);
            const write = statusWrite(old, change, (yield* historyOf(change.id))[0]);
            const fresh = (yield* lines).find((l) => l.id === change.id);
            if (!write || fresh?.updatedAt !== old?.updatedAt || superseded(change.id)) continue;
            yield* engine.dispatch({
              type: "project.status.set",
              projectId,
              actor: "status-model",
              ...write,
              commandId: CommandId.make(`status-model:${NodeCrypto.randomUUID()}`),
              createdAt: yield* now,
            });
          }
          yield* wiring.apply(projectId, actions);
        }),
      () => {},
    );
    const add = (projectId: ProjectId, event: Evidence) =>
      Effect.suspend(() => {
        const work = enqueue(projectId, event);
        return work ? Effect.asVoid(Effect.forkIn(work, scope)) : Effect.void;
      });
    yield* wiring.attach({
      addEvidence: ({ projectId, statusId, text, from, at }) =>
        add(projectId, { ids: [statusId], text, from, at }),
      ask: (projectId) =>
        now.pipe(
          Effect.flatMap((at) =>
            add(projectId, { ids: [], text: PROMPT_WAKE, from: "new work", at }),
          ),
          Effect.as(true),
        ),
    });
    return state;
  });

/** One run of the home's server. Close it and open another for a restart. */
const openHome = ({ host }: World, script?: Script) =>
  Effect.gen(function* () {
    const evidence: LiveWiring.AgentEvidence[] = [];
    const scope = yield* Scope.make();
    const home = yield* Effect.gen(function* () {
      const bridge = yield* makeRemoteAgentBridge;
      const pullRequests = yield* StatusFactsReactor.make;
      const releases = yield* ReleaseFactsReactor.make;
      const wiring = yield* LiveWiring.make;
      yield* bridge.start();
      yield* pullRequests.start;
      yield* releases.start;
      yield* wiring.start;
      // An unavailable model takes evidence and never answers.
      const model = script
        ? yield* attachModel(wiring, script)
        : yield* wiring
            .attach({
              addEvidence: (found) => Effect.sync(() => void evidence.push(found)),
              ask: () => Effect.succeed(false),
            })
            .pipe(Effect.as(undefined));
      return { pullRequests, releases, wiring, model };
    }).pipe(
      Effect.provideService(StatusProgressSinks, new Set()),
      Effect.provideService(AgentNotes, makeAgentNotes()),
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
      waiting: Effect.map(home.wiring.pending(PROJECT), (agents) => agents.map((a) => a.title)),
      thinking: () => home.model?.busy === true,
      /** What agents said since the last call, while no model takes it. */
      heard: () => evidence.splice(0).map((e) => [e.statusId as string, e.text]),
      /** Two polls at their slowest and two replies, then everything they caused. */
      settle: pass(script ? 18_000 : 8_000).pipe(
        Effect.andThen(home.pullRequests.drain),
        Effect.andThen(home.releases.drain),
      ),
      close: Scope.close(scope, Exit.void),
    };
  });

/** The coordinator's own status tool. */
const coordinator = (input: Omit<StatusSetInput, "projectId">) =>
  Effect.gen(function* () {
    const { set } = yield* makeStatusCore;
    yield* set({ actorThreadId: OWNER, projectId: PROJECT, note: null }, {
      ...input,
      projectId: PROJECT,
    } as StatusSetInput);
  });

/** The user asks, and the coordinator does it in the turn that started. */
const asUserAsked = <A, E, R>(words: string, work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    const turnId = TurnId.make(`turn-${id()}`);
    const session = (status: "running" | "ready") =>
      Effect.gen(function* () {
        const createdAt = yield* now;
        yield* engine.dispatch({
          type: "thread.session.set",
          commandId: id(),
          threadId: OWNER,
          session: {
            threadId: OWNER,
            status,
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: status === "running" ? turnId : null,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        });
      });
    yield* engine.dispatch({
      type: "thread.turn.start",
      commandId: id(),
      threadId: OWNER,
      message: { messageId: MessageId.make(id()), role: "user", text: words, attachments: [] },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: yield* now,
    });
    yield* session("running");
    yield* work;
    yield* session("ready");
  });

const lines = Effect.gen(function* () {
  const snapshots = yield* ProjectionSnapshotQuery;
  const project = Option.getOrThrow(yield* snapshots.getProjectShellById(PROJECT));
  return project.assistant?.statuses ?? [];
});

interface Shown {
  tab: "Next deploy" | "Everything else" | "gone";
  kind: string;
  summary: string;
  agents: string[];
  version?: string;
  closed?: string;
}
const shown = (line: ProjectStatus): Shown => ({
  tab: line.dismissedAt ? "gone" : line.nextDeploy ? "Next deploy" : "Everything else",
  kind: line.kind ?? "",
  summary: line.summary,
  agents: [...(line.agents ?? [])],
  ...(line.deployVersion ? { version: line.deployVersion } : {}),
  ...(line.closed ? { closed: line.closed.as } : {}),
});

/** Every line with its tab, so one that moved, left or appeared shows up. */
const board = Effect.map(lines, (all): Record<string, Shown> =>
  Object.fromEntries(all.map((l) => [l.id, shown(l)])),
);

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

const place = (
  threadId: string,
  machineId: string,
  title: string,
  { manager = false, createdAt = BEFORE } = {},
) =>
  Effect.gen(function* () {
    const store = yield* RemoteAgentStore;
    yield* store.put(
      makeRecord({
        threadId,
        machineId,
        title,
        homeProjectId: PROJECT,
        creatorThreadId: OWNER,
        createdAt,
        lastPhase: "running",
        ...(manager ? { manager: true } : {}),
      }),
    );
  });

/** What the scripted model makes of each thing an agent says. */
const REPLIES: Record<string, { progress: string; statusKind: string; signal?: string }> = {
  "The totals now add up.": { progress: "Totals add up again.", statusKind: "in-progress" },
  "Waiting for an answer.": {
    progress: "Totals work needs an answer to continue.",
    statusKind: "waiting",
    signal: "hold",
  },
  "Work has resumed.": { progress: "Totals work continues.", statusKind: "in-progress" },
  "The export and its guide are drafted.": {
    progress: "A first draft is written.",
    statusKind: "in-progress",
  },
  // A model that oversteps: agents never finish a line.
  "The export was planned for later.": { progress: "This waits for later.", statusKind: "done" },
  "The search review found nothing.": {
    progress: "A review of search found no problems.",
    statusKind: "in-progress",
  },
};
const SCRIPT: Script = {
  delays: [4_000],
  reply: (events, agents) => ({
    changes: events.flatMap(({ ids, text }) =>
      ids.map((statusId) => ({
        id: statusId,
        title: statusId.charAt(0).toUpperCase() + statusId.slice(1),
        ...REPLIES[text],
      })),
    ),
    // It wants a line for every agent, also for one that only reviews.
    actions: agents.map(({ agent, title }) => ({
      action: "add",
      agent,
      title,
      summary: `${title} is being repaired.`,
      reason: `${title} needs its own work.`,
    })),
  }),
};

const replay = (world: World, script?: Script) =>
  Effect.gen(function* () {
    const { tower, laptop } = world.machines;
    const { host } = world;

    yield* place("totals-agent", "tower", "Totals");
    yield* place("search-lead", "tower", "Search", { manager: true });
    yield* place("shared-agent", "laptop", "Export and docs");
    tower.begin("totals-agent", "Totals");
    tower.begin("search-lead", "Search");
    tower.begin("search-reviewer", "Review search", "search-lead");
    laptop.begin("shared-agent", "Export and docs");

    const expected: Record<string, Shown> = {};
    const line = (title: string, agents: string[], nextDeploy: boolean) => {
      const statusId = title.toLowerCase();
      expected[statusId] = {
        tab: nextDeploy ? "Next deploy" : "Everything else",
        kind: "in-progress",
        summary: `${title} started`,
        agents,
        ...(nextDeploy ? { version: VERSION } : {}),
      };
      return coordinator({
        id: ProjectStatusId.make(statusId),
        title,
        summary: `${title} started`,
        kind: "in-progress",
        agents,
        nextDeploy,
        ...(nextDeploy ? { deployVersion: VERSION } : {}),
      });
    };
    yield* line("Totals", ["totals-agent"], true);
    yield* line("Search", ["search-lead"], true);
    yield* line("Polish", [], true);
    yield* line("Export", ["shared-agent"], false);
    yield* line("Docs", ["shared-agent", AGENT], false);

    const histories: Record<string, string[]> = {};
    for (const { id: key } of yield* lines) histories[key] = yield* historyOf(key);
    const added = (texts: Record<string, string[]>) => {
      for (const [key, news] of Object.entries(texts))
        histories[key] = [...news, ...(histories[key] ?? [])];
    };
    /** After every step: every line on both tabs and its history. Soft, so one gap hides no other. */
    const check = (step: string, facts: Record<string, string[]> = {}) =>
      Effect.gen(function* () {
        added(facts);
        expect.soft(yield* board, step).toEqual(expected);
        const found: Record<string, string[]> = {};
        for (const { id: key } of yield* lines) found[key] = yield* historyOf(key);
        expect.soft(found, step).toEqual(histories);
      });

    let home = yield* openHome(world, script);
    /** An agent's words reach these lines: written by the model, or only queued without one. */
    const words = (text: string, statusIds: string[], written = statusIds) => {
      if (!script)
        return expect.soft(home.heard(), text).toEqual(statusIds.map((key) => [key, text]));
      for (const key of written) {
        expected[key]!.summary = REPLIES[text]!.progress;
        added({ [key]: [REPLIES[text]!.progress] });
      }
    };

    yield* home.settle;
    words("", []);
    yield* check("start");

    tower.say("totals-agent", "The totals now add up.", yield* now);
    yield* home.settle;
    words("The totals now add up.", ["totals"]);
    yield* check("progress");

    tower.change("totals-agent", { hasPendingUserInput: true });
    yield* home.settle;
    words("Waiting for an answer.", ["totals"]);
    if (script) expected.totals!.kind = "waiting";
    yield* check("blocker");

    tower.change("totals-agent", { hasPendingUserInput: false });
    yield* home.settle;
    words("Work has resumed.", ["totals"]);
    expected.totals!.kind = "in-progress";
    yield* check("resolution");

    // One agent on two lines: each line gets its own evidence and its own fact.
    laptop.say("shared-agent", "The export and its guide are drafted.", yield* now);
    laptop.change("shared-agent", { pullRequests: [pullRequest(20)] });
    yield* home.settle;
    added({ export: ["A pull request is open."], docs: ["A pull request is open."] });
    words("The export and its guide are drafted.", ["export", "docs"]);
    yield* check("one report for two lines");

    // The user has the coordinator drop a finished line from the release.
    const polish = { id: ProjectStatusId.make("polish"), kind: "done" as const };
    yield* coordinator(polish);
    yield* asUserAsked("Leave polish out.", coordinator({ ...polish, nextDeploy: false }));
    yield* home.settle;
    expected.polish = {
      tab: "Everything else",
      kind: "done",
      summary: "Polish started",
      agents: [],
    };
    yield* check("dropped");
    yield* asUserAsked("Put it back.", coordinator({ ...polish, nextDeploy: true }));
    expected.polish = { ...expected.polish, tab: "Next deploy", version: VERSION };
    yield* check("moved back with its release");
    yield* asUserAsked("No, leave it out.", coordinator({ ...polish, nextDeploy: false }));
    delete expected.polish.version;
    expected.polish.tab = "Everything else";
    yield* check("dropped again");

    // Pulled forward while a result about it is on its way, and with a model already being read.
    yield* pass(20_000);
    laptop.say("shared-agent", "The export was planned for later.", yield* now);
    for (let i = 0; i < 120 && !home.thinking(); i++) yield* pass(50);
    yield* asUserAsked(
      "Ship export now.",
      coordinator({
        id: ProjectStatusId.make("export"),
        kind: "in-progress",
        nextDeploy: true,
        deployVersion: VERSION,
      }),
    );
    yield* home.settle;
    expected.export = { ...expected.export!, tab: "Next deploy", version: VERSION };
    words("The export was planned for later.", ["export", "docs"], ["docs"]);
    yield* check("pulled forward, with a late result");
    laptop.change("shared-agent", { pullRequests: [pullRequest(20, { checksState: "failing" })] });
    yield* home.settle;
    yield* check("late fact", {
      export: ["The pull request's checks are failing."],
      docs: ["The pull request's checks are failing."],
    });

    // Four new agents: one names a line, one is new work and two only check something.
    const createdAt = yield* now;
    yield* place("docs-helper", "tower", "manager: Docs", { manager: true, createdAt });
    yield* place("billing-agent", "laptop", "Billing", { createdAt });
    yield* place("export-check", "laptop", "Review the export", { createdAt });
    yield* place("backup-check", "laptop", "Audit the backups", { createdAt });
    tower.begin("docs-helper", "manager: Docs");
    laptop.begin("billing-agent", "Billing");
    laptop.begin("export-check", "Review the export");
    laptop.begin("backup-check", "Audit the backups");
    laptop.say("billing-agent", "Invoices load again.", yield* now);
    // A reviewer under a manager speaks for the manager's line.
    tower.say("search-reviewer", "The search review found nothing.", yield* now);
    yield* home.settle;
    words("The search review found nothing.", ["search"]);
    yield* check("a manager's reviewer, and new agents the coordinator may still link");
    yield* pass(50_000);
    yield* home.settle;
    expected.docs!.agents.push("docs-helper");
    if (script) {
      expected.billing = {
        tab: "Everything else",
        kind: "in-progress",
        summary: "Billing is being repaired.",
        agents: ["billing-agent"],
      };
      added({ billing: ["Billing needs its own work."] });
      // A check joins the line it checks, or gets none.
      expected.export.agents.push("export-check");
    }
    expect
      .soft((yield* home.waiting).toSorted(), "waiting agents")
      .toEqual(script ? [] : ["Audit the backups", "Billing", "Review the export"]);
    yield* check("new work");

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
    home = yield* openHome(world, script);
    yield* home.settle;
    yield* check("merge during a restart", { search: ["The pull request is merged."] });

    for (const statusId of ["totals", "search"]) {
      yield* coordinator({ id: ProjectStatusId.make(statusId), kind: "done" });
      expected[statusId]!.kind = "done";
    }
    yield* check("ready to ship");

    host.contains = [7, 8];
    host.tags.set(`v${VERSION}`, yield* now);
    // It looks once a minute, and an edit just before can use up the next look.
    yield* pass(121_000);
    yield* home.settle;
    for (const statusId of ["totals", "search"])
      expected[statusId] = { ...expected[statusId]!, tab: "gone", closed: "shipped" };
    yield* check("published", {
      totals: ["Shipped in the published release."],
      search: ["Shipped in the published release."],
      export: ["The release is published. This work still needs its ready check."],
    });
    const { list } = yield* makeStatusCore;
    const listed = (all: boolean) =>
      Effect.map(list(PROJECT, all ? { includeHidden: true } : {}), ({ statuses }) =>
        statuses.map((status) => status.id as string),
      );
    expect.soft(yield* listed(false), "left the board").not.toContain("totals");
    expect.soft(yield* listed(true), "still retrievable").toContain("totals");

    host.own = VERSION;
    host.linked = { tower: VERSION, laptop: "9.3.0" };
    yield* pass(11 * 60_000);
    yield* home.settle;
    yield* check("installed", { export: ["Installed on tower.", "Installed on Desk."] });

    // Nothing that comes later changes what shipped, or repeats it as new work.
    const shipped = (yield* lines).find((l) => l.id === "totals");
    tower.change("totals-agent", {
      pullRequests: [pullRequest(7, { state: "merged", checksState: "failing" })],
    });
    tower.say("totals-agent", "The totals need another look.", yield* now);
    yield* place("totals-again", "tower", "Totals", { createdAt: yield* now });
    tower.begin("totals-again", "Totals");
    tower.say("totals-again", "The totals are open again.", yield* now);
    yield* pass(60_000);
    yield* home.settle;
    yield* check("after shipping");
    expect.soft((yield* lines).find((l) => l.id === "totals")).toEqual(shipped);
    expect.soft(yield* home.waiting, "no repeat").not.toContain("Totals");
    yield* home.close;
  });

test("replays a release on both tabs while the status model is unavailable", (world) =>
  replay(world));

test("replays the same release with scripted model replies", (world) => replay(world, SCRIPT));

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
      kind: "in-progress",
      agents: ["totals-agent"],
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

test("shows what agents say within ten seconds for most events, model included", (world) =>
  Effect.gen(function* () {
    const { tower, laptop } = world.machines;
    const engine = yield* OrchestrationEngineService;
    const names = ["Totals", "Search", "Export", "Docs", "Billing", "Alerts", "Backups", "Themes"];
    const said = ["The next part is written.", "The first cause is known.", "The fix is drafted."];
    const agents = names.map((title, i) => ({
      title,
      statusId: title.toLowerCase(),
      threadId: `${title.toLowerCase()}-agent`,
      machine: i % 2 ? laptop : tower,
    }));
    for (const { title, statusId, threadId, machine } of agents) {
      yield* place(threadId, machine === tower ? "tower" : "laptop", title);
      machine.begin(threadId, title);
      yield* coordinator({
        id: ProjectStatusId.make(statusId),
        title,
        summary: `${title} started`,
        kind: "in-progress",
        agents: [threadId],
      });
    }
    /** What was said and is not on its line yet. */
    const open = new Map<string, { text: string; from: number }>();
    const delays: number[] = [];
    const scope = yield* Scope.make();
    const events = yield* engine.subscribeDomainEvents.pipe(Scope.provide(scope));
    yield* events.pipe(
      Stream.runForEach((event) =>
        Effect.map(Clock.currentTimeMillis, (at) => {
          if (event.type !== "project.status-updated") return;
          const waiting = open.get(event.payload.statusId);
          if (waiting === undefined || event.payload.update?.text !== waiting.text) return;
          open.delete(event.payload.statusId);
          delays.push(at - waiting.from);
        }),
      ),
      Effect.forkIn(scope, { startImmediately: true }),
    );
    const home = yield* openHome(world, {
      delays: [2_000, 3_000, 4_000, 6_000],
      reply: (batch) => ({
        changes: batch.flatMap(({ ids, text }) =>
          ids.map((statusId) => ({
            id: statusId,
            title: names.find((name) => name.toLowerCase() === statusId),
            progress: text,
            statusKind: "in-progress",
          })),
        ),
      }),
    });
    yield* home.settle;
    const count = 160;
    for (let i = 0; i < count; i++) {
      const { statusId, threadId, machine } = agents[i % agents.length]!;
      // One poll in ten is slow and one in twenty gets no answer.
      machine.wait.ms = i % 10 === 5 ? 2_900 : 40;
      machine.wait.misses = i % 20 === 10 ? 1 : 0;
      const text = said[Math.floor(i / agents.length) % said.length]!;
      open.set(statusId, { text, from: yield* Clock.currentTimeMillis });
      machine.say(threadId, text, yield* now);
      // Each agent speaks every 24 to 40 seconds, sometimes several at once.
      yield* pass(50 * (1 + ((i * 53) % 160)));
    }
    yield* pass(30_000);
    delays.sort((a, b) => a - b);
    const summary = {
      seen: delays.length,
      median: delays[Math.floor(delays.length / 2)]!,
      worst: delays.at(-1)!,
      within10: delays.filter((ms) => ms <= 10_000).length / count,
    };
    expect(summary.seen).toBe(count);
    expect(summary.within10).toBeGreaterThan(0.5);
    yield* home.close;
    yield* Scope.close(scope, Exit.void);
  }));
