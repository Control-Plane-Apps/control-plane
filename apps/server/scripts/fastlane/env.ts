// Experiment only. The real snapshot query and agent store over the made-up database.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { RemoteAgentStoreLive } from "../../src/agentMachines/RemoteAgentStore.ts";
import { layerTest } from "../../src/config.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../../src/orchestration/Layers/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../../src/orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../../src/orchestration/ThreadPlanProgress.ts";
import { makeSqlitePersistenceLive } from "../../src/persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../../src/project/RepositoryIdentityResolver.ts";

import { readWorkersLayer, type ReadWorkersOptions } from "../../src/persistence/ReadWorkers.ts";

export const environment = (file: string, baseDir: string, workers?: Partial<ReadWorkersOptions>) =>
  OrchestrationProjectionSnapshotQueryLive.pipe(
    workers
      ? Layer.provideMerge(
          readWorkersLayer({
            filename: file,
            transport: "thread",
            size: 2,
            maxQueue: 64,
            timeoutMs: 60_000,
            ...workers,
          }),
        )
      : (layer) => layer as never,
    Layer.provideMerge(RemoteAgentStoreLive),
    Layer.provide(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provide(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      } as never),
    ),
    Layer.provideMerge(makeSqlitePersistenceLive(file)),
    Layer.provideMerge(layerTest(process.cwd(), baseDir)),
    Layer.provideMerge(NodeServices.layer),
  );
