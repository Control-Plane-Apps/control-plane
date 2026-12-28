// @effect-diagnostics nodeBuiltinImport:off - stands in for another release on the same database.
/**
 * How the first release with the linked-agent tables saves to them once they are in charge. It
 * knows migration 087 and nothing later, and writes no copies. Its statements are fixed: they are
 * what that release has, so do not change them with the store.
 */
import * as NodeSqlite from "node:sqlite";
import type { RemoteAgentRecord } from "@cp/contracts";

import { toRows } from "./linkedAgentRows.ts";

export const januaryResult = `INSERT INTO linked_agent_results
        (thread_id, result_id, position, assignment, placement)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (thread_id, result_id) DO UPDATE SET position = excluded.position,
          assignment = excluded.assignment, placement = excluded.placement`;

export const januaryAgent = `INSERT INTO linked_agents (thread_id, project_id, machine_id, creator_thread_id,
        state, manager, held, queued, ended_at, position, revision, removed_at, record)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT (thread_id) DO UPDATE SET project_id = excluded.project_id,
        machine_id = excluded.machine_id, creator_thread_id = excluded.creator_thread_id,
        state = excluded.state, manager = excluded.manager, held = excluded.held,
        queued = excluded.queued, ended_at = excluded.ended_at, position = excluded.position,
        revision = excluded.revision, removed_at = NULL, record = excluded.record`;

/** Saves one agent, new or changed. Only adds results. */
export const januarySave = (dbPath: string, record: RemoteAgentRecord) => {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const { revision } = db
      .prepare(
        "UPDATE linked_agent_store SET revision = revision + 1 WHERE id = 1 RETURNING revision",
      )
      .get() as { revision: number };
    const old = db
      .prepare("SELECT position FROM linked_agents WHERE thread_id = ?")
      .get(record.threadId) as { position: number } | undefined;
    const { end } = db.prepare("SELECT MAX(position) AS end FROM linked_agents").get() as {
      end: number | null;
    };
    const rows = toRows(record);
    const had = db.prepare(
      "SELECT 1 FROM linked_agent_results WHERE thread_id = ? AND result_id = ?",
    );
    for (const [position, [id, assignment, placement]] of rows.results.entries())
      if (!had.get(record.threadId, id))
        db.prepare(januaryResult).run(record.threadId, id, position, assignment, placement);
    db.prepare(januaryAgent).run(
      record.threadId,
      record.homeProjectId,
      record.machineId,
      record.creatorThreadId,
      record.state,
      record.manager === true ? 1 : 0,
      record.waitId != null ? 1 : 0,
      record.queuedSends.length > 0 ? 1 : 0,
      record.endedAt,
      old?.position ?? (end ?? -1) + 1,
      revision,
      rows.record,
    );
    db.exec("COMMIT");
  } finally {
    db.close();
  }
};
