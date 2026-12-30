import {
  CommandId,
  EventId,
  type OrchestrationSessionStatus,
  ThreadId,
  TurnId,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../../config.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { OrchestrationProjectionPipeline } from "../Services/ProjectionPipeline.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";

const layer = it.layer(
  OrchestrationProjectionPipelineLive.pipe(
    Layer.provideMerge(OrchestrationEventStoreLive),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-running-turns-" })),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(NodeServices.layer),
  ),
);

const updatedAt = "2026-01-01T01:00:00.000Z";

interface TurnRow {
  readonly thread_id: string;
  readonly turn_id: string | null;
  readonly state: string;
  readonly completed_at: string | null;
}

const readTurns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<TurnRow>`SELECT * FROM projection_turns ORDER BY row_id`;
});

/** Every kind of row, all with checkpoint fields where the schema allows them. */
const seedTurns = Effect.fn(function* (threadId: string) {
  const sql = yield* SqlClient.SqlClient;
  const at = "2026-01-01T00:00:00.000Z";
  const rows = [
    [threadId, "done", "completed", 1],
    [threadId, "failed", "error", 2],
    [threadId, "cut", "interrupted", null],
    [threadId, null, "running", 3],
    [threadId, "live-counted", "running", 4],
    [threadId, "live", "running", null],
    [`${threadId}-other`, "elsewhere", "running", 1],
  ] as const;
  for (const [thread, turn, state, count] of rows) {
    const files = `[{"path":"src/${turn}.ts","kind":"modified","additions":3,"deletions":1}]`;
    yield* sql`
      INSERT INTO projection_turns (
        thread_id, turn_id, pending_message_id, source_proposed_plan_thread_id,
        source_proposed_plan_id, assistant_message_id, state, requested_at, started_at,
        completed_at, checkpoint_turn_count, checkpoint_ref, checkpoint_status,
        checkpoint_files_json
      ) VALUES (
        ${thread}, ${turn}, ${`message-${turn}`}, 'plan-thread', 'plan', ${`answer-${turn}`},
        ${state}, ${at}, ${at}, ${count === null ? null : at}, ${count},
        ${count === null ? null : `ref-${turn}`}, ${count === null ? null : "ready"},
        ${count === null ? "[]" : files}
      )`;
  }
});

const setSession = Effect.fn(function* (
  thread: string,
  status: OrchestrationSessionStatus,
  activeTurn: string | null,
) {
  const eventStore = yield* OrchestrationEventStore;
  const projectionPipeline = yield* OrchestrationProjectionPipeline;
  const threadId = ThreadId.make(thread);
  const event = yield* eventStore.append({
    type: "thread.session-set",
    eventId: EventId.make(`evt-${thread}`),
    aggregateKind: "thread",
    aggregateId: threadId,
    occurredAt: updatedAt,
    commandId: CommandId.make(`cmd-${thread}`),
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      threadId,
      session: {
        threadId,
        status,
        providerName: "codex",
        runtimeMode: "full-access",
        activeTurnId: activeTurn === null ? null : TurnId.make(activeTurn),
        lastError: null,
        updatedAt,
      },
    },
  });
  yield* projectionPipeline.projectEvent(event);
});

const settle = (
  rows: ReadonlyArray<TurnRow>,
  turnIds: ReadonlyArray<string>,
  thread: string,
  state: string,
) =>
  rows.map((row) =>
    row.thread_id === thread && row.turn_id !== null && turnIds.includes(row.turn_id)
      ? { ...row, state, completed_at: updatedAt }
      : row,
  );

layer("OrchestrationProjectionPipeline running turns", (it) => {
  for (const [status, state] of [
    ["idle", "completed"],
    ["ready", "completed"],
    ["error", "error"],
    ["interrupted", "interrupted"],
    ["stopped", "interrupted"],
    ["starting", null],
  ] as const) {
    it.effect(`changes only the thread's running turns when its session becomes ${status}`, () =>
      Effect.gen(function* () {
        const thread = `leave-${status}`;
        yield* seedTurns(thread);
        const before = yield* readTurns;
        yield* setSession(thread, status, null);
        assert.deepStrictEqual(
          yield* readTurns,
          state === null ? before : settle(before, ["live", "live-counted"], thread, state),
        );
      }),
    );
  }

  it.effect("completes the other running turns when another turn becomes active", () =>
    Effect.gen(function* () {
      const thread = "supersede";
      yield* seedTurns(thread);
      const before = yield* readTurns;
      yield* setSession(thread, "running", "live");
      assert.deepStrictEqual(
        yield* readTurns,
        settle(before, ["live-counted"], thread, "completed"),
      );
    }),
  );
});
