import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  SCHEDULE_MESSAGE_PREFIX,
  ThreadId,
  TurnId,
  type OrchestrationSessionStatus,
} from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { DatabaseRetention, DatabaseRetentionLive } from "../persistence/DatabaseRetention.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as AgentCompletionReactor from "./AgentCompletionReactor.ts";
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
  Layer.provideMerge(DatabaseRetentionLive),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-lost-user-turns-" })),
  Layer.provideMerge(NodeServices.layer),
);

/** Recovers starts from a release that kept no `waiting_turn_starts`, as after an upgrade. */
const recoverUnadoptedAsks = (live: ReadonlySet<ThreadId>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM waiting_turn_starts`;
    yield* AgentCompletionReactor.recoverUnadoptedAsks(live);
  });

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
const commitMessage = (id = messageId, at = createdAt) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* engine.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make(`send-${id}`),
      threadId,
      message: { messageId: id, role: "user", text: "Continue", attachments: [] },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: at,
    });
  });

let sessions = 0;
const setSession = (status: OrchestrationSessionStatus, activeTurnId: TurnId | null = null) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    yield* engine.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make(`session-${status}-${++sessions}`),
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

const appendActivity = (kind: string, requestId: string) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    const id = `${kind}-${requestId}`;
    yield* engine.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make(id),
      threadId,
      activity: {
        id: EventId.make(id),
        tone: "info",
        kind,
        summary: kind,
        payload: { requestId },
        turnId: null,
        createdAt,
      },
      createdAt,
    });
  });

/** Records a provider taking a message into its running turn, as the live server does. */
const acceptSteer = (requestId: string, turnId: TurnId) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    const id = `server:user-steer:${requestId}`;
    yield* engine.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make(id),
      threadId,
      activity: {
        id: EventId.make(id),
        tone: "info",
        kind: "provider.user-steer.accepted",
        summary: "Message accepted",
        payload: { requestId },
        turnId,
        createdAt,
      },
      createdAt,
    });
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

  const [one, two, three] = ["one", "two", "three"].map((id) => MessageId.make(id)) as [
    MessageId,
    MessageId,
    MessageId,
  ];

  it.effect("reports every message still waiting, in order and once", () =>
    Effect.gen(function* () {
      yield* createThread;
      yield* setSession("ready");
      for (const id of [one, two, three]) yield* commitMessage(id);
      assert.deepStrictEqual((yield* inspect).pending, [three]);
      yield* recoverUnadoptedAsks(new Set());
      yield* recoverUnadoptedAsks(new Set());
      assert.deepStrictEqual(yield* inspect, {
        failures: [one, two, three],
        pending: [],
        starts: 3,
      });
      // The next server only has news about messages sent since.
      yield* commitMessage(MessageId.make("four"));
      yield* recoverUnadoptedAsks(new Set());
      assert.deepStrictEqual((yield* inspect).failures, [one, two, three, "four"]);
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("reports a user message whose slot an agent's message took", () =>
    Effect.gen(function* () {
      yield* createThread;
      yield* commitMessage(one);
      const engine = yield* OrchestrationEngineService;
      yield* engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("agent-start"),
        threadId,
        message: {
          messageId: two,
          role: "user",
          text: "Report",
          attachments: [],
          source: { kind: "agent", threadId },
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt,
      });
      yield* recoverUnadoptedAsks(new Set());
      assert.deepStrictEqual((yield* inspect).failures, [one]);
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("keeps a waiting message reportable after an earlier one failed", () =>
    Effect.gen(function* () {
      yield* createThread;
      yield* commitMessage(one);
      yield* commitMessage(two);
      // The failure of the first clears the slot that the second held.
      yield* setSession("error");
      yield* appendActivity("provider.turn.start.failed", one);
      yield* commitMessage(three);
      yield* recoverUnadoptedAsks(new Set());
      assert.deepStrictEqual((yield* inspect).failures, [one, two, three]);
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("never reports a message that may have run inside an earlier turn", () =>
    Effect.gen(function* () {
      yield* createThread;
      yield* commitMessage(one);
      yield* commitMessage(two);
      // One turn starts and takes the only slot, so nothing records the first message.
      yield* setSession("running", TurnId.make("turn"));
      yield* setSession("ready");
      yield* commitMessage(three);
      yield* recoverUnadoptedAsks(new Set());
      assert.deepStrictEqual((yield* inspect).failures, [three]);
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("still knows a turn ran after its session events were pruned", () =>
    Effect.gen(function* () {
      yield* createThread;
      yield* commitMessage(one);
      yield* commitMessage(two);
      yield* setSession("running", TurnId.make("turn"));
      yield* setSession("ready");
      yield* commitMessage(three);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM orchestration_events WHERE event_type = 'thread.session-set'`;
      yield* recoverUnadoptedAsks(new Set());
      assert.deepStrictEqual((yield* inspect).failures, [three]);
    }).pipe(Effect.provide(runtime)),
  );

  for (const kind of ["provider.user-steer.accepted", "context-compaction", "agent-send.dropped"]) {
    it.effect(`never reports a message already settled by ${kind}`, () =>
      Effect.gen(function* () {
        yield* createThread;
        yield* commitMessage(one);
        yield* commitMessage(two);
        yield* appendActivity(kind, one);
        yield* recoverUnadoptedAsks(new Set());
        assert.deepStrictEqual((yield* inspect).failures, [two]);
      }).pipe(Effect.provide(runtime)),
    );
  }

  it.effect("never reports a message sent during a turn that has since ended", () =>
    Effect.gen(function* () {
      yield* createThread;
      yield* commitMessage(one);
      yield* setSession("running", TurnId.make("turn"));
      // Older versions kept the slot of a message the running turn took in.
      yield* commitMessage(two);
      yield* setSession("ready");
      yield* recoverUnadoptedAsks(new Set());
      assert.deepStrictEqual((yield* inspect).failures, []);
      yield* commitMessage(three);
      yield* recoverUnadoptedAsks(new Set());
      assert.deepStrictEqual((yield* inspect).failures, [three]);
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("reports a message sent during a turn the exit cut short", () =>
    Effect.gen(function* () {
      yield* createThread;
      yield* commitMessage(one);
      yield* setSession("running", TurnId.make("turn"));
      yield* commitMessage(two);
      yield* recoverUnadoptedAsks(new Set());
      assert.deepStrictEqual((yield* inspect).failures, [two]);
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("trusts a receipt that arrives after its turn ended", () =>
    Effect.gen(function* () {
      const turnId = TurnId.make("turn");
      yield* createThread;
      yield* commitMessage(one);
      yield* setSession("running", turnId);
      yield* commitMessage(two);
      yield* setSession("ready");
      yield* acceptSteer(two, turnId);
      const sql = yield* SqlClient.SqlClient;
      // Leave the receipt as the only evidence.
      yield* sql`DELETE FROM orchestration_events WHERE event_type = 'thread.session-set'`;
      assert.deepStrictEqual((yield* inspect).pending, [two]);
      yield* recoverUnadoptedAsks(new Set());
      assert.deepStrictEqual((yield* inspect).failures, []);
    }).pipe(Effect.provide(runtime)),
  );

  for (const receipt of ["provider.user-steer.accepted", "context-compaction"] as const) {
    it.live(`never reports a delivered message whose ${receipt} was pruned`, () =>
      Effect.gen(function* () {
        const turnId = TurnId.make("turn");
        yield* createThread;
        yield* commitMessage(one);
        yield* setSession("running", turnId);
        if (receipt === "context-compaction") yield* setSession("ready");
        yield* commitMessage(two);
        if (receipt === "context-compaction") yield* appendActivity(receipt, two);
        else {
          yield* acceptSteer(two, turnId);
          yield* setSession("ready");
        }
        const later = "2026-01-20T00:00:00.000Z";
        yield* (yield* DatabaseRetention).runSweep({
          now: DateTime.toDateUtc(DateTime.makeUnsafe(later)),
          drainAll: true,
          skipReclamation: true,
        });
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          yield* sql`SELECT 1 FROM orchestration_events WHERE stream_id = ${threadId}
            AND event_type IN ('thread.session-set', 'thread.activity-appended')
            UNION ALL SELECT 1 FROM projection_thread_activities WHERE thread_id = ${threadId}`,
          [],
        );
        yield* commitMessage(three, later);
        yield* recoverUnadoptedAsks(new Set());
        assert.deepStrictEqual((yield* inspect).failures, [three]);
      }).pipe(Effect.provide(runtime)),
    );
  }

  for (const type of ["thread.session.stop", "thread.turn.interrupt"] as const) {
    it.effect(`finishes a ${type} the exit cut short without a notice`, () =>
      Effect.gen(function* () {
        yield* createThread;
        yield* setSession("ready");
        yield* commitMessage(one);
        const engine = yield* OrchestrationEngineService;
        yield* engine.dispatch({ type, commandId: CommandId.make("halt"), threadId, createdAt });
        assert.deepStrictEqual((yield* inspect).pending, [one]);
        yield* recoverUnadoptedAsks(new Set([threadId]));
        assert.deepStrictEqual((yield* inspect).pending, [one]);
        yield* recoverUnadoptedAsks(new Set());
        yield* recoverUnadoptedAsks(new Set());
        assert.deepStrictEqual(yield* inspect, { failures: [], pending: [], starts: 1 });
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          yield* sql`SELECT 1 FROM projection_thread_activities WHERE thread_id = ${threadId}`,
          [],
        );
        // A message sent after the Stop is not part of it.
        yield* commitMessage(two);
        yield* recoverUnadoptedAsks(new Set());
        assert.deepStrictEqual((yield* inspect).failures, [two]);
      }).pipe(Effect.provide(runtime)),
    );
    it.effect(`never reports messages the user ended with ${type}`, () =>
      Effect.gen(function* () {
        yield* createThread;
        yield* commitMessage(one);
        yield* commitMessage(two);
        const engine = yield* OrchestrationEngineService;
        yield* engine.dispatch({ type, commandId: CommandId.make("halt"), threadId, createdAt });
        yield* recoverUnadoptedAsks(new Set());
        assert.deepStrictEqual((yield* inspect).failures, []);
        yield* commitMessage(three);
        yield* recoverUnadoptedAsks(new Set());
        assert.deepStrictEqual((yield* inspect).failures, [three]);
      }).pipe(Effect.provide(runtime)),
    );
  }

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
        commandId: CommandId.make("session-stop-for-settle:thread"),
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
