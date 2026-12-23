import {
  CommandId,
  ProjectStatus,
  TaskId,
  type RemoteAgentRecord,
  type ThreadPullRequestLink,
} from "@cp/contracts";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import packageJson from "../../package.json" with { type: "json" };
import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { makeMemoryRemoteAgentStore, makeRecord } from "../agentMachines/testFixtures.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { InstalledVersions, appRepository, type InstalledVersion } from "./installedVersions.ts";
import { linePullRequests, makeLinkedPullRequests } from "./linePullRequests.ts";
import {
  StatusProgressSinks,
  type RoutedPullRequestChange,
  type StatusProgressSink,
} from "./linkedProgress.ts";
import { pullRequestFactPrefix } from "./pullRequestFacts.ts";
import { PublishedReleases, ReleaseLookupError } from "./releaseFacts.ts";
import { lineAtTime, make, type LookedSink } from "./releaseFactsReactor.ts";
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
  test,
} from "./statusFacts.fixture.ts";

const OWN = appRepository(packageJson.repository.url)!.split("/").slice(1).join("/");
const CLOSED = "Shipped in the published release.";
const failed = (retryAtMs?: number) => Effect.fail(new ReleaseLookupError({ retryAtMs }));

/** One server run against a made-up code host: restart by opening another. */
const server = (host: {
  tags?: string[];
  publishedAt?: string;
  /** Pull request numbers the release contains. */
  contains?: number[];
  error?: Effect.Effect<never, ReleaseLookupError> | undefined;
  own?: string;
  machines?: readonly InstalledVersion[];
  records?: readonly RemoteAgentRecord[];
}) =>
  Effect.gen(function* () {
    const sinks = new Set<StatusProgressSink>();
    const lookups: string[] = [];
    const proofs: string[] = [];
    let machineReads = 0;
    let boardReads = 0;
    const store = yield* makeMemoryRemoteAgentStore;
    for (const record of host.records ?? []) yield* store.put(record);
    const scope = yield* Scope.make();
    const reactor = yield* make.pipe(
      Effect.provideService(PublishedReleases, {
        tags: ({ repository }) => {
          lookups.push(repository);
          return (
            host.error ??
            Effect.succeed(
              new Map((host.tags ?? []).map((tag) => [tag, host.publishedAt ?? T0] as const)),
            )
          );
        },
        contains: ({ repository }, tag, number) => {
          proofs.push(`${repository}#${number}@${tag}`);
          return host.error ?? Effect.succeed(host.contains?.includes(number) ?? false);
        },
      }),
      Effect.provideService(InstalledVersions, {
        own: Effect.succeed({ id: "here", label: "Laptop", version: host.own ?? "0.0.1" }),
        linkedIds: Effect.succeed((host.machines ?? []).map((machine) => machine.id)),
        linked: Effect.sync(() => {
          machineReads += 1;
          return host.machines ?? [];
        }),
      }),
      Effect.provideService(RemoteAgentStore, {
        ...store,
        list: Effect.suspend(() => {
          boardReads += 1;
          return store.list;
        }),
      }),
      Effect.provideService(Scope.Scope, scope),
    );
    yield* reactor.start.pipe(
      Effect.provideService(StatusProgressSinks, sinks),
      Effect.provideService(Scope.Scope, scope),
    );
    return {
      host,
      lookups,
      proofs,
      machineReads: () => machineReads,
      boardReads: () => boardReads,
      drain: reactor.drain,
      check: reactor.check,
      later: TestClock.adjust("61 seconds").pipe(Effect.andThen(reactor.check)),
      stop: Scope.close(scope, Exit.void),
      looked: (machineId: string) => {
        for (const sink of sinks as Set<LookedSink>) sink.looked!(machineId);
      },
      change: (current: ThreadPullRequestLink, fields: Partial<RoutedPullRequestChange>) =>
        Effect.gen(function* () {
          for (const sink of sinks) yield* sink.pullRequest!(routed(null, current, fields));
        }),
    };
  });

const decodeLines = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(ProjectStatus)));
const line = (statusId = "ship") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ lines: string }>`SELECT json_extract(
      assistant_json,'$.statuses') AS lines FROM projection_projects`;
    return (yield* decodeLines(row!.lines)).find((status) => status.id === statusId)!;
  });
const merged = (number = 7, repository = "acme/app") => ({
  ...link({ state: "merged" }, repository),
  number,
});
const done = { statusKind: "done", nextDeploy: true } as const;

test(
  "ships a finished line once its merged work is in the published release",
  Effect.gen(function* () {
    yield* linkLocally(merged(7));
    yield* linkLocally(merged(8));
    yield* shipLine({ nextDeploy: true, deployVersion: "9.4.0" });
    const run = yield* server({
      tags: ["v9.3.0", "9.4.0-beta"],
      contains: [7, 8],
      own: "9.4.0",
      machines: [{ id: "there", label: "Desk", version: "9.4.0" }],
    });
    yield* run.check;
    yield* run.check;
    expect(run.lookups).toEqual(["acme/app"]);
    expect(yield* history).toEqual([]);

    run.host.tags = ["v9.4.0"];
    yield* run.later;
    expect(yield* history).toEqual([
      "The release is published. This work still needs its ready check.",
    ]);
    // Not finished, so nothing is proven and it stays.
    expect(run.proofs).toEqual([]);
    expect((yield* line()).dismissedAt).toBeUndefined();

    const asked = run.lookups.length;
    yield* shipLine(done);
    yield* run.later;
    yield* run.later;
    expect((yield* line()).closed).toMatchObject({ as: "shipped", by: "release" });
    expect((yield* history)[0]).toBe(CLOSED);
    expect(run.proofs).toEqual(["acme/app#7@v9.4.0", "acme/app#8@v9.4.0"]);
    // Found, so the host is not asked again. This app's version says nothing about that repository.
    expect(run.lookups).toHaveLength(asked);
    expect(run.machineReads()).toBe(0);
  }),
);

test(
  "checks a board once for a burst of edits",
  Effect.gen(function* () {
    yield* linkLocally(merged(7));
    yield* shipLine({ nextDeploy: true, deployVersion: "9.4.0" });
    const run = yield* server({ tags: ["9.4.0"], contains: [7] });
    yield* TestClock.adjust("1 second");
    yield* run.drain;
    const before = run.boardReads();
    for (let edit = 0; edit < 10; edit++) yield* shipLine({ summary: `Edit ${edit}` });
    yield* shipLine(done);
    expect(run.boardReads()).toBe(before);
    yield* TestClock.adjust("1 second");
    yield* run.drain;
    expect(run.boardReads()).toBe(before + 1);
    // The one check saw the last edit, and the next edit gets its own.
    expect((yield* line()).closed?.as).toBe("shipped");
    yield* setLine({
      id: "other",
      title: "Other",
      summary: "Next",
      nextDeploy: true,
      statusKind: "in-progress",
      deployVersion: "9.5.0",
    });
    yield* TestClock.adjust("1 second");
    yield* run.drain;
    expect(run.boardReads()).toBe(before + 2);
  }),
);

test(
  "keeps a line whose work is not all proven, and asks once per pull request",
  Effect.gen(function* () {
    yield* linkLocally(merged(7));
    yield* linkLocally(merged(8));
    yield* shipLine({ ...done, deployVersion: "9.4.0" });
    const run = yield* server({ tags: ["9.4.0"], contains: [7] });
    yield* run.later;
    yield* run.later;
    expect((yield* line()).dismissedAt).toBeUndefined();
    expect(yield* history).toEqual(["The release is published."]);
    expect(run.proofs).toEqual(["acme/app#7@9.4.0", "acme/app#8@9.4.0"]);
    expect(run.lookups).toHaveLength(1);
    // An open pull request needs no question at all.
    yield* linkLocally({ ...link(), number: 9 });
    yield* run.later;
    expect(run.proofs).toHaveLength(2);
  }),
);

test(
  "ships a line without a release of its own through what it merged, never against its own",
  Effect.gen(function* () {
    yield* linkLocally(merged(7));
    yield* shipLine(done);
    const run = yield* server({ tags: ["9.4.0", "9.5.0"], contains: [7] });
    yield* run.later;
    // Nobody on this board named a release.
    expect(run.lookups).toEqual([]);
    yield* shipLine({ ...done, deployVersion: "9.6.0" });
    yield* setLine({
      id: "other",
      title: "Other",
      summary: "Building",
      statusKind: "in-progress",
      nextDeploy: true,
      deployVersion: "9.4.0",
    });
    yield* run.later;
    expect(run.proofs).toEqual([]);
    expect((yield* line()).dismissedAt).toBeUndefined();

    yield* shipLine({ ...done, nextDeploy: false });
    yield* shipLine(done);
    expect((yield* line()).deployVersion).toBeUndefined();
    yield* run.later;
    expect((yield* line()).closed?.as).toBe("shipped");
  }),
);

test(
  "ships a line without pull requests only on its own release",
  Effect.gen(function* () {
    yield* linkLocally(merged(7));
    yield* setLine({
      id: "other",
      title: "Other",
      summary: "Building",
      statusKind: "in-progress",
      nextDeploy: true,
      deployVersion: "9.4.0",
      agents: [AGENT],
    });
    yield* shipLine({ ...done, agents: [] });
    const run = yield* server({ tags: ["9.4.0"] });
    yield* run.later;
    expect((yield* line()).dismissedAt).toBeUndefined();
    yield* shipLine({ ...done, agents: [], deployVersion: "9.4.0" });
    yield* run.later;
    expect((yield* line()).closed?.as).toBe("shipped");
    expect((yield* line("other")).dismissedAt).toBeUndefined();
  }),
);

test(
  "ships a line without pull requests only if it was in that release when it went out",
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* linkLocally(merged(7));
    yield* setLine({
      id: "other",
      title: "Other",
      summary: "Building",
      statusKind: "in-progress",
      nextDeploy: true,
      deployVersion: "9.4.0",
      agents: [AGENT],
    });
    const at = (minute: number) => `2030-01-01T00:0${minute}:00.000Z`;
    /** The user's own move, carrying the release the way a move back does. */
    const move = (nextDeploy: boolean, minute: number, statusId: string) =>
      Effect.gen(function* () {
        yield* engine.dispatch({
          type: "project.status.action",
          commandId: id(),
          projectId: PROJECT,
          coordinatorThreadId: OWNER,
          statusId,
          version: (yield* line(statusId)).updatedAt,
          action: nextDeploy ? "next-deploy" : "everything-else",
          taskId: TaskId.make("task"),
          createdAt: at(minute),
        });
        if (nextDeploy && !(yield* line(statusId)).deployVersion)
          yield* engine.dispatch({
            type: "project.status.set",
            commandId: id(),
            projectId: PROJECT,
            actorThreadId: OWNER,
            change: { kind: "upsert", id: statusId, deployVersion: "9.4.0" },
            createdAt: at(minute),
          });
      });
    yield* shipLine({ ...done, agents: [], deployVersion: "9.4.0" });
    yield* setLine({
      ...done,
      id: "kept",
      title: "Kept",
      summary: "Ready",
      deployVersion: "9.4.0",
    });
    // One is out when the release goes out, the other is back in time.
    yield* move(false, 1, "ship");
    yield* move(false, 1, "kept");
    yield* move(true, 2, "kept");
    yield* move(true, 4, "ship");
    expect(yield* line()).toMatchObject({ nextDeploy: true, deployVersion: "9.4.0" });
    const run = yield* server({ tags: ["9.4.0"], publishedAt: "2030-01-01T00:03:00Z" });
    yield* run.later;
    yield* run.later;
    expect((yield* line("kept")).closed?.as).toBe("shipped");
    expect((yield* line()).dismissedAt).toBeUndefined();
  }),
);

test(
  "leaves a line alone after it was put back on the board, also after a restart",
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* linkLocally(merged(7));
    yield* shipLine({ ...done, deployVersion: "9.4.0" });
    const run = yield* server({ tags: ["9.4.0"], contains: [7] });
    yield* run.check;
    expect((yield* line()).closed?.as).toBe("shipped");
    yield* engine.dispatch({
      type: "project.status.dismiss",
      commandId: id(),
      projectId: PROJECT,
      statusId: "ship",
      updatedAt: (yield* line()).updatedAt,
      dismissed: false,
      createdAt: T0,
    });
    yield* run.later;
    yield* run.stop;
    const again = yield* server({ tags: ["9.4.0"], contains: [7] });
    yield* again.later;
    expect((yield* line()).dismissedAt).toBeUndefined();
    expect(yield* history).toEqual([CLOSED]);
  }),
);

test(
  "waits for every linked machine before it calls a line's work complete",
  Effect.gen(function* () {
    const record = (threadId: string, machineId: string) =>
      makeRecord({
        threadId,
        machineId,
        homeProjectId: PROJECT,
        creatorThreadId: AGENT,
        state: "open",
      });
    yield* linkLocally(merged(7));
    yield* shipLine({ ...done, deployVersion: "9.4.0" });
    const run = yield* server({
      tags: ["9.4.0"],
      contains: [7, 8],
      records: [record("far", "desk"), record("quiet", "attic")],
    });
    yield* run.later;
    expect(run.proofs).toEqual([]);
    const far = {
      machineId: "desk",
      threadId: "far",
      baseline: true,
      route: { kind: "routed", statusIds: ["ship"], via: AGENT },
    } as const;
    yield* run.change({ ...link(), number: 8 }, far);
    run.looked("attic");
    yield* run.later;
    // Read now, and one of them is still open.
    expect(run.proofs).toEqual([]);
    yield* run.change(merged(8), far);
    yield* run.later;
    expect(run.proofs.toSorted()).toEqual(["acme/app#7@9.4.0", "acme/app#8@9.4.0"]);
    expect((yield* line()).closed?.as).toBe("shipped");
  }),
);

test(
  "asks no host without a release line, a version or a single repository",
  Effect.gen(function* () {
    const run = yield* server({ own: "9.4.0", tags: ["9.4.0"] });
    yield* shipLine();
    yield* run.later;
    // No pull requests on the board, so nothing says which repository to ask about.
    yield* shipLine({ ...done, deployVersion: "9.4.0" });
    yield* run.later;
    yield* linkLocally(merged(7));
    yield* linkLocally(merged(7, "acme/site"));
    yield* run.later;
    expect(run.lookups).toEqual([]);
    expect(yield* history).toEqual([]);
  }),
);

test(
  "claims nothing after a provider error, and waits out a rate limit",
  Effect.gen(function* () {
    yield* linkLocally(merged(7));
    yield* shipLine({ ...done, deployVersion: "9.4.0" });
    const run = yield* server({
      tags: ["9.4.0"],
      contains: [7],
      error: failed(60 * 60_000),
    });
    yield* run.check;
    run.host.error = failed();
    yield* TestClock.adjust("59 minutes");
    yield* run.check;
    expect(run.lookups).toHaveLength(1);
    yield* TestClock.adjust("2 minutes");
    yield* run.check;
    expect(run.lookups).toHaveLength(2);
    expect(yield* history).toEqual([]);
    run.host.error = undefined;
    yield* TestClock.adjust("6 minutes");
    yield* run.check;
    expect((yield* line()).closed?.as).toBe("shipped");
  }),
);

test(
  "says where this app's own release is installed, once per machine, until the line closes",
  Effect.gen(function* () {
    const version = packageJson.version;
    const machines = [
      { id: "there", label: "Desk", version },
      { id: "behind", label: "Attic", version: "0.0.1" },
    ];
    yield* linkLocally(merged(7, OWN));
    yield* shipLine({ nextDeploy: true, deployVersion: version });
    const run = yield* server({ own: version, machines, contains: [7] });
    yield* run.later;
    yield* run.later;
    const said = ["Installed on Desk.", "Installed on Laptop."];
    expect((yield* history).toSorted()).toEqual(said);
    // Other machines are asked every ten minutes, not with every check.
    expect(run.machineReads()).toBe(1);
    yield* TestClock.adjust("10 minutes");
    yield* run.check;
    expect(run.machineReads()).toBe(2);

    run.host.tags = [`v${version}`];
    yield* shipLine(done);
    yield* run.later;
    expect((yield* line()).closed?.as).toBe("shipped");
    machines[1]!.version = version;
    yield* TestClock.adjust("10 minutes");
    yield* run.check;
    // Refused once on the closed line. Nobody is asked again.
    const reads = run.machineReads();
    for (let round = 0; round < 3; round++) {
      yield* TestClock.adjust("10 minutes");
      yield* run.check;
    }
    expect(run.machineReads()).toBe(reads);
    expect((yield* history).toSorted()).toEqual([...said, CLOSED]);
  }),
);

test(
  "ships on a merge the line recorded, whatever an older read still says",
  Effect.gen(function* () {
    // The agent settled while this was open, so its stored state is behind.
    yield* linkLocally(link());
    yield* shipLine({ ...done, deployVersion: "9.4.0" });
    const engine = yield* OrchestrationEngineService;
    yield* engine.dispatch({
      type: "project.status.track",
      commandId: CommandId.make(
        `${pullRequestFactPrefix(PROJECT, "ship")}github.com/acme/app#7:stage:000001:merged`,
      ),
      projectId: PROJECT,
      statusId: "ship",
      createdAt: T0,
      expectedRevision: null,
      track: { kind: "fact", text: "The pull request is merged." },
    });
    const run = yield* server({ tags: ["9.4.0"], contains: [7] });
    yield* run.later;
    expect((yield* line()).closed?.as).toBe("shipped");
  }),
);

test(
  "reads a line's pull requests fast on a large database",
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* shipLine();
    yield* fillDatabase;
    const ship = { id: "ship", agents: [AGENT] };
    const read = linePullRequests(sql, {
      projectId: PROJECT,
      lines: [ship],
      records: [],
      linked: makeLinkedPullRequests(),
    }).pipe(Effect.flatMap((of) => of(ship)));
    expect((yield* read).pullRequests.size).toBeGreaterThan(500);
    yield* expectFast(50, read);
    yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<20000)
      INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,
        occurred_at,command_id,actor_kind,payload_json,metadata_json)
      SELECT 'big-' || i,'project',${PROJECT},1000+i,'project.status-updated',${T0},'big-' || i,'server',
        '{"statusId":"line-' || (i%50) || '","status":{"summary":"' || hex(randomblob(1300)) || '"}}','{}' FROM n`;
    // The slowest case: the line is nowhere in the stretch it reads.
    const missing = lineAtTime(sql, PROJECT, "nowhere", T0);
    expect(yield* missing).toEqual([]);
    yield* expectFast(50, missing);
    for (const query of [
      `SELECT payload_json FROM orchestration_events WHERE aggregate_kind='project' AND stream_id='acme' AND event_type='project.status-updated' AND occurred_at<='a' ORDER BY stream_version DESC LIMIT 2000`,
      `SELECT thread_id FROM projection_threads WHERE project_id='acme'`,
      `SELECT host FROM projection_thread_pull_requests WHERE thread_id IN ('a','b')`,
      `SELECT 1 FROM orchestration_command_receipts WHERE command_id>='a' AND command_id<'b' AND status='accepted' ORDER BY command_id`,
    ])
      expect(yield* queryPlan(query)).not.toMatch(/^SCAN|TEMP B-TREE/m);
  }),
);
