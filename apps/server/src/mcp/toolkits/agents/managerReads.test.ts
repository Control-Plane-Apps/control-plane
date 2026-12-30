/**
 * `cp_agent_list`, `cp_agent_read`, `cp_agent_stop`, `cp_agent_settle` and
 * `cp_agent_reassign` read only the threads they need. Each case compares them,
 * on real projections, with the way they used to work: the whole shell snapshot
 * and the same filters.
 */
import {
  type AgentPhase,
  canManageAgent,
  agentManagerRole,
  isStandingAgent,
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  MessageId,
  type OrchestrationCommand,
  type OrchestrationThreadShell,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { allowAllAdmission } from "../../../agentMachines/admission.testHelper.ts";
import { RemoteAgents } from "../../../agentMachines/RemoteAgents.ts";
import type { RemoteAgentRecord } from "../../../agentMachines/RemoteAgentStore.ts";
import {
  localOnlyRemoteAgents,
  makeRecord,
  RemoteAgentsLocalOnly,
} from "../../../agentMachines/testFixtures.ts";
import { ServerConfig } from "../../../config.ts";
import { AgentLineage } from "../../../orchestration/agentLineage.ts";
import { OrchestrationEngineLive } from "../../../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../../../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../../../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../../../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../../../orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../../persistence/Layers/OrchestrationEventStore.ts";
import { ProjectionProjectRepositoryLive } from "../../../persistence/Layers/ProjectionProjects.ts";
import { ProjectionThreadMessageRepositoryLive } from "../../../persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionTurnRepositoryLive } from "../../../persistence/Layers/ProjectionTurns.ts";
import { SqlitePersistenceMemory } from "../../../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import { makeProviderRegistryLayer } from "../../../provider/testUtils/providerRegistryMock.ts";
import { AgentCreateLockLive } from "../../../reach/placedManagerHost.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { agentRefCandidates, resolveAgentRef } from "./agentScope.ts";
import { AgentsToolkitHandlers } from "./handlers.ts";
import { PlacedManagerAuthority } from "./placedManagerAuthority.ts";
import { AgentListResult, AgentReadResult, AgentsToolkit } from "./tools.ts";

const decodeList = Schema.decodeUnknownSync(AgentListResult);
const decodeRead = Schema.decodeUnknownSync(AgentReadResult);
const CODEX = ProviderInstanceId.make("codex");
const ACME = ProjectId.make("project-acme");
const OTHER = ProjectId.make("project-other");
const COORDINATOR = "coordinator";
const SALES = "sales";
/** A standing manager on a linked machine. It has no thread here. */
const PLACED = "placed-manager";
const AT = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-02T00:00:00.000Z";
const PLACED_CALLER = {
  id: ThreadId.make(PLACED),
  title: "Placed manager",
  projectId: ACME,
  runtimeMode: "full-access" as const,
  modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
  createdAt: AT,
  pinnedAt: AT,
};

const BaseLayer = Layer.mergeAll(
  AgentCreateLockLive,
  RemoteAgentsLocalOnly,
  makeProviderRegistryLayer(),
  ServerSettings.layerTest(),
  ProjectionTurnRepositoryLive,
  ProjectionThreadMessageRepositoryLive,
  ProjectionProjectRepositoryLive,
).pipe(
  Layer.provideMerge(
    OrchestrationEngineLive.pipe(
      Layer.provide(allowAllAdmission()),
      Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(ThreadBackgroundLiveness.layer),
      Layer.provide(ThreadPlanProgress.layer),
      Layer.provideMerge(OrchestrationProjectionPipelineLive),
      Layer.provideMerge(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: (root) =>
            Effect.succeed({
              canonicalKey: `github.com/made-up${root}`,
              locator: {
                source: "git-remote" as const,
                remoteName: "origin",
                remoteUrl: `https://github.com/made-up${root}.git`,
              },
              provider: "github",
              owner: "made-up",
              name: root.slice(1),
            }),
        }),
      ),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-manager-reads-" })),
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

interface Seeded {
  readonly id: string;
  readonly title: string;
  readonly by?: string;
  readonly project?: ProjectId;
  readonly createdAt?: string;
  readonly state?: "settled" | "settle requested" | "archived" | "deleted" | "standing";
}
/** Not in id or creation order. Threads without `createdAt` share one creation time. */
const THREADS: ReadonlyArray<Seeded> = [
  { id: "z-first", title: "Research", by: SALES },
  { id: SALES, title: "Sales", by: COORDINATOR, state: "standing" },
  { id: "a-later", title: "Later work", by: SALES, createdAt: LATER },
  { id: "m-research", title: "research", by: COORDINATOR },
  { id: "resume", title: "Resume", by: SALES },
  { id: "accents", title: "Résumé", by: COORDINATOR },
  // Its title is another agent's id.
  { id: "decoy", title: "z-first", by: SALES },
  { id: "done", title: "Done", by: SALES, state: "settled" },
  { id: "closing", title: "Closing", by: SALES, state: "settle requested" },
  { id: "old", title: "Old", by: SALES, state: "archived" },
  { id: "old-twin", title: "Later work", by: SALES, state: "archived" },
  { id: "gone", title: "Gone", by: SALES, state: "deleted" },
  { id: "second", title: "Legal", by: COORDINATOR, state: "standing" },
  { id: "placed-child", title: "Placed child", by: PLACED },
  { id: "both", title: "Shared name", by: SALES },
  { id: "other-coordinator", title: "Other", project: OTHER },
  { id: "elsewhere", title: "Elsewhere", by: SALES, project: OTHER },
  { id: "other-research", title: "Research", by: "other-coordinator", project: OTHER },
];
const linked = (threadId: string, title: string, creator: string, more = {}) =>
  makeRecord({ threadId, title, creatorThreadId: creator, homeProjectId: ACME, ...more });
const RECORDS: ReadonlyArray<RemoteAgentRecord> = [
  linked(PLACED, "Placed manager", COORDINATOR, { manager: true }),
  linked("linked-sales", "Linked work", SALES),
  linked("linked-coordinator", "linked work", COORDINATOR),
  linked("linked-placed", "Placed work", PLACED),
  linked("linked-done", "Linked done", SALES, { state: "settled" }),
  linked("linked-lost", "Linked lost", SALES, { state: "lost" }),
  // One title on both sides.
  linked("linked-both", "Shared name", SALES),
  linked("linked-elsewhere", "Elsewhere too", SALES, { homeProjectId: OTHER }),
];
const REFS = [
  ...new Set([
    ...[...THREADS, ...RECORDS.map((r) => ({ id: r.threadId, title: r.title }))].flatMap((t) => [
      t.id,
      t.title,
    ]),
    "RESEARCH",
    "rEsUmE",
    "LATER WORK",
    "Z-FIRST",
    "SHARED NAME",
    "nothing here",
    "%",
    "  research  ",
    "  z-first ",
    " linked-sales ",
  ]),
];

let count = 0;
const commandId = () => CommandId.make(`manager-reads-${++count}`);
const dispatch = (command: OrchestrationCommand) =>
  Effect.flatMap(OrchestrationEngineService, (engine) => engine.dispatch(command));

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const [projectId, title] of [
    [ACME, "acme"],
    [OTHER, "other"],
  ] as const)
    yield* dispatch({
      type: "project.create",
      commandId: commandId(),
      projectId,
      title,
      workspaceRoot: `/${title}`,
      createdAt: AT,
    });
  for (const thread of [{ id: COORDINATOR, title: "Acme" } as Seeded, ...THREADS]) {
    const threadId = ThreadId.make(thread.id);
    yield* dispatch({
      type: "thread.create",
      commandId: commandId(),
      threadId,
      projectId: thread.project ?? ACME,
      title: thread.title,
      modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: thread.createdAt ?? AT,
    });
    if (thread.state === "standing")
      yield* dispatch({ type: "thread.pin", commandId: commandId(), threadId });
  }
  for (const [projectId, id] of [
    [ACME, COORDINATOR],
    [OTHER, "other-coordinator"],
  ] as const)
    yield* dispatch({
      type: "project.meta.update",
      commandId: commandId(),
      projectId,
      assistant: { coordinatorThreadId: ThreadId.make(id) },
    });
  // A finished turn, a session and a pull request, in both Projects.
  for (const id of ["z-first", "resume", "other-research", COORDINATOR, "other-coordinator"]) {
    const threadId = ThreadId.make(id);
    yield* dispatch({
      type: "thread.turn.start",
      commandId: commandId(),
      threadId,
      message: {
        messageId: MessageId.make(`ask-${id}`),
        role: "user",
        text: "Go.",
        attachments: [],
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: AT,
    });
    const turnId = TurnId.make(`turn-${id}`);
    for (const activeTurnId of [turnId, null])
      yield* dispatch({
        type: "thread.session.set",
        commandId: commandId(),
        threadId,
        session: {
          threadId,
          status: activeTurnId ? "running" : "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId,
          lastError: null,
          updatedAt: LATER,
        },
        createdAt: LATER,
      });
    const repository = id.startsWith("other-") ? "made-up/other" : "made-up/acme";
    yield* sql`INSERT INTO projection_thread_pull_requests
      (thread_id, host, repository, number, url, source, linked_at)
      VALUES (${id}, 'github.com', ${repository}, 7,
        ${`https://github.com/${repository}/pull/7`}, 'agent', ${AT})`;
  }
  for (const { id, state } of THREADS) {
    if (state === "settled")
      yield* sql`UPDATE projection_threads SET settled_at = ${LATER}, settled_override = 'settled' WHERE thread_id = ${id}`;
    if (state === "settle requested")
      yield* sql`UPDATE projection_threads SET settled_override = 'settled' WHERE thread_id = ${id}`;
    if (state === "archived")
      yield* sql`UPDATE projection_threads SET archived_at = ${LATER} WHERE thread_id = ${id}`;
    if (state === "deleted")
      yield* sql`UPDATE projection_threads SET deleted_at = ${LATER} WHERE thread_id = ${id}`;
  }
});

/** As the registry answers: an id anywhere, else a title in this Project. */
const findLinked = (projectId: string, ref: string) => {
  const byId = RECORDS.find((r) => r.threadId === ref.trim());
  if (byId) return [byId];
  return RECORDS.filter(
    (r) =>
      r.homeProjectId === projectId &&
      r.title.localeCompare(ref.trim(), undefined, { sensitivity: "accent" }) === 0,
  );
};
const linkedAsManaged = (record: RemoteAgentRecord) => ({
  id: ThreadId.make(record.threadId),
  projectId: ProjectId.make(record.homeProjectId),
  pinnedAt: record.manager ? record.createdAt : null,
  createdByThreadId: ThreadId.make(record.creatorThreadId),
});

const fixture = Effect.gen(function* () {
  yield* seed;
  const snapshots = yield* ProjectionSnapshotQuery;
  const project = Option.getOrThrow(yield* snapshots.getProjectShellById(ACME));
  const creators = new Map(THREADS.map((t) => [t.id, t.by ? ThreadId.make(t.by) : null]));
  const lookups: string[] = [];
  const reassigned: Array<{ id: string; linked: boolean }> = [];
  const toolkit = yield* AgentsToolkit.pipe(
    Effect.provide(
      AgentsToolkitHandlers.pipe(
        Layer.provide(
          Layer.mergeAll(
            // The full list is what these tools must no longer read.
            Layer.succeed(ProjectionSnapshotQuery, {
              ...snapshots,
              getShellSnapshot: () => Effect.die(new Error("full shell snapshot read")),
            }),
            Layer.succeed(AgentLineage, {
              creatorOf: (id) =>
                Effect.sync(() => {
                  lookups.push(id);
                  return creators.get(id) ?? null;
                }),
            }),
            Layer.mock(RemoteAgents)({
              ...localOnlyRemoteAgents,
              find: ({ projectId, ref }) => Effect.succeed(findLinked(projectId, ref)),
              list: (projectId) =>
                Effect.succeed(
                  RECORDS.filter((r) => r.homeProjectId === projectId).map((record) => ({
                    record,
                    phase: record.lastPhase,
                  })),
                ),
              read: () => Effect.succeed({ phase: "idle" as const, turns: [] }),
              reassign: (record, id, options) =>
                Effect.sync(() => {
                  reassigned.push({ id, linked: options.linked });
                  return { ...record, creatorThreadId: id };
                }),
            }),
          ),
        ),
      ),
    ),
  );

  const callerOf = (id: string) =>
    Effect.gen(function* () {
      if (id === PLACED) return { role: "standing" as const, caller: PLACED_CALLER };
      const caller = Option.getOrThrow(yield* snapshots.getThreadShellById(ThreadId.make(id)));
      return { role: agentManagerRole(project, caller), caller };
    });
  const as = <A, E, R>(id: string, effect: Effect.Effect<A, E, R>) => {
    const invoked = effect.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment-1"),
        threadId: ThreadId.make(id),
        providerSessionId: "provider-session-1",
        providerInstanceId: CODEX,
        capabilities: new Set(["agents"] as const),
        issuedAt: 1,
      }),
    );
    if (id !== PLACED) return invoked;
    return Effect.provideService(invoked, PlacedManagerAuthority, {
      validate: Effect.succeed({
        invocation: null,
        machineId: "mini",
        peerProjectId: "peer-project",
        role: "standing" as const,
        project,
        environmentId: EnvironmentId.make("environment-1"),
        caller: PLACED_CALLER,
        revalidate: Effect.void,
      }),
    });
  };
  const last = <E, R>(
    handled: Effect.Effect<Stream.Stream<{ readonly result: unknown }, E, R>, E, R>,
  ) =>
    handled.pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((chunk) => chunk.at(-1)!.result),
    );
  /** The result, or the error as the caller sees it. */
  const outcome = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.match({
        onSuccess: (value): unknown => value,
        onFailure: (error): unknown => {
          const { _tag, agent } = error as { _tag: string; agent?: string };
          return { _tag, agent };
        },
      }),
    );

  const oldThreads = snapshots.getShellSnapshot().pipe(Effect.map((s) => s.threads));
  /** `managesThread` as it was, with the creators it looked up. */
  const oldManages = (
    manager: Effect.Success<ReturnType<typeof callerOf>>,
    threads: ReadonlyArray<OrchestrationThreadShell>,
  ) => {
    const looked =
      manager.role === "standing"
        ? threads
            .filter(
              (t) =>
                t.projectId === ACME &&
                t.pinnedAt == null &&
                t.id !== manager.caller.id &&
                t.id !== COORDINATOR,
            )
            .map((t) => t.id)
        : [];
    return {
      looked,
      can: (thread: OrchestrationThreadShell) =>
        canManageAgent(project, manager.caller, {
          ...thread,
          createdByThreadId: looked.includes(thread.id) ? (creators.get(thread.id) ?? null) : null,
        }),
    };
  };
  const oldList = (
    id: string,
    includeSettled: boolean,
    phases: Readonly<Record<string, AgentPhase>>,
  ) =>
    Effect.gen(function* () {
      const manager = yield* callerOf(id);
      const listed = (yield* oldThreads).filter(
        (t) => t.archivedAt === null && (includeSettled || t.settledAt === null),
      );
      const { looked, can } = oldManages(manager, listed);
      return {
        looked,
        agents: [
          ...listed.filter(can).map((t) => ({
            threadId: t.id as string,
            title: t.title,
            standing: isStandingAgent(project, t),
            phase: phases[t.id] ?? "idle",
            settled: t.settledAt !== null,
            lastActivityAt: t.updatedAt,
            machine: null as string | null,
          })),
          ...RECORDS.filter(
            (r) =>
              r.homeProjectId === ACME &&
              (includeSettled || r.state === "open" || r.state === "pending") &&
              canManageAgent(project, manager.caller, linkedAsManaged(r)),
          ).map((r) => ({
            threadId: r.threadId,
            title: r.title,
            standing: r.manager === true,
            phase: r.lastPhase,
            settled: r.state === "settled" || r.state === "lost",
            lastActivityAt: r.lastActivityAt ?? r.createdAt,
            machine: r.machineLabel,
          })),
        ],
      };
    });
  /** `requireTarget` as it was. */
  const oldTarget = (id: string, ref: string) =>
    Effect.gen(function* () {
      const manager = yield* callerOf(id);
      const found = findLinked(ACME, ref);
      const managed = found.filter(
        (r) =>
          r.homeProjectId === ACME && canManageAgent(project, manager.caller, linkedAsManaged(r)),
      );
      const candidates = agentRefCandidates(ref, { threads: yield* oldThreads, projectId: ACME });
      const none: string[] = [];
      const fail = (_tag: string) => ({ _tag, agent: ref });
      const agent = (threadId: string, title: string) => ({ threadId, title });
      const byRemoteId = found.find((r) => r.threadId === ref.trim());
      if (byRemoteId)
        return {
          looked: none,
          result: managed.includes(byRemoteId)
            ? agent(byRemoteId.threadId, byRemoteId.title)
            : fail("NotYourAgentError"),
        };
      const { looked, can } = oldManages(manager, candidates);
      const resolved = resolveAgentRef(ref, {
        threads: candidates,
        projectId: ACME,
        canManage: can,
      });
      const result =
        resolved.kind === "found"
          ? managed.length > 0
            ? fail("AgentAmbiguousError")
            : agent(resolved.thread.id, resolved.thread.title)
          : resolved.kind === "ambiguous" || managed.length > 1
            ? fail("AgentAmbiguousError")
            : managed.length === 1
              ? agent(managed[0]!.threadId, managed[0]!.title)
              : fail(
                  resolved.kind === "not-yours" || found.length > 0
                    ? "NotYourAgentError"
                    : "AgentNotFoundError",
                );
      return { looked, result };
    });
  return {
    project,
    snapshots,
    toolkit,
    as,
    last,
    outcome,
    lookups,
    reassigned,
    oldThreads,
    oldList,
    oldTarget,
  };
});

const CALLERS = [COORDINATOR, SALES, PLACED];

const compare = <E>(
  name: string,
  body: (
    f: Effect.Success<typeof fixture>,
  ) => Effect.Effect<void, E, Layer.Success<typeof BaseLayer>>,
) => it.effect(name, () => fixture.pipe(Effect.flatMap(body), Effect.provide(BaseLayer)));

compare("reads the same threads as the full shell list, in its order", (f) =>
  Effect.gen(function* () {
    const all = yield* f.oldThreads;
    const { getActiveThreadShells: shells, getActiveThreadTitles: titles } = f.snapshots;
    for (const projectId of [ACME, OTHER]) {
      const own = all.filter((t) => t.projectId === projectId);
      expect(yield* shells({ projectId })).toEqual(own);
      expect(yield* shells({ projectId, withoutSettled: true })).toEqual(
        own.filter((t) => t.settledAt === null),
      );
      expect(yield* titles(projectId)).toEqual(
        own.map(({ id, projectId, title }) => ({ id, projectId, title })),
      );
      const some = own.filter((_, index) => index % 2 === 0);
      expect(yield* shells({ projectId, threadIds: some.map((t) => t.id).toReversed() })).toEqual(
        some,
      );
      expect(yield* shells({ projectId, threadIds: [] })).toEqual([]);
      const foreign = all.filter((t) => t.projectId !== projectId).map((t) => t.id);
      expect(yield* shells({ projectId, threadIds: foreign })).toEqual([]);
    }
    // The data has what the comparison is meant to cover.
    const ids = all.filter((t) => t.projectId === ACME).map((t) => t.id as string);
    expect(ids.at(-1)).toBe("a-later");
    expect(ids.slice(0, -1)).toEqual(ids.slice(0, -1).toSorted());
    expect(ids).toEqual(expect.arrayContaining(["done", "closing"]));
    expect(ids).not.toEqual(expect.arrayContaining(["old"]));
    expect(ids).not.toEqual(expect.arrayContaining(["gone"]));
    const rich = all.find((t) => t.id === "z-first")!;
    expect(rich.session?.status).toBe("ready");
    expect(rich.latestTurn).not.toBeNull();
    expect(rich.linkedPullRequest?.number).toBe(7);
  }),
);

compare("reads the same quiet turns and approvals of each Project's coordinator", (f) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sameAsFull = Effect.gen(function* () {
      const all = yield* f.oldThreads;
      for (const projectId of [ACME, OTHER]) {
        const own = all.filter((t) => t.projectId === projectId);
        expect(yield* f.snapshots.getActiveThreadShells({ projectId })).toEqual(own);
      }
      for (const thread of all)
        expect(Option.getOrNull(yield* f.snapshots.getThreadShellById(thread.id))).toEqual(thread);
      return all;
    });
    const coordinators = [COORDINATOR, "other-coordinator"];

    // Every latest turn answers an agent. Only a coordinator's is quiet.
    yield* sql`UPDATE projection_thread_messages
      SET source_json = '{"kind":"agent","threadId":"z-first","title":"Research","quietOrigin":true}'
      WHERE role = 'user'`;
    const quiet = yield* sameAsFull;
    expect(quiet.filter((t) => t.latestTurn !== null).length).toBeGreaterThan(2);
    expect(
      quiet
        .filter((t) => t.latestTurn?.quiet === true)
        .map((t) => t.id as string)
        .toSorted(),
    ).toEqual(coordinators);

    // Every latest turn waits for approval. Only a coordinator's has a notice.
    yield* sql`UPDATE projection_threads SET pending_approval_count = 1
      WHERE latest_turn_id IS NOT NULL`;
    yield* sql`INSERT INTO projection_thread_activities
      (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at)
      SELECT 'approval-' || thread_id, thread_id, latest_turn_id, 'approval', 'approval.requested',
        'Approval', json_object('requestId', 'request-' || thread_id, 'detail', 'May I?'), ${LATER}
      FROM projection_threads WHERE latest_turn_id IS NOT NULL`;
    yield* sql`INSERT INTO projection_pending_approvals
      (request_id, thread_id, turn_id, status, created_at)
      SELECT 'request-' || thread_id, thread_id, latest_turn_id, 'pending', ${LATER}
      FROM projection_threads WHERE latest_turn_id IS NOT NULL`;
    const waiting = yield* sameAsFull;
    expect(waiting.filter((t) => t.hasPendingApprovals).length).toBeGreaterThan(2);
    expect(
      waiting
        .flatMap((t) => (t.noticePreview ? [{ id: t.id as string, ...t.noticePreview }] : []))
        .toSorted((a, b) => a.id.localeCompare(b.id)),
    ).toEqual(
      coordinators.map((id) => ({ id, turnId: `turn-${id}`, kind: "approval", text: "May I?" })),
    );
  }),
);

compare("lists the same agents for every manager, with the same creator lookups", (f) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const seen = new Set<AgentPhase>();
    const check = Effect.fnUntraced(function* (phases: Readonly<Record<string, AgentPhase>>) {
      for (const caller of CALLERS)
        for (const includeSettled of [false, true]) {
          const old = yield* f.oldList(caller, includeSettled, phases);
          f.lookups.length = 0;
          const { agents } = yield* f
            .as(caller, f.last(f.toolkit.handle("cp_agent_list", { includeSettled })))
            .pipe(Effect.map((result) => decodeList(result)));
          expect(
            agents.map(
              ({ threadId, title, standing, phase, settled, lastActivityAt, machine }) => ({
                threadId,
                title,
                standing,
                phase,
                settled,
                lastActivityAt,
                machine,
              }),
            ),
          ).toEqual(old.agents);
          expect(agents.length).toBeGreaterThan(1);
          expect(f.lookups).toEqual(old.looked);
          for (const { phase } of agents) seen.add(phase);
        }
    });
    // Agents that never had a turn are idle.
    yield* check({ "z-first": "completed", resume: "completed" });
    yield* sql`UPDATE projection_thread_sessions
      SET status = 'running', active_turn_id = 'turn-z-first' WHERE thread_id = 'z-first'`;
    yield* sql`UPDATE projection_thread_sessions
      SET status = 'error', last_error = 'It broke.' WHERE thread_id = 'resume'`;
    yield* check({ "z-first": "running", resume: "failed" });
    expect([...seen].toSorted()).toEqual(["completed", "failed", "idle", "running"]);
  }),
);

compare("resolves every id and title to the same agent or error", (f) =>
  Effect.gen(function* () {
    const seen = new Set<string>();
    for (const caller of CALLERS)
      for (const ref of REFS) {
        // The tools trim a reference before they look it up.
        const old = yield* f.oldTarget(caller, ref.trim());
        f.lookups.length = 0;
        const result = yield* f.outcome(
          f.as(caller, f.last(f.toolkit.handle("cp_agent_read", { agent: ref }))).pipe(
            Effect.map((read) => decodeRead(read)),
            Effect.map(({ threadId, title }) => ({ threadId, title })),
          ),
        );
        expect({ caller, ref, result }).toEqual({ caller, ref, result: old.result });
        expect({ caller, ref, lookups: f.lookups }).toEqual({ caller, ref, lookups: old.looked });
        seen.add("_tag" in old.result ? old.result._tag : "found");
      }
    expect([...seen].toSorted()).toEqual([
      "AgentAmbiguousError",
      "AgentNotFoundError",
      "NotYourAgentError",
      "found",
    ]);
  }),
);

compare("finds the same new manager for a reassign", (f) =>
  Effect.gen(function* () {
    const all = yield* f.oldThreads;
    for (const manager of REFS) {
      const wanted = manager.trim();
      const same = (id: string, title: string) =>
        id === wanted || title.localeCompare(wanted, undefined, { sensitivity: "accent" }) === 0;
      const candidates = [
        ...all
          .filter(
            (t) => t.projectId === ACME && same(t.id, t.title) && isStandingAgent(f.project, t),
          )
          .map((t) => ({ id: t.id as string, linked: false })),
        ...RECORDS.filter(
          (r) => r.manager === true && r.homeProjectId === ACME && same(r.threadId, r.title),
        ).map((r) => ({ id: r.threadId, linked: true })),
      ];
      f.reassigned.length = 0;
      const result = yield* f.outcome(
        f.as(
          COORDINATOR,
          f.last(f.toolkit.handle("cp_agent_reassign", { agent: "linked-sales", manager })),
        ),
      );
      if (candidates.length === 1) expect(f.reassigned).toEqual(candidates);
      else
        expect(result).toEqual({
          _tag: candidates.length ? "AgentAmbiguousError" : "AgentNotFoundError",
          agent: wanted,
        });
    }
  }),
);

compare("stops and settles the same target", (f) =>
  Effect.gen(function* () {
    for (const tool of ["cp_agent_stop", "cp_agent_settle"] as const)
      for (const ref of ["research", "elsewhere", "old", "nothing here", "accents"]) {
        const { result } = yield* f.oldTarget(SALES, ref);
        expect(
          yield* f.outcome(f.as(SALES, f.last(f.toolkit.handle(tool, { agent: ref })))),
        ).toMatchObject("_tag" in result ? result : { threadId: result.threadId });
      }
  }),
);
