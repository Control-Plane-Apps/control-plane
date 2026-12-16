import { ThreadId, type ProjectAssistant, type RemoteAgentRecord } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { makeStatusPlacements } from "../agentMachines/statusPlacements.ts";
import { makeAgentLineage } from "./agentLineage.ts";

export type StatusRecord = RemoteAgentRecord & { readonly statusOwnerId: string | null };

// Keep the full Project inventory for the sidebar. Only resolve ancestry for
// workers referenced by this read or write. Evidence expires with the request.
export const makeStatusOwnership = Effect.gen(function* () {
  const placements = yield* makeStatusPlacements;
  const lineage = yield* makeAgentLineage;
  const sql = yield* SqlClient.SqlClient;

  return Effect.fnUntraced(function* (
    projects: readonly { projectId: string; assistant?: ProjectAssistant | null | undefined }[],
    requested?: readonly string[],
  ) {
    const records = yield* placements;
    if (!records.length) return [];
    const byId = Map.groupBy(records, (record) => record.threadId);
    const boards = new Map(
      projects.map(
        ({ projectId, assistant }) =>
          [
            projectId,
            {
              owner: assistant?.coordinatorThreadId,
              proven: new Set<string>(),
              ids: new Set<string>(
                requested ?? assistant?.statuses?.flatMap((row) => row.agents ?? []) ?? [],
              ),
            },
          ] as const,
      ),
    );
    const local = (id: string) =>
      sql<{ project_id: string; deleted_at: string | null }>`
      SELECT project_id, deleted_at FROM projection_threads WHERE thread_id = ${id}
    `.pipe(Effect.map((rows) => rows[0]));
    const result: StatusRecord[] = [];
    for (const record of records) {
      const board = boards.get(record.homeProjectId);
      let statusOwnerId: string | null = null;
      if (
        board?.owner &&
        board.ids.has(record.threadId) &&
        byId.get(record.threadId)?.length === 1 &&
        !(yield* local(record.threadId))
      ) {
        const seen = new Set<string>();
        let id: string | null = record.creatorThreadId;
        while (id && !seen.has(id) && !byId.has(id)) {
          if (board.proven.has(id)) {
            statusOwnerId = board.owner;
            break;
          }
          seen.add(id);
          const thread = yield* local(id);
          if (!thread || thread.project_id !== record.homeProjectId || thread.deleted_at !== null)
            break;
          if (id === board.owner) {
            statusOwnerId = id;
            break;
          }
          id = yield* lineage.creatorOf(ThreadId.make(id));
        }
        if (statusOwnerId) for (const ancestor of seen) board.proven.add(ancestor);
      }
      result.push({ ...record, statusOwnerId });
    }
    return result;
  });
});
