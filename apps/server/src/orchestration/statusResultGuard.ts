import * as NodeUtil from "node:util";
import {
  MessageId,
  type RemoteAgentRecord,
  isAgentPushMessageId,
  statusKindOf,
  type OrchestrationCommand,
  type OrchestrationReadModel,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Option from "effect/Option";
import type { AgentMachinesShape } from "../agentMachines/AgentMachines.ts";
import { isActiveManager, remotePhase } from "../agentMachines/remoteAgentState.ts";
import { resultBatch } from "../persistence/Layers/ProjectionThreadMessages.ts";
import type { AgentLineageShape } from "./agentLineage.ts";
import { openStatusesForAgent } from "./statusFreshness.ts";
import { agentPushId, agentDeliveryStartId } from "./agentProtocol.ts";

// Run inside serialized command processing. Appended results may still be
// waiting behind a different turn, so a message alone cannot identify the actor's task.
export const permitsResultStatusWrite = Effect.fn("permitsResultStatusWrite")(function* (
  sql: SqlClient.SqlClient,
  model: OrchestrationReadModel,
  command: Extract<OrchestrationCommand, { type: "project.status.set" }>,
  placements: Effect.Effect<readonly RemoteAgentRecord[], unknown>,
  lineage: AgentLineageShape,
  peer: Pick<AgentMachinesShape, "thread" | "shell"> | undefined,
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

  const batch = yield* resultBatch(sql)({ messageId: MessageId.make(start.messageId) });
  if (
    batch.length > 1 ||
    (worker && batch[0]?.source?.kind === "agent" && batch[0].source.linkedResult)
  )
    return false;
  if (!worker) {
    if (!peer || board.archivedAt || board.retiredAt || board.scope === "global") return false;
    const actor = model.threads.find((t) => t.id === actorThreadId);
    const turn = actor?.session?.activeTurnId;
    if (!actor || !turn || actor.projectId !== projectId || actor.session?.status !== "running")
      return false;
    const message = batch[0];
    const source = message?.source;
    const binding = source?.kind === "agent" ? source.linkedResult : undefined;
    if (
      batch.length !== 1 ||
      message?.threadId !== actorThreadId ||
      message.messageId !== start.messageId ||
      source?.kind !== "agent" ||
      source.threadId !== sender ||
      source.replyTo ||
      source.replyPath?.at(-1) !== sender ||
      !binding?.peerCreatedAt ||
      binding.recipient !== actorThreadId ||
      agentPushId(sender, binding.requestId) !== start.messageId
    )
      return false;
    const records = yield* placements;
    const [manager, extra] = records.filter((r) => r.threadId === sender);
    if (
      !manager ||
      extra ||
      !isActiveManager(manager, actorThreadId) ||
      manager.homeProjectId !== projectId ||
      manager.inFlight ||
      manager.queuedSends.length ||
      manager.lastPhase !== "completed" ||
      manager.machineId !== binding.machineId ||
      manager.peerProjectId !== binding.projectId ||
      (manager.peerCreatedAt ?? manager.createdAt) !== binding.peerCreatedAt
    )
      return false;

    // Only the peer can bind a completed turn to the original request. Read it
    // outside SQLite. A manager can also be reporting a queued child result.
    const detail = Option.getOrUndefined(yield* peer.thread(manager.machineId, sender, 16));
    const thread = detail?.thread;
    const evidence = detail?.page?.agentTurns?.filter((t) => t.requestId === binding.requestId);
    const request = thread?.messages.findLast((m) => m.role === "user");
    if (
      !thread ||
      thread.id !== sender ||
      thread.projectId !== binding.projectId ||
      thread.createdAt !== binding.peerCreatedAt ||
      thread.pinnedAt !== thread.createdAt ||
      thread.deletedAt ||
      thread.archivedAt ||
      thread.settledAt ||
      (thread.session && thread.session.status !== "ready") ||
      thread.latestTurn?.turnId !== binding.turnId ||
      thread.latestTurn.state !== "completed" ||
      evidence?.length !== 1 ||
      evidence[0]?.turnId !== binding.turnId ||
      evidence[0].state !== "completed" ||
      request?.id !== binding.requestId ||
      request.source?.kind !== "agent"
    )
      return false;
    const shell = yield* peer.shell(manager.machineId, { fresh: true });
    const workspace = shell.projects.filter((p) => p.id === binding.projectId);
    if (workspace.length !== 1 || workspace[0]?.assistant != null) return false;
    const [liveManager, collision] = shell.threads.filter((t) => t.id === sender);
    if (
      !liveManager ||
      collision ||
      liveManager.projectId !== binding.projectId ||
      liveManager.createdAt !== binding.peerCreatedAt ||
      liveManager.pinnedAt !== liveManager.createdAt ||
      liveManager.archivedAt ||
      liveManager.settledAt ||
      liveManager.latestTurn?.turnId !== binding.turnId ||
      remotePhase({ thread: liveManager, reachable: true, requestPending: false }) !== "completed"
    )
      return false;
    const from = request.source.threadId;
    if (!from || (request.source.replyTo && request.source.replyTo !== from)) return false;
    const prefix = `cp-remote-send:${sender}:result:`;
    let childReceipt: string | undefined;
    if (binding.requestId.startsWith(prefix)) {
      const receipts = manager.resultReceipts?.filter(
        (id) =>
          id.startsWith(agentPushId(from, "")) &&
          prefix + encodeURIComponent(id) === binding.requestId,
      );
      if (
        from === sender ||
        from === actorThreadId ||
        receipts?.length !== 1 ||
        receipts[0] === agentPushId(from, "") ||
        source.replyPath.at(-3) !== sender ||
        source.replyPath.at(-2) !== from
      )
        return false;
      childReceipt = receipts[0];
      if (
        !childReceipt ||
        !NodeUtil.isDeepStrictEqual(request.source.replyPath, source.replyPath.slice(0, -1))
      )
        return false;
    } else if (from !== actorThreadId || source.replyPath.at(-2) !== actorThreadId) return false;

    // Recheck the local placement and active single delivery under the write
    // transaction. The original append freezes the row even across retries.
    return Effect.gen(function* () {
      const current = yield* placements;
      const [live, duplicate] = current.filter((r) => r.threadId === sender);
      if (
        !live ||
        duplicate ||
        current.some((r) => r.threadId === actorThreadId) ||
        !NodeUtil.isDeepStrictEqual(live, manager)
      )
        return false;
      if (childReceipt) {
        const child = manager.resultPlacements?.[childReceipt];
        const matches = current.filter((r) => r.threadId === from);
        const placed = matches[0];
        if (
          child
            ? !placed ||
              matches.length !== 1 ||
              placed.manager ||
              placed.homeProjectId !== projectId ||
              placed.creatorThreadId !== sender ||
              child.threadId !== from ||
              child.machineId !== placed.machineId ||
              child.peerProjectId !== placed.peerProjectId ||
              child.createdAt !== placed.createdAt ||
              child.peerCreatedAt !== (placed.peerCreatedAt ?? placed.createdAt)
            : !!placed
        )
          return false;
        const localChild = model.threads.find((t) => t.id === from);
        if (
          child
            ? !!localChild
            : !localChild ||
              localChild.projectId !== projectId ||
              localChild.deletedAt ||
              (yield* lineage.creatorOf(from)) !== sender
        )
          return false;
        const queued =
          yield* sql`SELECT 1 FROM orchestration_events WHERE stream_id=${actorThreadId}
          AND command_id=${childReceipt} AND event_type='thread.activity-appended'
          AND json_extract(payload_json,'$.activity.kind')='agent-results.queued'
          AND json_extract(payload_json,'$.activity.payload.agentThreadId')=${from}
          AND json_extract(payload_json,'$.activity.payload.managerThreadId')=${sender}
          AND sequence<${start.sequence}`;
        if (queued.length !== 1) return false;
      }
      const rows = yield* sql<{
        original: string;
      }>`SELECT json_extract(delivery.payload_json,'$.source') AS original FROM orchestration_events delivery
        JOIN orchestration_events start ON start.sequence=${start.sequence}
        JOIN orchestration_command_receipts receipt ON receipt.command_id=start.command_id
          AND receipt.result_sequence=start.sequence AND receipt.status='accepted'
        JOIN projection_thread_sessions s ON s.thread_id=delivery.stream_id AND s.active_turn_id=${turn}
        JOIN projection_turns t ON t.thread_id=s.thread_id AND t.turn_id=s.active_turn_id
          AND t.pending_message_id=delivery.command_id AND t.state='running'
        JOIN projection_threads a ON a.thread_id=s.thread_id AND a.created_at=${actor.createdAt}
        JOIN projection_projects p ON p.project_id=a.project_id
        WHERE delivery.stream_id=${actorThreadId} AND delivery.event_type='thread.message-sent'
          AND json_type(delivery.payload_json,'$.source')='object'
          AND json_extract(delivery.payload_json,'$.role')='user'
          AND delivery.command_id=${start.messageId} AND delivery.sequence<start.sequence
          AND json_extract(delivery.payload_json,'$.messageId')=delivery.command_id
          AND start.stream_id=a.thread_id AND start.event_type='thread.turn-start-requested'
          AND receipt.aggregate_id=a.thread_id AND receipt.aggregate_kind='thread'
          AND start.command_id=${agentDeliveryStartId(start.messageId)}
          AND s.status='running'
          AND a.deleted_at IS NULL AND a.archived_at IS NULL AND a.settled_at IS NULL
          AND p.project_id=${projectId} AND p.deleted_at IS NULL
          AND json_extract(p.assistant_json,'$.coordinatorThreadId')=a.thread_id
          AND json_extract(p.assistant_json,'$.archivedAt') IS NULL
          AND json_extract(p.assistant_json,'$.retiredAt') IS NULL
          AND json_extract(p.assistant_json,'$.scope') IS NOT 'global'
          AND NOT EXISTS (SELECT 1 FROM projection_threads WHERE thread_id=${sender})
          AND delivery.sequence > (SELECT MAX(sequence) FROM orchestration_events
            WHERE aggregate_kind='project' AND stream_id=p.project_id AND event_type='project.status-updated'
            AND json_extract(payload_json,'$.statusId')=${row.id})`;
      return rows.length === 1 && NodeUtil.isDeepStrictEqual(JSON.parse(rows[0]!.original), source);
    });
  }
  if (
    worker.projectId !== projectId ||
    worker.deletedAt ||
    worker.archivedAt ||
    worker.settledAt ||
    worker.latestTurn?.state !== "completed"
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
