import { RemoteManagerIdentity, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { toPersistenceSqlError } from "../persistence/Errors.ts";

const decodeIdentity = Schema.decodeUnknownOption(Schema.fromJsonString(RemoteManagerIdentity));

/** Only the latest local creation can grant a role. Unpin revokes it even after a re-pin. */
export const remoteManagerCreation = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{
      identity: string | null;
      commandId: string;
      createdAt: string;
      projectId: string;
    }>`
      WITH creation AS (
        SELECT sequence, event_type, command_id, payload_json, metadata_json
        FROM orchestration_events
        WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
          AND (event_type = 'thread.created' OR (event_type = 'thread.history-restored'
            AND json_extract(payload_json, '$.event.type') = 'thread.created'))
        ORDER BY sequence DESC LIMIT 1
      )
      SELECT json_extract(c.metadata_json, '$.remoteManager') AS identity,
        c.command_id AS "commandId", t.created_at AS "createdAt", t.project_id AS "projectId"
      FROM creation c JOIN projection_threads t ON t.thread_id = ${threadId}
      JOIN projection_projects p ON p.project_id = t.project_id
      WHERE c.event_type = 'thread.created'
        AND t.project_id = json_extract(c.payload_json, '$.projectId')
        AND t.created_at = json_extract(c.payload_json, '$.createdAt')
        AND t.pinned_at IS NOT NULL AND t.archived_at IS NULL AND t.deleted_at IS NULL
        AND p.assistant_json IS NULL AND p.deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_events e WHERE e.aggregate_kind = 'thread'
            AND e.stream_id = t.thread_id AND e.sequence > c.sequence
            AND e.event_type = 'thread.unpinned'
        )
    `;
    if (!row?.identity) return null;
    const identity = decodeIdentity(row.identity);
    if (identity._tag === "None") return null;
    const prefix = `cp-agent-create:${identity.value.creatorThreadId}:`;
    if (!row.commandId?.startsWith(prefix) || row.commandId.length === prefix.length) return null;
    return { ...row, identity: identity.value };
  }).pipe(Effect.mapError(toPersistenceSqlError("remoteManagerCreation")));

/** A pin and a placement message alone are never evidence of manager authority. */
export const verifiedRemoteManager = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  Effect.gen(function* () {
    const creation = yield* remoteManagerCreation(sql, threadId);
    if (!creation) return null;
    const [first] = yield* sql<{
      messageId: string;
      kind: string;
      creator: string;
      machine: string;
      project: string;
    }>`
      SELECT message_id AS "messageId", json_extract(source_json, '$.kind') AS kind,
        json_extract(source_json, '$.threadId') AS creator,
        json_extract(source_json, '$.placementHome.machineId') AS machine,
        json_extract(source_json, '$.placementHome.projectId') AS project
      FROM projection_thread_messages
      WHERE thread_id = ${threadId} AND role = 'user'
      ORDER BY rowid LIMIT 1
    `;
    const { identity, commandId } = creation;
    return first?.kind === "agent" &&
      first.messageId === commandId.replace(/^cp-agent-create:/, "cp-agent-message:") &&
      first.creator === identity.creatorThreadId &&
      first.machine === identity.machineId &&
      first.project === identity.projectId
      ? identity
      : null;
  }).pipe(Effect.orElseSucceed(() => null));

export const MANAGER_PROOF_PATH = "/api/agent-machine/manager-proof";
export const ManagerProof = Schema.Struct({
  threadId: Schema.String,
  peerProjectId: Schema.String,
  peerCreatedAt: Schema.String,
  machineId: Schema.String,
  homeProjectId: Schema.String,
  creatorThreadId: Schema.String,
});
export type ManagerProof = typeof ManagerProof.Type;

/** Use the grant and projection from one peer snapshot, without reading Status. */
export const checkManagerProof = (
  sql: SqlClient.SqlClient,
  holder: string,
  self: string,
  proof: ManagerProof,
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      if (proof.machineId !== self || holder === self) return false;
      const grant = yield* verifiedRemoteManager(sql, ThreadId.make(proof.threadId));
      if (
        !grant ||
        grant.machineId !== holder ||
        grant.projectId !== proof.homeProjectId ||
        grant.creatorThreadId !== proof.creatorThreadId
      )
        return false;
      const rows = yield* sql`SELECT 1 FROM projection_threads
      WHERE thread_id = ${proof.threadId} AND project_id = ${proof.peerProjectId}
        AND created_at = ${proof.peerCreatedAt} AND settled_at IS NULL`;
      return rows.length === 1;
    }),
  );
