/** One Project with a coordinator, one agent and a "ship" line, on a real engine and database. */
import {
  CommandId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ProjectStatusChange,
  type ThreadPullRequestLink,
  ThreadPullRequestSnapshot,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Statement from "effect/unstable/sql/Statement";

import { ServerConfig } from "../config.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../orchestration/ThreadPlanProgress.ts";
import { readStatusUpdates } from "../orchestration/statusUpdates.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { ProjectionProjectRepositoryLive } from "../persistence/Layers/ProjectionProjects.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import type { RoutedPullRequestChange } from "./linkedProgress.ts";

export const TestLayer = Layer.mergeAll(
  OrchestrationEngineLive,
  ProjectionProjectRepositoryLive,
).pipe(
  Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
  Layer.provide(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provideMerge(OrchestrationProjectionPipelineLive),
  Layer.provide(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-status-facts-" })),
  Layer.provideMerge(NodeServices.layer),
);

export const T0 = "1970-01-01T00:00:00.000Z";
export const PROJECT = ProjectId.make("acme");
export const OWNER = ThreadId.make("acme-owner");
export const AGENT = ThreadId.make("acme-agent");

export const snapshot = (
  fields: Partial<ThreadPullRequestSnapshot> = {},
): ThreadPullRequestSnapshot => ({
  state: "open",
  title: "Totals",
  headBranch: "totals",
  baseBranch: "main",
  isDraft: false,
  updatedAt: null,
  syncedAt: T0,
  ...fields,
});
export const link = (
  fields: Partial<ThreadPullRequestSnapshot> | null = {},
  repository = "acme/app",
  linkedAt = "2030-01-01T00:00:00.000Z",
): ThreadPullRequestLink => ({
  host: "github.com",
  repository,
  number: 7,
  url: `https://github.com/${repository}/pull/7`,
  source: "agent",
  linkedAt,
  stack: null,
  snapshot: fields && snapshot(fields),
});

const encodeSnapshot = Schema.encodeSync(Schema.fromJsonString(ThreadPullRequestSnapshot));

let count = 0;
export const id = () => CommandId.make(`test-${++count}`);

export const seed = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  yield* engine.dispatch({
    type: "project.create",
    commandId: id(),
    projectId: PROJECT,
    title: "Acme",
    workspaceRoot: "/work/acme",
    createdAt: T0,
  });
  const createThread = (threadId: ThreadId, createdByThreadId?: ThreadId) =>
    engine.dispatch({
      type: "thread.create",
      commandId: id(),
      threadId,
      projectId: PROJECT,
      title: threadId,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: T0,
      ...(createdByThreadId ? { createdByThreadId } : {}),
    });
  yield* createThread(OWNER);
  yield* engine.dispatch({
    type: "project.meta.update",
    commandId: id(),
    projectId: PROJECT,
    assistant: { coordinatorThreadId: OWNER },
  });
  yield* createThread(AGENT, OWNER);
});

export const setLine = (change: Omit<Extract<ProjectStatusChange, { kind: "upsert" }>, "kind">) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* engine.dispatch({
      type: "project.status.set",
      commandId: id(),
      projectId: PROJECT,
      actorThreadId: OWNER,
      change: { kind: "upsert", ...change },
      createdAt: T0,
    });
  });
export const shipLine = (fields: Partial<Extract<ProjectStatusChange, { kind: "upsert" }>> = {}) =>
  setLine({
    id: "ship",
    title: "Ship",
    summary: "Building",
    statusKind: "in-progress",
    agents: [AGENT],
    ...fields,
  });
export const linkLocally = (current: ThreadPullRequestLink) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO projection_thread_pull_requests
      (thread_id,host,repository,number,url,source,linked_at,snapshot_json,stack_json)
      VALUES (${AGENT},${current.host},${current.repository},${current.number},${current.url},
        ${current.source},${current.linkedAt},${current.snapshot && encodeSnapshot(current.snapshot)},NULL)`;
  });

export const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { updates } = yield* readStatusUpdates(sql, {
    projectId: PROJECT,
    statusId: "ship",
    limit: 50,
  });
  // The board's own first entry is the coordinator's summary.
  return updates.filter((update) => update.actor === "status-model").map((update) => update.text);
});

export const test = <A, E>(
  name: string,
  effect: Effect.Effect<A, E, Layer.Success<typeof TestLayer>>,
) => it.effect(name, () => seed.pipe(Effect.andThen(effect), Effect.provide(TestLayer)));

export const routed = (
  previous: ThreadPullRequestLink | null,
  current: ThreadPullRequestLink,
  fields: Partial<RoutedPullRequestChange> = {},
): RoutedPullRequestChange => ({
  projectId: PROJECT,
  threadId: AGENT,
  title: "Agent",
  machineId: null,
  baseline: false,
  at: T0,
  previous,
  current,
  route: { kind: "routed", statusIds: ["ship"], via: AGENT },
  ...fields,
});

/** 200,000 receipts, 4,000 threads and 8,000 pull requests, 500 of them on the "ship" line. */
export const fillDatabase = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200000)
    INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status)
    SELECT 'cmd-' || i,'thread','t' || (i % 3000),${T0},i,'accepted' FROM n`;
  yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<500)
    INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status)
    SELECT 'status-model:fact:pr:acme:ship:github.com/acme/app#' || i || ':stage:000001:open','project','acme',${T0},i,'accepted' FROM n`;
  const columns = (yield* sql<{ name: string }>`PRAGMA table_info(projection_threads)`)
    .map((column) => column.name)
    .filter((name) => !["thread_id", "created_by_thread_id"].includes(name))
    .join(",");
  yield* sql.unsafe(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<4000)
    INSERT INTO projection_threads(thread_id,created_by_thread_id,${columns})
    SELECT 'big-' || i, CASE WHEN i<40 THEN '${AGENT}' ELSE 'big-' || (i/40) END,${columns}
    FROM n, projection_threads WHERE thread_id='${AGENT}'`);
  yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<8000)
    INSERT INTO projection_thread_pull_requests(thread_id,host,repository,number,url,source,linked_at,snapshot_json)
    SELECT 'big-' || (1+i%4000),'github.com','acme/app',i,'https://github.com/acme/app','agent',${T0},
      '{"state":"open","isDraft":false,"checksState":"passing","title":"' || hex(randomblob(200)) || '"}' FROM n`;
});

/**
 * Every read `effect` makes finds its rows through an index, so its time does
 * not grow with the database. Holds on any machine, unlike a time limit.
 */
export const expectIndexed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reads: (readonly [string, readonly unknown[]])[] = [];
    yield* effect.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Effect.sync(() => {
          reads.push(statement.compile());
          return statement;
        }),
      ),
    );
    expect(reads.length).toBeGreaterThan(0);
    for (const [text, params] of reads) {
      const rows = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params);
      const plan = rows.map((row) => row.detail).join("\n");
      expect(plan).toContain("SEARCH");
      expect(plan).not.toMatch(/SCAN (orchestration_|projection_)|TEMP B-TREE/);
    }
  });
