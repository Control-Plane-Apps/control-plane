import { createHash } from "node:crypto";
import {
  type AgentPhase,
  type MachineProjectList,
  type RemoteAgentRecord,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// Opaque across this boundary even when an imported id contains a path.
const opaque = (id: string) => createHash("sha256").update(id).digest("base64url");

export const projectListProjection = (
  destination: string,
  placements: readonly RemoteAgentRecord[],
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projects = yield* sql<{
      id: string;
      name: string;
      mark: string | null;
      coordinator: string;
    }>`
      SELECT project_id AS id, substr(title,1,256) AS name, project_mark AS mark,
        json_extract(assistant_json,'$.coordinatorThreadId') AS coordinator
      FROM projection_projects WHERE deleted_at IS NULL AND assistant_json IS NOT NULL
        AND coalesce(json_extract(assistant_json,'$.scope'),'project') != 'global'
        AND json_extract(assistant_json,'$.archivedAt') IS NULL AND json_extract(assistant_json,'$.retiredAt') IS NULL
      ORDER BY project_id LIMIT 128
    `;
    const threads: MachineProjectList["threads"][number][] = [];
    if (projects.length === 0) return { projects: [], threads };
    const owners = new Map(projects.map((project) => [project.id, project.coordinator]));
    const local = yield* sql<{
      id: string;
      project: string;
      title: string;
      lastActivity: string;
      phase: AgentPhase;
    }>`
      SELECT t.thread_id AS id,t.project_id AS project,substr(t.title,1,256) AS title,t.updated_at AS lastActivity,
        CASE WHEN t.pending_approval_count>0 THEN 'waiting_for_approval'
          WHEN t.pending_user_input_count>0 THEN 'waiting_for_input'
          WHEN s.status IN ('running','starting') THEN s.status
          WHEN s.status='error' THEN 'failed' ELSE 'idle' END AS phase
      FROM projection_threads t JOIN projection_projects p USING(project_id)
      LEFT JOIN projection_thread_sessions s USING(thread_id)
      WHERE ${sql.in(
        "project_id",
        projects.map((project) => project.id),
      )}
        AND t.deleted_at IS NULL AND t.archived_at IS NULL AND t.settled_override IS NOT 'settled'
        AND (t.thread_id=json_extract(p.assistant_json,'$.coordinatorThreadId') OR
          (SELECT CASE WHEN event_type='thread.created' THEN json_extract(payload_json,'$.createdByThreadId')
              ELSE json_extract(payload_json,'$.event.payload.createdByThreadId') END
            FROM orchestration_events WHERE aggregate_kind='thread' AND stream_id=t.thread_id
              AND (event_type='thread.created' OR (event_type='thread.history-restored'
                AND json_extract(payload_json,'$.event.type')='thread.created'))
            ORDER BY sequence DESC LIMIT 1)=json_extract(p.assistant_json,'$.coordinatorThreadId'))
      ORDER BY (t.thread_id=json_extract(p.assistant_json,'$.coordinatorThreadId')) DESC,t.updated_at DESC,t.thread_id
      LIMIT 1024
    `;
    for (const row of local) {
      threads.push({
        id: opaque(row.id),
        projectId: opaque(row.project),
        title: row.title.slice(0, 256),
        phase: row.phase,
        role: row.id === owners.get(row.project) ? "coordinator" : "agent",
        lastActivity: row.lastActivity,
      });
    }
    for (const agent of placements) {
      if (threads.length === 1024) break;
      if (
        agent.creatorThreadId !== owners.get(agent.homeProjectId) ||
        agent.machineId === destination ||
        !["pending", "open"].includes(agent.state)
      )
        continue;
      threads.push({
        id: opaque(agent.machineId + "\0" + agent.threadId),
        projectId: opaque(agent.homeProjectId),
        title: agent.title.slice(0, 256),
        phase: agent.unreachableSince ? "stale" : agent.lastPhase,
        role: "agent",
        lastActivity: agent.lastActivityAt ?? agent.createdAt,
      });
    }
    return {
      projects: projects.map((p) => ({
        id: opaque(p.id),
        name: p.name.slice(0, 256),
        mark: p.mark && /^[a-zA-Z0-9_-]{1,64}$/.test(p.mark) ? p.mark : null,
      })),
      threads,
    } satisfies MachineProjectList;
  });
