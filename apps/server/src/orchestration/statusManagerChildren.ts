import type { StatusRemoteAgent, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Local agents created by the given manager threads, keyed by manager. Deleted
 * and archived children never count. A failed read counts as no children, so
 * the stall check falls back to the linked agents only.
 */
export const localManagerChildren = (
  sql: SqlClient.SqlClient,
  managerIds: ReadonlyArray<ThreadId>,
): Effect.Effect<Map<ThreadId, ThreadId[]>> =>
  managerIds.length === 0
    ? Effect.succeed(new Map())
    : sql<{ thread_id: ThreadId; created_by_thread_id: ThreadId }>`
        SELECT thread_id, created_by_thread_id FROM projection_threads
        WHERE deleted_at IS NULL AND archived_at IS NULL
          AND created_by_thread_id IN ${sql.in([...managerIds])}
      `.pipe(
        Effect.map((rows) => {
          const children = new Map<ThreadId, ThreadId[]>();
          for (const row of rows) {
            const list = children.get(row.created_by_thread_id) ?? [];
            list.push(row.thread_id);
            children.set(row.created_by_thread_id, list);
          }
          return children;
        }),
        Effect.orElseSucceed(() => new Map<ThreadId, ThreadId[]>()),
      );

/** Open remote children a linked machine reported for the row's managers. */
export const remoteManagerChildIds = (
  linked: ReadonlyArray<ThreadId>,
  remoteAgents: ReadonlyArray<StatusRemoteAgent> | undefined,
): ThreadId[] =>
  (remoteAgents ?? [])
    .filter(
      (agent) =>
        agent.state === "open" &&
        agent.createdByThreadId !== undefined &&
        linked.includes(agent.createdByThreadId) &&
        !linked.includes(agent.threadId),
    )
    .map((agent) => agent.threadId);
