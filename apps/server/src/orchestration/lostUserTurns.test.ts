import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  SCHEDULE_MESSAGE_PREFIX,
  ThreadId,
  TurnId,
  type OrchestrationSessionStatus,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { recoverUnadoptedAsks } from "./AgentCompletionReactor.ts";
import { OrchestrationEngineLive } from "./Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "./ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "./ThreadPlanProgress.ts";

const runtime = OrchestrationEngineLive.pipe(
  Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
  Layer.provideMerge(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provideMerge(OrchestrationProjectionPipelineLive),
  Layer.provide(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-lost-user-turns-" })),
  Layer.provideMerge(NodeServices.layer),
);

const createdAt = "2026-01-01T00:00:00.000Z";
const providerInstanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project");
const threadId = ThreadId.make("thread");
const messageId = MessageId.make("lost");

const createThread = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  yield* engine.dispatch({
    type: "project.create",
    commandId: CommandId.make("create-project"),
    projectId,
    title: "Project",
    workspaceRoot: "/synthetic/project",
    createdAt,
  });
  yield* engine.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-thread"),
    threadId,
    projectId,
    title: "Thread",
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt,
  });
});

/** Commits a message the way a client does. No reactor runs, as if the process exited first. */
const commitMessage = (id = messageId) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* engine.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make(`send-${id}`),
      threadId,
      message: { messageId: id, role: "user", text: "Continue", attachments: [] },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt,
    });
  });

const setSession = (status: OrchestrationSessionStatus, activeTurnId: TurnId | null = null) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* engine.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make(`session-${status}`),
      threadId,
      session: {
        threadId,
        status,
        providerName: "codex",
        providerInstanceId,
        runtimeMode: "full-access",
        activeTurnId,
        lastError: null,
        updatedAt: createdAt,
      },
      createdAt,
    });
  });

const inspect = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const failures = yield* sql<{ requestId: string }>`
    SELECT json_extract(payload_json, '$.requestId') AS "requestId"
    FROM projection_thread_activities
    WHERE thread_id = ${threadId} AND kind = 'provider.turn.start.failed'`;
  const pending = yield* sql<{ id: string }>`
    SELECT pending_message_id AS id FROM projection_turns
    WHERE thread_id = ${threadId} AND turn_id IS NULL AND state = 'pending'`;
  const starts = yield* sql`
    SELECT 1 FROM orchestration_events
    WHERE stream_id = ${threadId} AND event_type = 'thread.turn-start-requested'`;
  return {
    failures: failures.map((row) => row.requestId),
    pending: pending.map((row) => row.id),
    starts: starts.length,
  };
});

const reported = { failures: [messageId], pending: [], starts: 1 };
const untouched = { failures: [], pending: [messageId], starts: 1 };

describe("user messages left pending by an exited server", () => {
  for (const status of [null, "ready", "stopped"] as const) {
    it.effect(`reports the message once and never resends it (session ${status ?? "absent"})`, () =>
      Effect.gen(function* () {
        yield* createThread;
        if (status) yield* setSession(status);
        yield* commitMessage();
        assert.deepStrictEqual(yield* inspect, untouched);
        yield* recoverUnadoptedAsks(new Set());
        yield* recoverUnadoptedAsks(new Set());
        assert.deepStrictEqual(yield* inspect, reported);
      }).pipe(Effect.provide(runtime)),
    );
  }

  it.effect("lets a later message start after the lost one is reported", () =>
    Effect.gen(function* () {
      yield* createThread;
      yield* commitMessage();
      yield* recoverUnadoptedAsks(new Set());
      yield* commitMessage(MessageId.make("retry"));
      assert.deepStrictEqual(yield* inspect, {
        failures: [messageId],
        pending: ["retry"],
        starts: 2,
      });
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("keeps a settled thread settled", () =>
    Effect.gen(function* () {
      yield* createThread;
      yield* commitMessage();
      const engine = yield* OrchestrationEngineService;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE projection_threads SET settled_override = 'settled', settled_at = ${createdAt}
        WHERE thread_id = ${threadId}`;
      yield* engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("stop"),
        threadId,
        createdAt,
      });
      yield* recoverUnadoptedAsks(new Set());
      assert.deepStrictEqual(yield* inspect, reported);
      assert.deepStrictEqual(
        yield* sql`SELECT settled_override FROM projection_threads WHERE thread_id = ${threadId}`,
        [{ settled_override: "settled" }],
      );
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("leaves an adopted turn alone", () =>
    Effect.gen(function* () {
      yield* createThread;
      yield* commitMessage();
      yield* setSession("running", TurnId.make("turn"));
      yield* setSession("ready");
      yield* recoverUnadoptedAsks(new Set());
      assert.deepStrictEqual(yield* inspect, { failures: [], pending: [], starts: 1 });
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("leaves live threads, archived threads and starting sessions to their owners", () =>
    Effect.gen(function* () {
      yield* createThread;
      yield* commitMessage();
      yield* recoverUnadoptedAsks(new Set([threadId]));
      assert.deepStrictEqual(yield* inspect, untouched);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE projection_threads SET archived_at = ${createdAt} WHERE thread_id = ${threadId}`;
      yield* recoverUnadoptedAsks(new Set());
      assert.deepStrictEqual(yield* inspect, untouched);
      yield* sql`UPDATE projection_threads SET archived_at = NULL WHERE thread_id = ${threadId}`;
      yield* setSession("starting");
      yield* recoverUnadoptedAsks(new Set());
      assert.deepStrictEqual(yield* inspect, untouched);
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("leaves a scheduled prompt to the schedule runner", () =>
    Effect.gen(function* () {
      yield* createThread;
      const id = MessageId.make(`${SCHEDULE_MESSAGE_PREFIX}project:daily:manual:1`);
      yield* commitMessage(id);
      yield* recoverUnadoptedAsks(new Set());
      assert.deepStrictEqual(yield* inspect, { failures: [], pending: [id], starts: 1 });
    }).pipe(Effect.provide(runtime)),
  );
});
