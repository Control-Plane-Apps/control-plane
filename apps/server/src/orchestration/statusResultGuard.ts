import * as NodeUtil from "node:util";
import {
  MessageId,
  ThreadId,
  OrchestrationEventMetadata,
  ProjectId,
  type ProjectStatus,
  type RemoteAgentRecord,
  SCHEDULE_MESSAGE_PREFIX,
  STATUS_MESSAGE_PREFIX,
  isAgentPushMessageId,
  statusKindOf,
  type OrchestrationCommand,
  type OrchestrationReadModel,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Option from "effect/Option";
import type { AgentMachinesShape } from "../agentMachines/AgentMachines.ts";
import type { RemoteAgentStoreError } from "../agentMachines/RemoteAgentStore.ts";
import { boundManagerPlacement } from "../agentMachines/verifiedManagerCreator.ts";
import { isActiveManager, remotePhase, managerReport } from "../agentMachines/remoteAgentState.ts";
import { resultBatch } from "../persistence/Layers/ProjectionThreadMessages.ts";
import type { AgentLineageShape } from "./agentLineage.ts";
import { noticeHandoff, recoveryPrefix } from "./handoffRecovery.ts";
import { requestsStatusDecision } from "./statusDecider.ts";
import { openStatusesForAgent } from "./statusFreshness.ts";
import {
  AGENT_DELIVERY_START_PREFIX,
  agentPushId,
  agentDeliveryStartId,
  agentDeliveryRetryId,
} from "./agentProtocol.ts";

// Settlement can follow delivery before the manager reports back. Only Status
// may use that history. Stop with archive also settles and clears stoppingAt,
// so an archived placement cannot prove ordinary settlement.
function matchesReportingChild(child: RemoteAgentRecord, manager: RemoteAgentRecord) {
  if (
    child.lastPhase !== "completed" ||
    child.inFlight ||
    child.queuedSends.length ||
    child.archiveConfirmed
  )
    return false;
  if (child.state === "open") return boundManagerPlacement(child, manager);
  const creator = child.creatorPlacement;
  return (
    child.state === "settled" &&
    !!child.endedAt &&
    !child.stoppingAt &&
    !child.waitId &&
    !child.preservedMoveWaitId &&
    !child.unreachableSince &&
    !child.handoff &&
    !child.manager &&
    !!child.threadId &&
    !!child.machineId &&
    !!child.peerProjectId &&
    !!child.createdAt &&
    child.creatorThreadId === manager.threadId &&
    child.homeProjectId === manager.homeProjectId &&
    !!creator &&
    !!creator.createdAt &&
    creator.createdAt === manager.createdAt &&
    !!creator.peerCreatedAt &&
    creator.peerCreatedAt === (manager.peerCreatedAt ?? manager.createdAt) &&
    !!creator.machineId &&
    creator.machineId === manager.machineId &&
    !!creator.peerProjectId &&
    creator.peerProjectId === manager.peerProjectId
  );
}

/** Verified, but in a turn an agent's work started rather than the user. */
const AGENT_RESULT = { agentResult: true } as const;

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeStatusAssignment = Schema.decodeUnknownSync(
  OrchestrationEventMetadata.fields.statusAssignment.schema,
);
const decodeStoredJson = (json: string) => decodeJson(json).pipe(Effect.orDie);

/**
 * How many of a board's newest Status events one save may read when the row has
 * no recorded event. Rows are recorded as they are written, so this only bounds
 * new rows, first links and rows last written by an older version.
 */
const STATUS_EVENT_WINDOW = 500;

/** The oldest event in that window, or 0 when it holds the board's whole history. */
const statusWindowStart = (sql: SqlClient.SqlClient, projectId: ProjectId) =>
  sql<{ sequence: number }>`SELECT sequence FROM orchestration_events
    WHERE aggregate_kind='project' AND stream_id=${projectId}
      AND event_type='project.status-updated'
    ORDER BY sequence DESC LIMIT 1 OFFSET ${STATUS_EVENT_WINDOW}`.pipe(
    Effect.map(([row]) => (row ? row.sequence + 1 : 0)),
  );

/**
 * The stored event a board records for a row. Undefined when nothing is recorded
 * or the event is gone, as after an older version or a move wrote the board.
 */
const recordedStatusEvent = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  model: OrchestrationReadModel,
  projectId: ProjectId,
  statusId: string,
  which: "last" | "edit",
) {
  const eventId = model.projects.find((p) => p.id === projectId)?.assistant?.statusEvents?.[
    statusId
  ]?.[which];
  if (!eventId) return undefined;
  const [event] = yield* sql<StatusEventRow>`SELECT ${statusEventColumns(sql)}
    FROM orchestration_events WHERE event_id=${eventId} AND +aggregate_kind='project'
      AND +stream_id=${projectId} AND event_type='project.status-updated'
      AND json_extract(payload_json,'$.statusId')=${statusId}`;
  return event;
});

interface StatusEventRow {
  readonly sequence: number;
  readonly commandId: string | null;
  readonly occurredAt: string;
  readonly author: string | null;
  readonly actor: string | null;
  readonly assignment: string | null;
  /** `updatedAt` of the row this event stored, or null when it removed the row. */
  readonly revision: string | null;
  readonly dismissedAt: string | null;
}
const statusEventColumns = (sql: SqlClient.SqlClient) => sql`sequence, command_id AS "commandId",
  occurred_at AS "occurredAt", json_extract(metadata_json,'$.statusAuthor') AS author,
  json_extract(payload_json,'$.update.actor') AS actor,
  json_extract(metadata_json,'$.statusAssignment') AS assignment,
  json_extract(payload_json,'$.status.updatedAt') AS revision,
  json_extract(payload_json,'$.status.dismissedAt') AS "dismissedAt"`;

/**
 * An event found by searching, if it stored the row as the board has it now. A
 * Project move that is rolled back returns the board with edits made on the
 * other machine, which left no event here, beside the events from before it.
 * Checking a row off or undoing that keeps `updatedAt`, so its mark must match too.
 */
const ifCurrent = (
  model: OrchestrationReadModel,
  projectId: ProjectId,
  statusId: string,
  found: StatusEventRow | undefined,
) => {
  const board = model.projects.find((p) => p.id === projectId)?.assistant;
  const row = board?.statuses?.find((s) => s.id === statusId);
  return found?.revision === row?.updatedAt && found?.dismissedAt === (row?.dismissedAt ?? null)
    ? found
    : undefined;
};

/**
 * The newest revision of a row by anyone. Only a row without a recorded one is
 * searched for, back to `from`, and only an event that matches the board counts.
 */
const newestRevision = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  model: OrchestrationReadModel,
  projectId: ProjectId,
  statusId: string,
  from = 0,
) {
  const recorded = yield* recordedStatusEvent(sql, model, projectId, statusId, "last");
  if (recorded) return recorded;
  const [found] = yield* sql<StatusEventRow>`SELECT ${statusEventColumns(sql)}
    FROM orchestration_events WHERE aggregate_kind='project' AND stream_id=${projectId}
      AND event_type='project.status-updated' AND sequence>=${from}
      AND json_extract(payload_json,'$.statusId')=${statusId}
    ORDER BY sequence DESC LIMIT 1`;
  return ifCurrent(model, projectId, statusId, found);
});

const assignmentOf = (record: RemoteAgentRecord, coordinator: ThreadId, assignment: string) => ({
  coordinator,
  manager: ThreadId.make(record.threadId),
  assignment: MessageId.make(assignment),
  machine: record.machineId,
  peerProject: ProjectId.make(record.peerProjectId),
  createdAt: record.createdAt,
  peerCreatedAt: record.peerCreatedAt ?? record.createdAt,
});

// Only the first explicit link for this assignment receives evidence. Rewriting,
// unlinking or recreating the row cannot renew an outstanding result.
export const statusAssignmentAtWrite = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  model: OrchestrationReadModel,
  command: Extract<OrchestrationCommand, { type: "project.status.set" }>,
  row: ProjectStatus | null | undefined,
  records: readonly RemoteAgentRecord[],
) {
  const { actorThreadId, projectId, change } = command;
  const board = model.projects.find((p) => p.id === projectId)?.assistant;
  if (
    !actorThreadId ||
    command.remoteActor ||
    board?.coordinatorThreadId !== actorThreadId ||
    board.scope === "global" ||
    board.archivedAt ||
    board.retiredAt ||
    change.kind !== "upsert" ||
    !change.agents?.length ||
    !row ||
    row.decision ||
    statusKindOf(row) !== "in-progress"
  )
    return;
  const [manager, extra] = records.filter(
    (r) => r.manager && row.agents?.some((id) => id === r.threadId),
  );
  if (
    !manager ||
    extra ||
    !isActiveManager(manager, actorThreadId) ||
    manager.homeProjectId !== projectId ||
    !manager.firstMessageAccepted ||
    !manager.firstMessageId ||
    manager.queuedSends.length ||
    model.threads.some((t) => t.id === manager.threadId) ||
    records.some((r) => r.threadId === actorThreadId)
  )
    return;
  const request = manager.inFlight;
  if (
    !request ||
    request.noResult ||
    request.replyTo !== actorThreadId ||
    request.answeredPeerMessageId
  )
    return;
  const assignment = manager.firstMessageId;
  if (request.messageId !== assignment && !managerReport(manager, request.messageId)) return;
  const from = yield* statusWindowStart(sql, projectId);
  const prior = yield* sql`SELECT 1 FROM orchestration_events WHERE aggregate_kind='project'
    AND stream_id=${projectId} AND event_type='project.status-updated' AND sequence>=${from}
    AND (json_extract(metadata_json,'$.statusAssignment.manager')=${manager.threadId}
      OR EXISTS (SELECT 1 FROM json_each(payload_json,'$.status.agents') WHERE value=${manager.threadId}))
    ORDER BY sequence DESC LIMIT 1`;
  if (prior.length) return;
  // Nothing before the manager existed can link it. Unless the window reaches back
  // that far, an earlier link may be out of sight, so record no evidence. Only this
  // server stamps an author, so only those rows carry its own clock.
  if (from > 0) {
    const [older] = yield* sql`SELECT 1 FROM orchestration_events WHERE aggregate_kind='project'
      AND stream_id=${projectId} AND event_type='project.status-updated' AND sequence>=${from}
      AND occurred_at<${manager.createdAt}
      AND json_type(metadata_json,'$.statusAuthor') IS NOT NULL
      ORDER BY sequence LIMIT 1`;
    if (!older) return;
  }
  return assignmentOf(manager, actorThreadId, assignment);
});

// A write verified against the manager's result keeps the assignment only
// while the row stays an open in-progress row linked to that manager. A later
// result from the same manager must still arrive after this revision.
export const carriedStatusAssignment = (
  assignment: ReturnType<typeof assignmentOf>,
  row: ProjectStatus | null | undefined,
) =>
  row &&
  !row.decision &&
  statusKindOf(row) === "in-progress" &&
  row.agents?.some((id) => id === assignment.manager)
    ? assignment
    : undefined;

// Check the original message as well as the projection. A lost source on a
// projected agent message must never turn its quoted text into a user request.
// A message id is stored only inside the payload, so finding its event reads
// payloads. The message stands just before its own start, so search backwards
// from there: forwards, every write read the whole thread's messages from disk.
const directMessage = (sql: SqlClient.SqlClient) => sql`
  m.role='user' AND m.message_id NOT GLOB 'agent-*' AND m.message_id NOT GLOB 'server:*'
  AND (m.message_id NOT GLOB 'cp-*' OR m.message_id GLOB 'cp-status:*:answer'
    OR m.message_id GLOB 'cp-status:*:question:*' OR m.message_id GLOB 'cp-status:*:line:*')
  AND (m.source_json IS NULL OR json_extract(m.source_json,'$.kind')='remote-user')
  AND (SELECT 1 FROM orchestration_events original
    WHERE original.aggregate_kind='thread' AND original.stream_id=m.thread_id
      AND original.event_type='thread.message-sent' AND original.sequence<request.sequence
      AND json_extract(original.payload_json,'$.messageId')=m.message_id
      AND json_extract(original.payload_json,'$.role')='user'
      AND ((m.source_json IS NULL AND json_type(original.payload_json,'$.source') IS NULL)
        OR (json_extract(m.source_json,'$.kind')='remote-user'
          AND json_extract(original.payload_json,'$.source.kind')='remote-user'))
    ORDER BY original.sequence DESC LIMIT 1) IS NOT NULL`;

// A schedule, deadline reminder, handoff notice, stall nudge or task the user
// handed over, written by this server for the coordinator. It may update Status
// but is never the user speaking, so keep it out of directMessage and
// acceptedDirectSteer. The id proves nothing: clients choose their own message
// and command ids. Only the internal append stamps deferredTurn under the
// message's own command id, and every agent or peer append names its sender.
// The unary + makes SQLite look the event up by command id. It otherwise picks
// the thread's index and reads every message in it.
const serverNotice = (sql: SqlClient.SqlClient) => sql`
  m.role='user'
  AND EXISTS (SELECT 1 FROM orchestration_events original
    WHERE +original.aggregate_kind='thread' AND original.stream_id=m.thread_id
      AND original.event_type='thread.message-sent' AND original.sequence<request.sequence
      AND original.command_id=m.message_id
      AND json_extract(original.metadata_json,'$.deferredTurn')=1
      AND json_extract(original.payload_json,'$.messageId')=m.message_id
      AND json_extract(original.payload_json,'$.role')='user'
      AND (((m.message_id GLOB ${SCHEDULE_MESSAGE_PREFIX + "*"}
          OR m.message_id GLOB ${STATUS_MESSAGE_PREFIX + "*"})
        AND json_extract(m.source_json,'$.kind')='agent'
        AND json_type(m.source_json,'$.threadId') IS NULL
        AND json_extract(original.payload_json,'$.source.kind')='agent'
        AND json_type(original.payload_json,'$.source.threadId') IS NULL)
      -- An agent's handover names its sender. The user's has no source.
      OR (m.message_id GLOB 'cp-send:*:task-handoff:*' AND m.source_json IS NULL
        AND json_type(original.payload_json,'$.source') IS NULL)))
  AND (request.command_id=${AGENT_DELIVERY_START_PREFIX} || m.message_id
    -- Compaction reissues a start it held, and a restart one that was never sent.
    -- A notice that already ran cannot return.
    OR ((request.command_id GLOB 'server:after-compaction:*'
        OR request.command_id GLOB 'cp-resend:*')
      AND EXISTS (SELECT 1 FROM orchestration_events held
        WHERE +held.aggregate_kind='thread' AND held.stream_id=m.thread_id
          AND held.event_type='thread.turn-start-requested' AND held.sequence<request.sequence
          AND held.command_id=${AGENT_DELIVERY_START_PREFIX} || m.message_id)
      AND NOT EXISTS (SELECT 1 FROM projection_turns ran WHERE ran.thread_id=m.thread_id
        AND ran.pending_message_id=m.message_id AND ran.turn_id IS NOT NULL
        AND ran.state IS NOT 'running')))`;

// Consult the durable acknowledgment rather than the bounded activity list.
// Providers can repeat the running session while acknowledging a steer. Require
// the same turn at the request and uninterrupted ownership through the write.
// The unary + finds acknowledgments by command id, not by reading every
// activity of the turn. Event type and sequence bounds keep the rest in indexes.
const acceptedDirectSteer = (
  sql: SqlClient.SqlClient,
  actor: ThreadId,
  turn: string,
  root: number,
) =>
  sql`SELECT 1 FROM orchestration_events ack
    JOIN orchestration_command_receipts receipt ON receipt.command_id=ack.command_id
      AND receipt.aggregate_id=ack.stream_id AND receipt.result_sequence=ack.sequence AND receipt.status='accepted'
    JOIN orchestration_events request ON request.sequence=(
      SELECT max(r.sequence) FROM orchestration_events r WHERE r.aggregate_kind='thread'
        AND r.stream_id=ack.stream_id AND r.event_type='thread.turn-start-requested' AND r.sequence<ack.sequence)
    JOIN projection_thread_messages m ON m.thread_id=ack.stream_id AND m.role='user'
      AND m.message_id=json_extract(request.payload_json,'$.messageId') AND m.source_json IS NULL
      AND m.message_id NOT GLOB 'cp-*' AND ${directMessage(sql)}
    WHERE +ack.aggregate_kind='thread' AND ack.stream_id=${actor} AND ack.sequence>${root}
      AND ack.event_type='thread.activity-appended' AND ack.command_id GLOB 'server:user-steer:*'
      AND json_extract(ack.payload_json,'$.activity.kind')='provider.user-steer.accepted'
      AND json_extract(ack.payload_json,'$.activity.turnId')=${turn}
      AND json_extract(ack.payload_json,'$.activity.payload.requestId')=m.message_id
      AND request.sequence>${root}
      AND EXISTS (SELECT 1 FROM orchestration_events active WHERE active.aggregate_kind='thread'
        AND active.stream_id=ack.stream_id AND active.event_type='thread.session-set'
        AND active.sequence>${root} AND active.sequence<request.sequence
        AND active.sequence=(SELECT max(s.sequence) FROM orchestration_events s
          WHERE s.aggregate_kind='thread' AND s.stream_id=ack.stream_id
            AND s.sequence>${root} AND s.sequence<request.sequence
            AND s.event_type IN ('thread.session-set','thread.history-restored','thread.created'))
        AND json_extract(active.payload_json,'$.session.activeTurnId')=${turn}
        AND json_extract(active.payload_json,'$.session.status')='running')
      AND NOT EXISTS (SELECT 1 FROM orchestration_events stop WHERE stop.aggregate_kind='thread'
        AND stop.stream_id=ack.stream_id AND stop.sequence>${root}
        AND stop.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested'))
      AND NOT EXISTS (SELECT 1 FROM orchestration_events transition
        WHERE transition.aggregate_kind='thread' AND transition.stream_id=ack.stream_id
          AND transition.sequence>request.sequence
          AND transition.event_type IN ('thread.created','thread.history-restored','thread.session-set')
          AND (transition.event_type IN ('thread.created','thread.history-restored')
            OR (transition.event_type='thread.session-set' AND (
              json_extract(transition.payload_json,'$.session.status') IS NOT 'running'
              OR json_extract(transition.payload_json,'$.session.activeTurnId') IS NOT ${turn}))))
    LIMIT 1`.pipe(Effect.map((rows) => rows.length > 0));

// A handoff notice grants no authority. It may update only the row for its own
// request, and only at the revision that stood when the notice was written.
const permitsHandoffWrite = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  model: OrchestrationReadModel,
  { projectId, change }: Extract<OrchestrationCommand, { type: "project.status.set" }>,
  coordinator: ThreadId,
  notice: string,
  placements: Effect.Effect<readonly RemoteAgentRecord[], RemoteAgentStoreError>,
) {
  const refused =
    "A handoff notice can only update the row for its own request, unchanged since the notice. Record receipts with cp_agent_receipt." as const;
  const board = model.projects.find((p) => p.id === projectId)?.assistant;
  if (board?.coordinatorThreadId !== coordinator) return refused;
  // Closing is a routine line, with every check those have.
  if (change.kind === "upsert" && change.close !== undefined) return refused;
  const handoff = yield* noticeHandoff(sql, yield* placements, notice, projectId, coordinator);
  if (!handoff) return refused;
  const exact = board.statuses?.filter((s) => s.id === handoff.assignment) ?? [];
  // A thread link alone cannot distinguish concurrent assignments.
  const [row, extra] = exact.length ? exact : openStatusesForAgent(board.statuses, handoff.target);
  if (!row || extra || row.id !== change.id || row.decision) return refused;
  const recorded = yield* recordedStatusEvent(sql, model, projectId, row.id, "last");
  // The retired status model only reworded progress. Its edits are still stored.
  const revision = recorded?.commandId?.startsWith("status-model:") ? undefined : recorded;
  const [current] = yield* sql`SELECT 1 FROM orchestration_events notice
    WHERE notice.aggregate_kind='thread' AND notice.stream_id=${coordinator}
      AND notice.event_type='thread.message-sent' AND notice.command_id=${notice}
      AND notice.sequence > coalesce(${revision?.sequence ?? null},
        (SELECT sequence FROM orchestration_events
        WHERE aggregate_kind='project' AND stream_id=${projectId}
          AND event_type='project.status-updated'
          AND command_id NOT GLOB 'status-model:*'
          AND json_extract(payload_json,'$.statusId')=${row.id}
        ORDER BY sequence DESC LIMIT 1))`;
  return current ? AGENT_RESULT : refused;
});

type StatusSetCommand = Extract<OrchestrationCommand, { type: "project.status.set" }>;

const ROUTINE_KINDS: ReadonlySet<string> = new Set(["in-progress", "waiting", "queued", "done"]);

/** The owning coordinator reporting on work. Questions, answers and user actions are not routine. */
function isRoutineCoordinatorWrite(model: OrchestrationReadModel, command: StatusSetCommand) {
  const { actorThreadId, change } = command;
  const board = model.projects.find((p) => p.id === command.projectId)?.assistant;
  if (
    !actorThreadId ||
    command.remoteActor ||
    board?.coordinatorThreadId !== actorThreadId ||
    board.archivedAt ||
    board.retiredAt
  )
    return false;
  const row = board.statuses?.find((s) => s.id === change.id);
  if (
    row &&
    (row.decision ||
      row.questions?.some((q) => !q.answeredAt) ||
      !ROUTINE_KINDS.has(statusKindOf(row)))
  )
    return false;
  return (
    change.kind === "remove" ||
    (!requestsStatusDecision(change) &&
      change.state !== "needs-you" &&
      change.action === undefined &&
      change.url === undefined &&
      (change.statusKind === undefined || ROUTINE_KINDS.has(change.statusKind)))
  );
}

/** Hidden without a closed record: checked off, cleared by an older version, or closed before one edited it. */
const isHiddenUnclosed = (row: ProjectStatus | undefined) =>
  row?.dismissedAt !== undefined && row.dismissedAt !== row.closed?.at;

const finishes = (change: StatusSetCommand["change"]) =>
  change.kind === "remove" || change.statusKind === "done" || change.state === "done";

/**
 * Why a routine line cannot be saved in this turn, or undefined. The message
 * that started the turn may have waited behind newer edits, or be a replay, so
 * its text must not overwrite a row changed since it arrived, except by this
 * turn's own writes. A coordinator that has read the newer row passes its
 * revision instead, which the decider compares.
 */
const refusesRoutineWrite = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  model: OrchestrationReadModel,
  { actorThreadId, projectId, change, expectedRevision }: StatusSetCommand,
) {
  const board = model.projects.find((p) => p.id === projectId)?.assistant;
  const row = board?.statuses?.find((s) => s.id === change.id);
  const close = change.kind === "upsert" ? change.close : undefined;
  if (row?.userDoneFrom || row?.taskAddedFrom)
    return "The user marked this row done or added it to Tasks. Leave it as it is unless they ask for a change." as const;
  const turn = model.threads.find((t) => t.id === actorThreadId)?.session?.activeTurnId ?? null;
  // An append stores its message under the message's own id, or under the id a
  // managed send names in it, and a start that brings its message shares its
  // command id. The unary + looks them up by command id, since walking the thread
  // reads every message in it. A message an earlier turn already ran is a replay,
  // and its own start cannot date it.
  const [start] = yield* sql<{ sequence: number; message: number | null; stopped: number }>`
    SELECT start.sequence,
      coalesce((SELECT min(sequence) FROM orchestration_events
        WHERE +aggregate_kind='thread' AND stream_id=${actorThreadId}
          AND event_type='thread.message-sent' AND command_id IN (start.message_id,
            substr(start.message_id, instr(start.message_id,'managed-v2:') + 11))
          AND json_extract(payload_json,'$.messageId')=start.message_id),
        (SELECT min(sequence) FROM orchestration_events
        WHERE +aggregate_kind='thread' AND stream_id=${actorThreadId}
          AND event_type='thread.message-sent' AND command_id=start.command_id
          AND NOT EXISTS (SELECT 1 FROM projection_turns ran
            WHERE ran.thread_id=${actorThreadId} AND ran.pending_message_id=start.message_id
              AND ran.turn_id IS NOT NULL AND ran.turn_id IS NOT ${turn}))) AS message,
      EXISTS (SELECT 1 FROM orchestration_events stop
        WHERE stop.aggregate_kind='thread' AND stop.stream_id=${actorThreadId}
          AND stop.sequence > start.sequence AND stop.event_type IN
            ('thread.session-stop-requested','thread.turn-interrupt-requested')) AS stopped
    FROM (SELECT sequence, command_id, json_extract(payload_json,'$.messageId') AS message_id
      FROM orchestration_events
      WHERE aggregate_kind='thread' AND stream_id=${actorThreadId}
        AND event_type='thread.turn-start-requested'
        AND (${turn} IS NULL OR json_extract(payload_json,'$.messageId')=(
          SELECT pending_message_id FROM projection_turns
          WHERE thread_id=${actorThreadId} AND turn_id=${turn}))
      ORDER BY sequence DESC LIMIT 1) start`;
  if (start?.stopped)
    return "This turn was stopped, so it can no longer change the board." as const;
  const from = yield* statusWindowStart(sql, projectId);
  const newestEdit = (since: number) =>
    sql<StatusEventRow>`SELECT ${statusEventColumns(sql)}
    FROM orchestration_events WHERE aggregate_kind='project' AND stream_id=${projectId}
      AND event_type='project.status-updated' AND sequence>=${since}
      AND json_extract(payload_json,'$.statusId')=${change.id}
      AND command_id NOT GLOB 'status-model:*' AND command_id NOT GLOB 'status-expire:*'
    ORDER BY sequence DESC LIMIT 1`.pipe(Effect.map(([event]) => event));
  // The newest edit decides: this turn could only write over an earlier one after
  // reading it. Without a known message or start, every edit counts as newer.
  const arrived = start?.message ?? 0;
  const changedSince = (edit: StatusEventRow) =>
    edit.sequence > arrived &&
    !(start && edit.sequence > start.sequence && edit.author === actorThreadId);
  if (!row) {
    const edit = yield* newestEdit(Math.max(from, arrived + 1));
    if (edit && changedSince(edit))
      return "This row was removed after the message that started this turn arrived. Use a new id if the work still needs a row." as const;
    return edit || from <= arrived + 1
      ? undefined
      : ("Too much changed on this board since the message that started this turn arrived to tell whether this row was removed. Save it in your next turn." as const);
  }
  if (expectedRevision === undefined) {
    const edit =
      (yield* recordedStatusEvent(sql, model, projectId, change.id, "edit")) ??
      ifCurrent(model, projectId, change.id, yield* newestEdit(from));
    // Events from before authors were recorded name the coordinator only with
    // their text. An edit that cannot be found is never taken for its own.
    const own =
      edit && (edit.author ? edit.author === actorThreadId : edit.actor === "coordinator");
    if (!edit || !own || changedSince(edit))
      return "This row changed since you last wrote it, or after the message that started this turn arrived. Read it with cp_status_list and includeHidden. If your update still holds, save it again with revision set to the row's updatedAt." as const;
  }
  // Checking a row off keeps its revision, so a matching one cannot show it.
  if (isHiddenUnclosed(row) && close === "reopen")
    return "This row has no record that you closed it, so the user may have checked this row off. Reopen it only in a turn the user started." as const;
  if (row.dismissedAt && isHiddenUnclosed(row) && !finishes(change)) {
    const last = yield* recordedStatusEvent(sql, model, projectId, change.id, "last");
    const [hidden] =
      last?.commandId?.startsWith("status-expire:") && last.occurredAt === row.dismissedAt
        ? [{ expired: 1 }]
        : yield* sql<{ expired: number }>`
      SELECT command_id GLOB 'status-expire:*' AS expired FROM orchestration_events
      WHERE aggregate_kind='project' AND stream_id=${projectId}
        AND event_type='project.status-updated' AND sequence>=${from}
        AND json_extract(payload_json,'$.statusId')=${change.id}
        AND json_extract(payload_json,'$.status.dismissedAt')=${row.dismissedAt}
        -- Later edits keep the mark. Only hiding the row happened at that time.
        AND occurred_at=${row.dismissedAt}
      ORDER BY sequence DESC LIMIT 1`;
    if (!hidden?.expired)
      return "The user checked this row off. Leave it hidden unless they ask for it." as const;
  }
  // An agent's result is not proof its assigned work was accepted. A save that
  // closes the row answers for the agents it links as well as those already there.
  const closing = change.kind === "upsert" && (close === "shipped" || close === "closed");
  const agents = new Set([...(row.agents ?? []), ...((closing && change.agents) || [])]);
  if (
    agents.size &&
    finishes(change) &&
    (change.kind === "remove" || close !== undefined || row.state !== "done")
  ) {
    const open = yield* Effect.forEach(
      agents,
      (agent) => sql<{ open: number }>`
        SELECT q.receipt_state!='verified' AND NOT EXISTS (SELECT 1 FROM manager_phase_receipts r
          WHERE r.request_id=q.request_id AND r.scope_version=q.scope_version
            AND r.revision=q.receipt_revision AND r.state='not-needed') AS open
        FROM manager_phases q WHERE q.project_id=${projectId} AND q.receipt_state IS NOT NULL
          AND (q.manager_id=${agent} OR q.next_worker_id=${agent})
        ORDER BY q.rowid DESC LIMIT 1`,
    );
    if (open.some(([phase]) => phase?.open))
      return "An agent linked to this row has an assignment that is not verified. Record it as verified or not-needed with cp_agent_receipt first, or unlink the agent if this row is other work." as const;
  }
  return undefined;
});

/**
 * Whether this turn may write the row. A turn the user started may write
 * anything its coordinator can. In a turn an agent started, the coordinator
 * still saves routine lines on its own board, while a question or a user
 * action needs the verified result behind it.
 */
export const permitsStatusWrite = Effect.fn("permitsStatusWrite")(function* (
  ...args: Parameters<typeof permitsResultStatusWrite>
) {
  const [sql, model, command] = args;
  const verified = yield* permitsResultStatusWrite(...args).pipe(
    Effect.orElseSucceed(
      () =>
        "Could not read delivery or linked machine evidence. Check connectivity before retrying." as const,
    ),
  );
  const routine = isRoutineCoordinatorWrite(model, command);
  const agentResult = typeof verified === "object";
  if (!routine && !agentResult) return verified;
  if (verified === true) {
    const held = yield* heldStatusAssignment(sql, model, command);
    return held ? Effect.succeed(held) : true;
  }
  // Even a verified result can be older than what the user did to the row.
  const refused = yield* refusesRoutineWrite(sql, model, command);
  if (refused) return refused;
  // A verified result also renews its assignment on the new revision.
  const renews = typeof verified === "object" && !("agentResult" in verified) ? verified : null;
  if (!routine) return renews ?? true;
  const held = yield* heldStatusAssignment(sql, model, command);
  if (!renews) return held ? Effect.succeed(held) : true;
  return renews.pipe(
    Effect.orElseSucceed(() => false as const),
    Effect.map((assignment) => assignment || held),
  );
});

/**
 * The assignment on the row's newest revision, if this write keeps its manager
 * linked. Every routine save by the coordinator carries it, whoever started the
 * turn. That spends no result and earns none: the manager must report after this
 * revision. An edit by anyone else stores a revision without one.
 */
const heldStatusAssignment = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  model: OrchestrationReadModel,
  { projectId, change }: StatusSetCommand,
) {
  const board = model.projects.find((p) => p.id === projectId)?.assistant;
  const row = board?.statuses?.find((s) => s.id === change.id);
  if (!row?.agents?.length || change.kind !== "upsert") return undefined;
  const from = yield* statusWindowStart(sql, projectId);
  const newest = yield* newestRevision(sql, model, projectId, row.id, from);
  if (!newest?.assignment) return undefined;
  const held = decodeStatusAssignment(yield* decodeStoredJson(newest.assignment));
  return carriedStatusAssignment(held, { ...row, agents: change.agents ?? row.agents });
});

// Run inside serialized command processing. Appended results may still be
// waiting behind a different turn, so a message alone cannot identify the actor's task.
const permitsResultStatusWrite = Effect.fn("permitsResultStatusWrite")(function* (
  sql: SqlClient.SqlClient,
  model: OrchestrationReadModel,
  command: Extract<OrchestrationCommand, { type: "project.status.set" }>,
  placements: Effect.Effect<readonly RemoteAgentRecord[], RemoteAgentStoreError>,
  lineage: AgentLineageShape,
  peer: Pick<AgentMachinesShape, "thread" | "shell"> | undefined,
) {
  if (command.remoteActor) return true;
  if (!command.actorThreadId) return false;
  const { actorThreadId, projectId, change } = command;
  const latestStart = (threadId: string, messageId?: string) => sql<{
    messageId: string;
    sequence: number;
  }>`
    SELECT json_extract(payload_json, '$.messageId') AS messageId, sequence
    FROM orchestration_events
    WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
      AND event_type = 'thread.turn-start-requested'
      AND (${messageId ?? null} IS NULL OR json_extract(payload_json,'$.messageId')=${messageId ?? null})
    ORDER BY sequence DESC LIMIT 1
  `;
  const [latestRequest] = yield* latestStart(actorThreadId);
  let adopted = latestRequest;
  const session = model.threads.find((thread) => thread.id === actorThreadId)?.session;
  if (session?.status === "running") {
    if (!session.activeTurnId) return "The running session has no active turn ID.";
    // A queued start cannot change the authority of a running turn in either direction.
    const [root, extra] = yield* sql<{ messageId: string }>`
      SELECT t.pending_message_id AS messageId
      FROM projection_thread_sessions s JOIN projection_turns t
        ON t.thread_id=s.thread_id AND t.turn_id=s.active_turn_id AND t.state='running'
      JOIN projection_thread_messages m ON m.thread_id=t.thread_id
        AND m.message_id=t.pending_message_id AND m.role='user'
      WHERE s.thread_id=${actorThreadId} AND s.status='running' AND s.active_turn_id=${session.activeTurnId}`;
    if (!root || extra) return "The running turn has no unambiguous request.";
    if (latestRequest?.messageId !== root.messageId)
      [adopted] = yield* latestStart(actorThreadId, root.messageId);
    if (!adopted) return "The running turn has no matching start.";
    if (
      latestRequest?.messageId !== root.messageId &&
      (yield* acceptedDirectSteer(sql, actorThreadId, session.activeTurnId, adopted.sequence))
    )
      return true;
  }
  const start = adopted;
  // A freshly created coordinator may seed the board before its first session.
  if (!start) {
    if (session || !model.threads.some((t) => t.id === actorThreadId)) return false;
    const [prior] = yield* sql`SELECT 1 FROM orchestration_events
      WHERE aggregate_kind='thread' AND stream_id=${actorThreadId}
        AND event_type IN ('thread.session-set','thread.message-sent')
      UNION ALL SELECT 1 FROM projection_thread_messages WHERE thread_id=${actorThreadId}
      LIMIT 1`;
    return !prior;
  }
  if (!isAgentPushMessageId(start.messageId)) {
    // A notice is never the user asking, so it cannot bring back a row they may have hidden.
    const needsUser =
      change.kind === "upsert" &&
      change.close === "reopen" &&
      isHiddenUnclosed(
        model.projects
          .find((p) => p.id === projectId)
          ?.assistant?.statuses?.find((s) => s.id === change.id),
      );
    const [permitted] = yield* sql`SELECT 1 FROM orchestration_events request
      JOIN projection_thread_messages m ON m.thread_id=request.stream_id
        AND m.message_id=json_extract(request.payload_json,'$.messageId')
      WHERE request.sequence=${start.sequence}
        AND ((${directMessage(sql)}) OR (${needsUser ? sql`0` : serverNotice(sql)}))`;
    if (permitted && start.messageId.startsWith(recoveryPrefix))
      return yield* permitsHandoffWrite(
        sql,
        model,
        command,
        actorThreadId,
        start.messageId,
        placements,
      );
    return !!permitted;
  }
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
  if (batch.length > 1)
    return "The turn contains multiple results. Reconcile each assignment separately." as const;
  if (worker && batch[0]?.source?.kind === "agent" && batch[0].source.linkedResult) return false;
  if (!worker) {
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) return false;
    if (!peer)
      return "The linked machine reader is unavailable. Verify the link before retrying." as const;
    if (board.archivedAt || board.retiredAt || board.scope === "global") return false;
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
      // The bridge appends the result before clearing its request and refreshing
      // the phase. Only that exact returning request may still occupy the slot.
      (manager.inFlight &&
        (manager.inFlight.messageId !== binding.requestId ||
          manager.inFlight.replyTo !== actorThreadId ||
          manager.inFlight.noResult ||
          manager.inFlight.answeredPeerMessageId)) ||
      manager.queuedSends.length ||
      !["completed", "idle", "running", "starting"].includes(manager.lastPhase) ||
      manager.machineId !== binding.machineId ||
      manager.peerProjectId !== binding.projectId ||
      (manager.peerCreatedAt ?? manager.createdAt) !== binding.peerCreatedAt
    )
      return "The manager placement has changed or has pending work. Review the current assignment and holds." as const;

    // Only the peer can bind a completed turn to the original request. Read it
    // outside SQLite. A manager can also be reporting a queued child result.
    const detail = Option.getOrUndefined(
      yield* peer.thread(manager.machineId, sender, 16).pipe(Effect.timeout("3 seconds")),
    );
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
      return "The original completed request is no longer current on the peer. Check its turn and any newer work." as const;
    const shell = yield* peer
      .shell(manager.machineId, { fresh: true })
      .pipe(Effect.timeout("3 seconds"));
    const workspace = shell.projects.filter((p) => p.id === binding.projectId);
    if (workspace.length !== 1 || workspace[0]?.assistant != null)
      return "Check the linked manager role, completed turn and any outstanding approvals." as const;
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
      return "Check the linked manager role, completed turn and any outstanding approvals." as const;
    const from = request.source.threadId;
    if (!from || (request.source.replyTo && request.source.replyTo !== from)) return false;
    const childId = managerReport(manager, binding.requestId);
    if (!manager.firstMessageAccepted || !manager.firstMessageId)
      return "The report does not match the accepted assignment. Reconcile the original request and child result receipts." as const;
    if (childId) {
      if (
        from !== childId ||
        from === sender ||
        from === actorThreadId ||
        source.replyPath.at(-3) !== sender ||
        source.replyPath.at(-2) !== from ||
        !NodeUtil.isDeepStrictEqual(request.source.replyPath, source.replyPath.slice(0, -1))
      )
        return "The report does not match the accepted assignment. Reconcile the original request and child result receipts." as const;
    } else if (
      (binding.requestId !== manager.firstMessageId &&
        (manager.statusFollowUp?.requestId !== binding.requestId ||
          manager.statusFollowUp.assignment !== manager.firstMessageId ||
          manager.statusFollowUp.coordinator !== actorThreadId ||
          !NodeUtil.isDeepStrictEqual(request.source.replyPath, manager.statusFollowUp.replyPath) ||
          !NodeUtil.isDeepStrictEqual(source.replyPath, [
            ...(manager.statusFollowUp.replyPath ?? [actorThreadId]),
            sender,
          ]))) ||
      from !== actorThreadId ||
      source.replyPath.at(-2) !== actorThreadId
    )
      return "The report does not match the accepted assignment. Reconcile the original request and child result receipts." as const;
    const expected = assignmentOf(manager, actorThreadId, manager.firstMessageId);

    // Recheck the local placement and active single delivery under the write
    // transaction. The exact stamped revision must still be current.
    return Effect.gen(function* () {
      // A retry has its own command receipt. Its original start still owns
      // the batch, including any followers omitted from the retry command.
      const original = yield* resultBatch(sql)({ messageId: message.messageId });
      if (original.length !== 1 || !NodeUtil.isDeepStrictEqual(original[0]?.source, source))
        return false;
      const current = yield* placements;
      const [live, duplicate] = current.filter((r) => r.threadId === sender);
      if (
        !live ||
        duplicate ||
        current.some((r) => r.threadId === actorThreadId) ||
        (!NodeUtil.isDeepStrictEqual(live, manager) &&
          !NodeUtil.isDeepStrictEqual(live, {
            ...manager,
            inFlight: null,
            lastPhase: "completed",
            lastActivityAt: live.lastActivityAt,
            // Set in the same write that sees the turn end.
            ...(live.availableSince ? { availableSince: live.availableSince } : {}),
          }))
      )
        return false;
      if (childId) {
        // managerReport proved the request. Resolve its queued activity to check
        // the recorded placement, including replacement children with the same ID.
        const receipt = live.resultReceipts?.find(
          (push) =>
            `cp-remote-send:${sender}:result:${encodeURIComponent(push)}` === binding.requestId,
        );
        // The unary + finds it by command id, not by reading the thread's activities.
        const [report, other] = yield* sql<{
          push: string;
        }>`SELECT command_id AS push FROM orchestration_events
          WHERE +aggregate_kind='thread' AND stream_id=${actorThreadId} AND sequence<${start.sequence}
          AND command_id=${receipt ?? null}
          AND event_type='thread.activity-appended'
          AND json_extract(payload_json,'$.activity.kind')='agent-results.queued'
          AND json_extract(payload_json,'$.activity.payload.managerThreadId')=${sender}
          AND json_extract(payload_json,'$.activity.payload.agentThreadId')=${childId}`;
        if (!report || other) return false;
        const prior = live.resultPlacements?.[report.push];
        const local = model.threads.find((t) => t.id === childId);
        const [placed, extra] = current.filter((r) => r.threadId === childId);
        if (
          placed
            ? extra ||
              local ||
              !matchesReportingChild(placed, live) ||
              !prior ||
              prior.threadId !== childId ||
              prior.createdAt !== placed.createdAt ||
              prior.machineId !== placed.machineId ||
              prior.peerProjectId !== placed.peerProjectId ||
              prior.peerCreatedAt !== (placed.peerCreatedAt ?? placed.createdAt)
            : prior ||
              !local ||
              local.deletedAt ||
              local.projectId !== projectId ||
              (yield* lineage.creatorOf(childId)) !== sender
        )
          return false;
      }
      const newest = yield* newestRevision(sql, model, projectId, row.id);
      if (!newest) return false;
      const rows = yield* sql<{
        original: string;
        assignment: string | null;
      }>`SELECT json_extract(delivery.payload_json,'$.source') AS original,
        json_extract(revision.metadata_json,'$.statusAssignment') AS assignment
        FROM orchestration_events delivery
        JOIN orchestration_events revision ON revision.sequence=${newest.sequence}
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
          AND (start.command_id=${agentDeliveryStartId(start.messageId)}
            OR (start.command_id=${agentDeliveryRetryId(start.messageId)}
              AND EXISTS (SELECT 1 FROM orchestration_command_receipts initial
                JOIN orchestration_events failure ON failure.aggregate_kind='thread'
                  AND failure.stream_id=a.thread_id
                  AND failure.event_type='thread.activity-appended'
                  AND json_extract(failure.payload_json,'$.activity.kind')='provider.turn.start.failed'
                  AND json_extract(failure.payload_json,'$.activity.payload.requestId')=delivery.command_id
                WHERE initial.command_id=${agentDeliveryStartId(start.messageId)}
                  AND initial.result_sequence<failure.sequence AND failure.sequence<start.sequence)))
          AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts follower
            WHERE follower.result_sequence=start.sequence AND follower.aggregate_id=a.thread_id
              AND follower.status='accepted' AND follower.command_id<>start.command_id)
          AND NOT EXISTS (SELECT 1 FROM orchestration_events stop WHERE stop.aggregate_kind='thread'
            AND stop.stream_id=a.thread_id AND stop.sequence>delivery.sequence
            AND stop.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested'))
          AND s.status='running'
          AND a.deleted_at IS NULL AND a.archived_at IS NULL AND a.settled_at IS NULL
          AND p.project_id=${projectId} AND p.deleted_at IS NULL
          AND json_extract(p.assistant_json,'$.coordinatorThreadId')=a.thread_id
          AND json_extract(p.assistant_json,'$.archivedAt') IS NULL
          AND json_extract(p.assistant_json,'$.retiredAt') IS NULL
          AND json_extract(p.assistant_json,'$.scope') IS NOT 'global'
          AND NOT EXISTS (SELECT 1 FROM projection_threads WHERE thread_id=${sender})
          AND delivery.sequence > revision.sequence`;
      const [match] = rows;
      if (rows.length !== 1 || !match?.assignment) return false;
      // Stored JSON is written by the server; a parse failure is a defect, as before.
      // The verified assignment is returned so a rewrite that keeps the manager
      // linked can carry it to the new revision (see carriedStatusAssignment).
      return NodeUtil.isDeepStrictEqual(yield* decodeStoredJson(match.assignment), expected) &&
        NodeUtil.isDeepStrictEqual(yield* decodeStoredJson(match.original), source)
        ? expected
        : false;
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
  // A turn a restart cut off still reads as completed, but its result says it failed.
  const [cutOff] = yield* sql`SELECT 1 FROM provider_restart_attempts
    WHERE thread_id=${sender} AND thread_created_at=${worker.createdAt}
      AND previous_turn=${worker.latestTurn.turnId}`;
  if (cutOff) return false;
  const [request] = yield* latestStart(sender);
  if (!request || agentPushId(sender, request.messageId) !== start.messageId) return false;
  // A returned turn can predate a scope change even when the board was untouched.
  // Verification belongs to the recorded phase owner, never to a result append.
  const [obsolete] = yield* sql`SELECT 1 FROM manager_phases q WHERE q.project_id=${projectId}
    AND q.request_id=${request.messageId} AND q.manager_id=${sender} AND q.receipt_state IS NOT NULL
    AND (q.stopped IS NOT NULL OR q.hold IS NOT NULL OR EXISTS(
      SELECT 1 FROM manager_phases newer WHERE newer.project_id=q.project_id
        AND newer.assignment_id=q.assignment_id AND newer.scope_version>q.scope_version)
      OR (${change.kind === "remove" || change.statusKind === "done" || change.state === "done" ? 1 : 0}=1
        AND q.receipt_state!='verified')) LIMIT 1`;
  if (obsolete) return false;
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
  const revision = yield* newestRevision(sql, model, projectId, row.id);
  return revision !== undefined && revision.sequence < latest.sequence && AGENT_RESULT;
});
