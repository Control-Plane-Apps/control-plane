import { StatusModelReactor } from "../StatusModelReactor.ts";
import { QuietThreadReactor } from "../QuietThreadReactor.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  OrchestrationReactor,
  type OrchestrationReactorShape,
} from "../Services/OrchestrationReactor.ts";
import { CheckpointReactor } from "../Services/CheckpointReactor.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import { ThreadDeletionReactor } from "../Services/ThreadDeletionReactor.ts";
import * as ThreadSettlementReactor from "../ThreadSettlementReactor.ts";
import * as AgentCompletionReactor from "../AgentCompletionReactor.ts";
import * as PullRequestSyncReactor from "../PullRequestSyncReactor.ts";
import * as ThreadPullRequestReactor from "../ThreadPullRequestReactor.ts";
import * as AgentAwarenessRelay from "../../relay/AgentAwarenessRelay.ts";
import { ScheduleHost } from "../../schedules/ScheduleHost.ts";
import { ScheduleRunner } from "../../schedules/ScheduleRunner.ts";
import * as StatusDeadlineReactor from "../StatusDeadlineReactor.ts";
import { ReleaseFactsReactor } from "../../statusBoard/releaseFactsReactor.ts";
import { StatusFactsReactor } from "../../statusBoard/statusFactsReactor.ts";
import * as StorageCleanup from "../../storageCleanup.ts";
import { LiveWiring } from "../../statusBoard/liveWiring.ts";
import { PushNotifier } from "../../push/PushNotifier.ts";
import { DatabaseRetention } from "../../persistence/DatabaseRetention.ts";

export const makeOrchestrationReactor = Effect.gen(function* () {
  const providerRuntimeIngestion = yield* ProviderRuntimeIngestionService;
  const providerCommandReactor = yield* ProviderCommandReactor;
  const checkpointReactor = yield* CheckpointReactor;
  const threadDeletionReactor = yield* ThreadDeletionReactor;
  const threadSettlementReactor = yield* ThreadSettlementReactor.ThreadSettlementReactor;
  const agentCompletionReactor = yield* AgentCompletionReactor.AgentCompletionReactor;
  const scheduleRunner = yield* ScheduleRunner;
  const scheduleHost = yield* ScheduleHost;
  const statusDeadlineReactor = yield* StatusDeadlineReactor.StatusDeadlineReactor;
  const pullRequestSyncReactor = yield* PullRequestSyncReactor.PullRequestSyncReactor;
  const threadPullRequestReactor = yield* ThreadPullRequestReactor.ThreadPullRequestReactor;
  const agentAwarenessRelay = yield* AgentAwarenessRelay.AgentAwarenessRelay;
  const storageCleanup = yield* StorageCleanup.StorageCleanup;
  const startQuietThreads = yield* QuietThreadReactor;
  const startStatusModel = yield* StatusModelReactor;
  const statusFacts = yield* StatusFactsReactor;
  const releaseFacts = yield* ReleaseFactsReactor;
  const liveWiring = yield* LiveWiring;
  const pushNotifier = yield* PushNotifier;
  const databaseRetention = yield* DatabaseRetention;

  const start: OrchestrationReactorShape["start"] = Effect.fn("start")(function* () {
    yield* providerRuntimeIngestion.start();
    yield* providerCommandReactor.start();
    yield* checkpointReactor.start();
    yield* threadDeletionReactor.start();
    yield* threadPullRequestReactor.start();
    yield* threadSettlementReactor.start();
    yield* agentCompletionReactor.start();
    yield* scheduleRunner.start();
    yield* scheduleHost.start();
    yield* statusDeadlineReactor.start();
    yield* startStatusModel;
    yield* statusFacts.start;
    yield* releaseFacts.start;
    yield* liveWiring.start;
    yield* pushNotifier.start();
    yield* startQuietThreads.pipe(
      Effect.catchCause((cause) => Effect.logWarning("Quiet thread storage unavailable", cause)),
    );
    yield* pullRequestSyncReactor.start();
    yield* agentAwarenessRelay.start();
    yield* storageCleanup.start();
    yield* databaseRetention.start;
  });

  return {
    start,
    drain: (sequence: number) =>
      Effect.gen(function* () {
        yield* providerCommandReactor.drain;
        yield* providerRuntimeIngestion.drain;
        yield* checkpointReactor.drain;
        yield* agentCompletionReactor.drain;
        yield* statusDeadlineReactor.drain;
        yield* statusFacts.drain;
        yield* releaseFacts.drain;
        yield* scheduleHost.drain;
        yield* scheduleRunner.drain;
        yield* threadDeletionReactor.drainThrough(sequence);
        yield* threadSettlementReactor.drain;
        yield* threadPullRequestReactor.drain;
        yield* pullRequestSyncReactor.drain;
        yield* storageCleanup.drain;
        yield* pushNotifier.drain;
        return scheduleRunner.hasHeldRuns?.() === false;
      }),
  } satisfies OrchestrationReactorShape;
});

export const OrchestrationReactorLive = Layer.effect(
  OrchestrationReactor,
  makeOrchestrationReactor,
);
