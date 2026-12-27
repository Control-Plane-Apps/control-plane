/**
 * Which thread started an agent. Fork-owned.
 *
 * `createdByThreadId` is recorded once, on the `thread.created` event, and has
 * no projection column: a fork migration would renumber on every upstream
 * sync. The latest creation wins, since a deleted thread id can be created
 * again. Consumers provide `AgentLineage.layer` in their own Live layers, and
 * tests stub the service.
 *
 * @module agentLineage
 */
import { ThreadId } from "@cp/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";
import type { Fragment } from "effect/unstable/sql/Statement";

import {
  toPersistenceDecodeError,
  toPersistenceSqlError,
  type ProjectionRepositoryError,
} from "../persistence/Errors.ts";

export interface AgentLineageShape {
  /** The manager that created `threadId` with `cp_agent_create`, or null. */
  readonly creatorOf: (
    threadId: ThreadId,
  ) => Effect.Effect<ThreadId | null, ProjectionRepositoryError>;
}

/**
 * SQL for the sequence of a thread's latest creation, or NULL. A creation is a
 * `thread.created` event or a moved thread's restored copy of one.
 *
 * Each branch names one event type, so idx_orch_events_stream_type goes straight
 * to it. One condition covering both types walks the whole thread, which froze the
 * server for seconds on a long one. The CROSS JOIN reads payloads only for rows that
 * index found: in one step, misleading statistics can make SQLite walk the table.
 *
 * Restored events are read newest first and only after the latest `thread.created`,
 * so an older unreadable payload is never parsed. Callers decide authority with this,
 * and a parse error there denies it.
 */
export const latestCreationSequence = (sql: SqlClient.SqlClient, threadId: string | Fragment) => {
  const created = sql`(
    SELECT sequence FROM orchestration_events
    WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
      AND event_type = 'thread.created'
    ORDER BY sequence DESC LIMIT 1
  )`;
  return sql`coalesce((
    SELECT restored.sequence FROM orchestration_events restored
    CROSS JOIN orchestration_events event ON event.sequence = restored.sequence
    WHERE restored.aggregate_kind = 'thread' AND restored.stream_id = ${threadId}
      AND restored.event_type = 'thread.history-restored'
      AND restored.sequence > coalesce(${created}, 0)
      AND json_extract(event.payload_json, '$.event.type') = 'thread.created'
    ORDER BY restored.sequence DESC LIMIT 1
  ), ${created})`;
};

export const makeAgentLineage = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const findLatestCreation = SqlSchema.findOneOption({
    Request: Schema.Struct({ threadId: ThreadId }),
    Result: Schema.Struct({ createdByThreadId: Schema.NullOr(ThreadId) }),
    execute: ({ threadId }) =>
      sql`
        SELECT CASE WHEN event_type = 'thread.history-restored'
                    THEN json_extract(payload_json, '$.event.payload.createdByThreadId')
                    ELSE json_extract(payload_json, '$.createdByThreadId') END AS "createdByThreadId"
        FROM orchestration_events
        WHERE sequence = ${latestCreationSequence(sql, threadId)}
      `,
  });

  const creatorOf: AgentLineageShape["creatorOf"] = (threadId) =>
    findLatestCreation({ threadId }).pipe(
      Effect.map(Option.match({ onNone: () => null, onSome: (row) => row.createdByThreadId })),
      Effect.mapError((cause) =>
        Schema.isSchemaError(cause)
          ? toPersistenceDecodeError("AgentLineage.creatorOf:decodeRow")(cause)
          : toPersistenceSqlError("AgentLineage.creatorOf:query")(cause),
      ),
    );

  return { creatorOf } satisfies AgentLineageShape;
});

export class AgentLineage extends Context.Service<AgentLineage, AgentLineageShape>()(
  "t3/orchestration/agentLineage",
) {
  static readonly layer = Layer.effect(AgentLineage, makeAgentLineage);
}
