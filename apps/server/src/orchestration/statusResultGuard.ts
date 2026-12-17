import {
  isAgentPushMessageId,
  statusKindOf,
  type OrchestrationCommand,
  type OrchestrationReadModel,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { openStatusesForAgent } from "./statusFreshness.ts";
import { agentPushId } from "./agentProtocol.ts";

// Run inside serialized command processing. Appended results may still be
// waiting behind a different turn, so a message alone cannot identify the actor's task.
export const permitsResultStatusWrite = Effect.fn("permitsResultStatusWrite")(function* (
  sql: SqlClient.SqlClient,
  model: OrchestrationReadModel,
  command: Extract<OrchestrationCommand, { type: "project.status.set" }>,
) {
  if (command.remoteActor) return true;
  const { actorThreadId, projectId, change } = command;
  const latestStart = (threadId: string) => sql<{ messageId: string; sequence: number }>`
    SELECT json_extract(payload_json, '$.messageId') AS messageId, sequence
    FROM orchestration_events
    WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
      AND event_type = 'thread.turn-start-requested'
    ORDER BY sequence DESC LIMIT 1
  `;
  const [start] = yield* latestStart(actorThreadId);
  if (!start || !isAgentPushMessageId(start.messageId)) return true;
  const [delivery] = yield* sql<{ sender: string | null }>`
    SELECT json_extract(source_json, '$.threadId') AS sender
    FROM projection_thread_messages
    WHERE thread_id = ${actorThreadId} AND message_id = ${start.messageId}
      AND role = 'user' AND json_extract(source_json, '$.kind') = 'agent'
  `;
  const sender = delivery?.sender;
  const worker = model.threads.find((thread) => thread.id === sender);
  if (
    !worker ||
    worker.projectId !== projectId ||
    worker.deletedAt ||
    worker.archivedAt ||
    worker.settledAt ||
    worker.latestTurn?.state !== "completed"
  )
    return false;
  const board = model.projects.find((p) => p.id === projectId)?.assistant;
  if (!sender || board?.coordinatorThreadId !== actorThreadId) return false;
  // A thread link alone cannot distinguish concurrent assignments.
  const rows = openStatusesForAgent(board.statuses, sender);
  const [row] = rows;
  if (
    rows.length !== 1 ||
    !row ||
    row.id !== change.id ||
    statusKindOf(row) !== "in-progress" ||
    row.decision
  )
    return false;

  const [request] = yield* latestStart(sender);
  if (!request || agentPushId(sender, request.messageId) !== start.messageId) return false;
  // A queued follow-up can supersede a request before its turn starts.
  // Use the message boundary, not a later delivery retry, as the baseline.
  const [latest] = yield* sql<{ messageId: string; replyTo: string | null; sequence: number }>`
    SELECT json_extract(payload_json, '$.messageId') AS messageId,
           json_extract(payload_json, '$.source.replyTo') AS replyTo, sequence
    FROM orchestration_events
    WHERE aggregate_kind = 'thread' AND stream_id = ${sender}
      AND event_type = 'thread.message-sent' AND json_extract(payload_json, '$.role') = 'user'
    ORDER BY sequence DESC LIMIT 1
  `;
  if (
    !latest ||
    latest.messageId !== request.messageId ||
    latest.replyTo !== actorThreadId ||
    latest.sequence >= request.sequence ||
    request.sequence >= start.sequence
  )
    return false;

  // Compare durable revisions, including changes before append, same-clock
  // edits, removal and recreation. A missing history cannot prove a match.
  const [revision] = yield* sql<{ sequence: number }>`
    SELECT sequence FROM orchestration_events
    WHERE aggregate_kind = 'project' AND stream_id = ${projectId}
      AND event_type = 'project.status-updated'
      AND json_extract(payload_json, '$.statusId') = ${row.id}
    ORDER BY sequence DESC LIMIT 1
  `;
  return revision !== undefined && revision.sequence < latest.sequence;
});
