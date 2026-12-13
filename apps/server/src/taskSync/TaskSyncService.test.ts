import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";
import { ServerConfig } from "../config.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as TaskSync from "./TaskSyncService.ts";

vi.mock("./config.ts", () => ({ readTaskSyncConfig: () => ({}) }));
vi.mock("@t3tools/shared/taskSync/cloudClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/shared/taskSync/cloudClient")>()),
  makeTaskSyncCloudClient: () => ({
    availability: async () => true,
    verify: async () => ({ email: "test@example.com", token: "test" }),
    subscription: async () => ({ status: "active" }),
    changes: async (_token: string, since: number) => {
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
            scheduledDate: null,
            completedAt: null,
            sortOrder: 0,
            isTemplate: false,
            templateId: null,
            recurrence: null,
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
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-task-sync-service-" }),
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
