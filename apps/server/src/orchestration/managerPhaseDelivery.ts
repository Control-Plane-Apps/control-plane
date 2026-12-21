import type { OrchestrationEvent, ProviderRuntimeEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { agentPushId, MANAGER_PHASE_PREFIX } from "./agentProtocol.ts";

type Request = Extract<OrchestrationEvent, { type: "thread.turn-start-requested" }>;
type Session = Extract<OrchestrationEvent, { type: "thread.session-set" }>;
type Lifecycle = Extract<ProviderRuntimeEvent, { type: "turn.started" | "turn.completed" }>;

// Only the live provider subscriber has the original dispatch object. Never
// reconstruct these bindings from a snapshot, a receipt or a queue sweep.
const dispatched = new WeakSet<Request>();
export function rememberPhaseRequest(request: Request) {
  dispatched.add(request);
}

const requests = new WeakMap<Lifecycle, Request>();
const starts = new WeakMap<Request, Session>();
const completions = new WeakMap<Session, { request: Request; start: Session }>();
const handled = new WeakSet<OrchestrationEvent>();
const seen = new WeakSet<Lifecycle>();

export type PhaseDelivery = Lifecycle | Session;

export function livePhaseDelivery(request: Request, provider: Lifecycle) {
  if (
    !dispatched.has(request) ||
    seen.has(provider) ||
    request.metadata.historyImport ||
    request.aggregateId !== request.payload.threadId ||
    request.payload.threadId !== provider.threadId ||
    !provider.turnId
  )
    return;
  seen.add(provider);
  requests.set(provider, request);
  return provider;
}

// Called inside the append transaction, after projection and before the
// command receipt. A terminal session is usable only by its live subscriber.
export const classifyPhaseDelivery = (
  sql: SqlClient.SqlClient,
  event: OrchestrationEvent,
  source: PhaseDelivery,
) =>
  Effect.gen(function* () {
    if (handled.has(event)) return;
    handled.add(event);
    if (event.aggregateKind !== "thread" || !event.commandId || event.metadata.historyImport)
      return;
    let request: Request;
    let start: Session;
    let terminal: Session | undefined;
    if (source.type === "thread.session-set") {
      const binding = completions.get(source);
      completions.delete(source);
      if (!binding || event.type !== "thread.message-sent") return;
      ({ request, start } = binding);
      terminal = source;
      if (
        event.payload.source?.kind !== "agent" ||
        event.payload.source.threadId !== request.aggregateId ||
        event.payload.threadId !== event.aggregateId ||
        event.payload.messageId !== agentPushId(request.aggregateId, request.payload.messageId) ||
        String(event.commandId) !== String(event.payload.messageId)
      )
        return;
    } else {
      const bound = requests.get(source);
      requests.delete(source);
      if (
        !bound ||
        event.type !== "thread.session-set" ||
        event.aggregateId !== source.threadId ||
        event.payload.threadId !== source.threadId ||
        event.payload.session.threadId !== source.threadId ||
        event.payload.session.providerName !== source.provider ||
        event.payload.session.providerInstanceId !== source.providerInstanceId ||
        !event.commandId.startsWith(`provider:${source.eventId}:thread-session-set:`)
      )
        return;
      const session = event.payload.session;
      if (source.type === "turn.completed") {
        const prior = starts.get(bound);
        starts.delete(bound);
        if (
          prior &&
          prior.payload.session.activeTurnId === source.turnId &&
          prior.payload.session.providerName === source.provider &&
          prior.payload.session.providerInstanceId === source.providerInstanceId &&
          source.payload.state === "completed" &&
          session.status === "ready" &&
          session.activeTurnId === null
        )
          completions.set(event, { request: bound, start: prior });
        return;
      }
      if (
        session.status !== "running" ||
        session.activeTurnId !== source.turnId ||
        starts.has(bound)
      )
        return;
      starts.set(bound, event);
      if (!bound.payload.messageId.startsWith(MANAGER_PHASE_PREFIX)) return;
      request = bound;
      start = event;
    }

    const worker = request.payload.threadId;
    const message = request.payload.messageId;
    const turn = start.payload.session.activeTurnId;
    const completed = terminal !== undefined;
    const end = terminal?.sequence ?? start.sequence;
    if (
      !turn ||
      request.sequence >= start.sequence ||
      (terminal && (start.sequence >= end || end >= event.sequence))
    )
      return;

    // A manager receives its assignment from the coordinator. Only a
    // worker completion can trigger the manager's next approved phase.
    const sender = sql`CASE WHEN q.next_worker_id IS NULL THEN q.coordinator_id ELSE q.manager_id END`;
    const matches = yield* sql<{ id: string }>`
    SELECT q.request_id AS id FROM manager_phases q
    JOIN projection_threads w ON w.thread_id=${worker} AND w.project_id=q.project_id
    JOIN projection_threads owner ON owner.thread_id=q.manager_id AND owner.project_id=q.project_id
    JOIN projection_turns t ON t.thread_id=w.thread_id AND t.pending_message_id=${message}
      AND t.turn_id=${turn} AND t.state=${completed ? "completed" : "running"}
    JOIN projection_thread_messages m ON m.thread_id=w.thread_id AND m.message_id=t.pending_message_id
      AND json_extract(m.source_json,'$.kind')='agent'
      AND json_extract(m.source_json,'$.threadId')=${sender}
      AND json_extract(m.source_json,'$.replyTo')=${sender}
    JOIN orchestration_events r ON r.sequence=${request.sequence} AND r.event_id=${request.eventId}
      AND r.command_id=${request.commandId}
      AND json_extract(r.payload_json,'$.threadId')=w.thread_id
      AND r.aggregate_kind='thread' AND r.stream_id=w.thread_id AND r.event_type='thread.turn-start-requested'
      AND NOT EXISTS (SELECT 1 FROM orchestration_events duplicate
        WHERE duplicate.aggregate_kind='thread' AND duplicate.stream_id=w.thread_id
          AND duplicate.event_type='thread.turn-start-requested' AND duplicate.sequence<>r.sequence
          AND json_extract(duplicate.payload_json,'$.messageId')=t.pending_message_id)
      AND json_extract(r.payload_json,'$.messageId')=t.pending_message_id
      AND json_extract(r.metadata_json,'$.historyImport') IS NULL
    JOIN orchestration_events s ON s.sequence=${start.sequence} AND s.event_id=${start.eventId}
      AND s.aggregate_kind='thread' AND s.stream_id=w.thread_id AND s.event_type='thread.session-set'
      AND s.command_id=${start.commandId} AND json_extract(s.metadata_json,'$.historyImport') IS NULL
      AND json_extract(s.payload_json,'$.session.activeTurnId')=t.turn_id
      AND json_extract(s.payload_json,'$.session.status')='running'
    WHERE q.stopped IS NULL AND q.hold IS NULL AND q.source_json IS NOT NULL
      AND json_extract(q.source_json,'$.threadId')=${sender}
      AND json_extract(q.source_json,'$.replyTo')=${sender}
      AND json_extract(q.source_json,'$.replyPath[#-1]')=${sender}
      AND q.approved_sequence<${end}
      AND ${
        terminal
          ? sql`q.next_worker_id IS NOT NULL AND q.manager_id=${event.aggregateId} AND q.accepted=0
        AND (q.trigger_worker_id IS NOT w.thread_id OR q.trigger_request_id IS NOT t.pending_message_id)
        AND (q.trigger_sequence IS NULL OR q.trigger_sequence<${end})
        AND t.completed_at=${terminal.payload.session.updatedAt}
        AND EXISTS (SELECT 1 FROM orchestration_events e WHERE e.sequence=${end}
          AND e.event_id=${terminal.eventId} AND e.command_id=${terminal.commandId}
          AND e.aggregate_kind='thread' AND e.stream_id=w.thread_id AND e.event_type='thread.session-set'
          AND json_extract(e.metadata_json,'$.historyImport') IS NULL
          AND json_extract(e.payload_json,'$.session.status')='ready'
          AND json_extract(e.payload_json,'$.session.updatedAt')=t.completed_at)
        AND (json_array_length(q.results_json)=0 OR EXISTS (SELECT 1 FROM json_each(q.results_json) j
          WHERE json_extract(j.value,'$.push')=${event.commandId}))`
          : sql`COALESCE(q.next_worker_id,q.manager_id)=w.thread_id AND q.request_id=t.pending_message_id AND q.accepted=1
          AND json_extract(m.source_json,'$.requiredModel') IS json_extract(q.scope_json,'$.requestedModel')
          AND q.attempt_sequence=r.sequence AND q.attempt>0 AND q.adopted_sequence IS NULL AND q.adopted_at IS NULL`
      }
      AND (SELECT count(*) FROM projection_turns x WHERE x.thread_id=w.thread_id
        AND (x.pending_message_id=t.pending_message_id OR x.turn_id=t.turn_id))=1
      AND EXISTS (SELECT 1 FROM orchestration_events manager WHERE manager.aggregate_kind='thread'
        AND manager.stream_id=q.manager_id AND manager.event_type='thread.created'
        AND json_extract(manager.metadata_json,'$.historyImport') IS NULL
        AND json_extract(manager.payload_json,'$.projectId')=q.project_id
        AND json_extract(manager.payload_json,'$.createdByThreadId')=q.coordinator_id
        AND manager.sequence=(SELECT max(e.sequence) FROM orchestration_events e
          WHERE e.aggregate_kind='thread' AND e.stream_id=q.manager_id
          AND e.event_type IN ('thread.created','thread.history-restored','thread.deleted')))
      AND EXISTS (SELECT 1 FROM orchestration_events c WHERE c.aggregate_kind='thread'
        AND c.stream_id=w.thread_id AND c.event_type='thread.created'
        AND c.sequence<=q.approved_sequence AND c.sequence<r.sequence
        AND json_extract(c.metadata_json,'$.historyImport') IS NULL
        AND json_extract(c.payload_json,'$.projectId')=q.project_id
        AND json_extract(c.payload_json,'$.createdByThreadId')=${sender}
        AND NOT EXISTS (SELECT 1 FROM orchestration_events newer WHERE newer.aggregate_kind='thread'
          AND newer.stream_id IN (w.thread_id,q.manager_id) AND newer.sequence>c.sequence
          AND newer.event_type IN ('thread.created','thread.history-restored','thread.deleted')))
      AND NOT EXISTS (SELECT 1 FROM orchestration_events x WHERE x.aggregate_kind='thread'
        AND x.stream_id=w.thread_id AND x.sequence>r.sequence AND x.sequence NOT IN (s.sequence,${end})
        AND (x.event_type IN ('thread.turn-start-requested','thread.turn-interrupt-requested','thread.session-stop-requested')
          OR (x.event_type='thread.session-set' AND (x.sequence>s.sequence
            OR json_extract(x.payload_json,'$.session.status')='running'))))
    LIMIT 2`;
    if (matches.length !== 1) return;
    const stamped =
      yield* sql`UPDATE orchestration_events SET metadata_json=json_set(metadata_json,'$.delivery','original')
    WHERE sequence=${event.sequence} AND event_id=${event.eventId} AND aggregate_kind='thread'
      AND stream_id=${event.aggregateId} AND command_id=${event.commandId} AND event_type=${event.type}
      AND json_extract(payload_json,'$.threadId')=stream_id
      AND ${
        terminal
          ? sql`json_extract(payload_json,'$.source.threadId')=${worker}
          AND json_extract(payload_json,'$.source.kind')='agent'
          AND json_extract(payload_json,'$.messageId')=command_id`
          : sql`json_extract(payload_json,'$.session.updatedAt')=${start.payload.session.updatedAt}`
      }
      AND sequence=(SELECT max(sequence) FROM orchestration_events)
      AND json_type(metadata_json,'$.delivery') IS NULL AND json_type(metadata_json,'$.historyImport') IS NULL
      AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts WHERE command_id=${event.commandId})
      AND NOT EXISTS (SELECT 1 FROM orchestration_events prior WHERE prior.command_id=${event.commandId}
        AND prior.event_type=${event.type} AND prior.sequence<${event.sequence})
    RETURNING sequence`;
    return stamped.length === 1 ? matches[0]?.id : undefined;
  });
