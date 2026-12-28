// @effect-diagnostics nodeBuiltinImport:off - checks the state file the service writes.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { emptyTaskSyncState } from "@cp/shared/taskSync/engine";
import { CommandId, TaskId, type Task, type TaskIntent } from "@cp/contracts";
import { describe, vi } from "vite-plus/test";
import { ServerConfig } from "../config.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { upsertTaskIntentRow, upsertTaskRow } from "../persistence/ProjectionTasks.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as TaskSync from "./TaskSyncService.ts";

const feed = vi.hoisted(() => ({
  onlyFirstPage: false,
  /** Repeats every so many days; Control Plane stores 365 at most. */
  repeatEvery: null as number | null,
  sent: [] as string[],
}));
vi.mock("./config.ts", () => ({ readTaskSyncConfig: () => ({}) }));
vi.mock("@cp/shared/taskSync/cloudClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cp/shared/taskSync/cloudClient")>()),
  makeTaskSyncCloudClient: () => ({
    availability: async () => true,
    verify: async () => ({ email: "test@example.com", token: "test" }),
    subscription: async () => ({ status: "active" }),
    revoke: async () => undefined,
    push: async (_token: string, batch: { tasks: ReadonlyArray<Record<string, unknown>> }) => {
      feed.sent.push(...batch.tasks.map((task) => `${task.id}: ${task.title}`));
      return {};
    },
    changes: async (_token: string, since: number) => {
      if (feed.onlyFirstPage && since > 0) {
        return { nextSince: since, hasMore: false, tasks: [], periods: [], memberships: [] };
      }
      const initial = "2026-11-01T12:00:00.000Z";
      const deleted = "2026-11-02T12:00:00.000Z";
      const restored = "2026-11-03T12:00:00.000Z";
      return {
        nextSince: since + 1,
        hasMore: false,
        periods: [],
        memberships: [],
        tasks: [
          {
            id: "item",
            title: "item",
            notes: null,
            status: "todo",
            scheduledDate: feed.repeatEvery === null ? null : "2026-11-14",
            completedAt: null,
            sortOrder: 0,
            isTemplate: false,
            templateId: null,
            recurrence:
              feed.repeatEvery === null ? null : { frequency: "daily", interval: feed.repeatEvery },
            createdAt: initial,
            updatedAt: [initial, deleted, initial, deleted, restored][since],
            deletedAt: since === 1 ? deleted : null,
          },
        ],
      };
    },
  }),
}));
const testLayer = TaskSync.layer.pipe(
  Layer.provideMerge(
    OrchestrationEngineLive.pipe(
      Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(ThreadBackgroundLiveness.layer),
      Layer.provide(ThreadPlanProgress.layer),
      Layer.provideMerge(OrchestrationProjectionPipelineLive),
      Layer.provideMerge(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(RepositoryIdentityResolver.layer),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "cp-task-sync-service-" }),
      ),
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);
it.effect("keeps a synced tombstone through a stale page and accepts a newer restore", () =>
  Effect.gen(function* () {
    const sync = yield* TaskSync.TaskSyncService;
    const snapshots = yield* ProjectionSnapshotQuery;
    const tasks = snapshots.getCommandReadModel().pipe(Effect.map((model) => model.tasks ?? []));
    yield* sync.setPreview(true);
    expect((yield* sync.verify("test@example.com", "123456")).state).toBe("synced");
    expect(yield* tasks).toHaveLength(1);
    yield* sync.syncNow;
    expect(yield* tasks).toHaveLength(0);
    yield* sync.syncNow;
    expect(yield* tasks).toHaveLength(0);
    yield* sync.syncNow;
    expect(yield* tasks).toHaveLength(0);
    yield* sync.syncNow;
    expect(yield* tasks).toHaveLength(1);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("shows a pulled task after the database refused it the first time", () =>
  Effect.gen(function* () {
    feed.onlyFirstPage = true;
    const sql = yield* SqlClient.SqlClient;
    const sync = yield* TaskSync.TaskSyncService;
    const snapshots = yield* ProjectionSnapshotQuery;
    const tasks = snapshots.getCommandReadModel().pipe(Effect.map((model) => model.tasks ?? []));
    yield* sync.setPreview(true);
    yield* sql`CREATE TRIGGER refuse BEFORE INSERT ON orchestration_events
      BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`;
    expect((yield* sync.verify("test@example.com", "123456")).state).toBe("error");
    expect(yield* tasks).toHaveLength(0);
    yield* sql`DROP TRIGGER refuse`;
    expect((yield* sync.syncNow).state).toBe("synced");
    expect(yield* tasks).toHaveLength(1);
    // Applying what is already there is the quiet case, not a failure.
    feed.onlyFirstPage = false;
    yield* sync.signOut;
    expect((yield* sync.verify("test@example.com", "123456")).state).toBe("synced");
    expect(yield* tasks).toHaveLength(1);
  }).pipe(
    Effect.ensuring(Effect.sync(() => void (feed.onlyFirstPage = false))),
    Effect.provide(testLayer),
  ),
);

it.effect("still sends local tasks when a cloud task can never be stored here", () =>
  Effect.gen(function* () {
    Object.assign(feed, { onlyFirstPage: true, repeatEvery: 400, sent: [] });
    const sync = yield* TaskSync.TaskSyncService;
    const orchestration = yield* OrchestrationEngineService;
    const snapshots = yield* ProjectionSnapshotQuery;
    yield* sync.setPreview(true);
    yield* orchestration.dispatch({
      type: "task.create",
      commandId: CommandId.make("create-mine"),
      taskId: TaskId.make("mine"),
      title: "only here",
      home: { kind: "backlog", horizon: null },
      createdAt: "2026-11-01T12:00:00.000Z",
    });
    expect((yield* sync.verify("test@example.com", "123456")).state).toBe("error");
    expect(feed.sent).toEqual(["mine: only here"]);
    // It stays an error, and nothing is sent twice.
    expect((yield* sync.syncNow).state).toBe("error");
    expect(feed.sent).toEqual(["mine: only here"]);
    const tasks = (yield* snapshots.getCommandReadModel()).tasks ?? [];
    expect(tasks.map((task) => task.id)).toEqual(["mine"]);
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => void Object.assign(feed, { onlyFirstPage: false, repeatEvery: null })),
    ),
    Effect.provide(testLayer),
  ),
);

it.effect("reads the same tasks and intents, in the same order, as the command read model", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const snapshots = yield* ProjectionSnapshotQuery;
    const at = "2026-11-01T12:00:00.000Z";
    const task = (id: string, extra = {}) =>
      ({
        id,
        title: id,
        status: "todo",
        home: { kind: "backlog", horizon: null },
        createdAt: at,
        updatedAt: at,
        ...extra,
      }) as Task;
    for (const id of ["c", "a", "b"]) yield* upsertTaskRow(sql, task(id));
    yield* upsertTaskRow(sql, task("a", { title: "edited", notes: "kept in place" }));
    for (const startsOn of ["2026-11-09", "2026-11-02"]) {
      const intent = { horizon: "week", startsOn, text: startsOn, updatedAt: at } as TaskIntent;
      yield* upsertTaskIntentRow(sql, intent);
    }
    const local = yield* TaskSync.readLocalTasks(sql);
    const model = yield* snapshots.getCommandReadModel();
    expect(local).toEqual({ tasks: model.tasks, intents: model.taskIntents });
    expect(local.tasks.map((t) => t.title)).toEqual(["c", "edited", "b"]);
    expect(local.intents.map((intent) => intent.startsOn)).toEqual(["2026-11-02", "2026-11-09"]);
  }).pipe(Effect.provide(testLayer)),
);

describe("the task sync state file", () => {
  const withDir = async (run: (dir: string) => Promise<void>) => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cp-task-sync-file-"));
    try {
      await run(dir);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  };

  it("completes overlapping saves and ends on the newest state", () =>
    withDir(async (dir) => {
      const file = TaskSync.makeTaskSyncStateFile(NodePath.join(dir, "task-sync", "state.json"));
      for (let pair = 1; pair <= 50; pair += 1) {
        // The older state is much bigger, so its write would finish last.
        const older = { ...emptyTaskSyncState(), cursor: pair * 2 - 1 };
        older.outbox.tasks["big"] = { id: "big", notes: "x".repeat(400_000) };
        const newer = { ...emptyTaskSyncState(), cursor: pair * 2 };
        await Promise.all([file.save(older), file.save(newer)]);
        expect(await file.load()).toEqual(newer);
      }
      expect(await NodeFSP.readdir(NodePath.join(dir, "task-sync"))).toEqual(["state.json"]);
    }));

  it("reports a failed save to its caller and still runs the next one", () =>
    withDir(async (dir) => {
      const folder = NodePath.join(dir, "task-sync");
      // A file where the folder belongs makes the first save fail.
      await NodeFSP.writeFile(folder, "");
      const file = TaskSync.makeTaskSyncStateFile(NodePath.join(folder, "state.json"));
      const failed = file.save({ ...emptyTaskSyncState(), cursor: 1 });
      const next = failed.catch(() => NodeFSP.rm(folder));
      await expect(failed).rejects.toThrow();
      await next;
      await file.save({ ...emptyTaskSyncState(), cursor: 2 });
      expect((await file.load()).cursor).toBe(2);
    }));
});
