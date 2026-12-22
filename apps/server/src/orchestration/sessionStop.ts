import type { OrchestrationThreadShell } from "@cp/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Why the session joined as `session` is not running, from the recorded events.
 * The idle reaper stops a session without a request, while a Stop always
 * records `thread.session-stop-requested`. Settling also requests one, but
 * the settled state carries that meaning on its own. Retention keeps both the
 * latest turn start and every Stop, so this never depends on timing. A Stop
 * counts before the session shows it, so nothing starts in between. An
 * interrupt counts the same until the next turn starts. Moving an agent to
 * another machine stops its session too, and is no one's Stop. A provider that
 * crashed or aborted its turn leaves no request either, so it reads as idle.
 * Null means the session is running, or nothing recorded proves a reason.
 *
 * A Project move stores each event inside `thread.history-restored`. Those are
 * read only past the latest event of the plain kind, so a moved thread costs
 * nothing extra once it has run a turn here.
 */
export const sessionStopReason = (sql: SqlClient.SqlClient, session: "sessions" | "s" | "ws") => {
  const alias = sql.literal(session);
  return sql`CASE WHEN ${alias}.thread_id IS NOT NULL THEN (
    SELECT CASE
      WHEN EXISTS (SELECT 1 FROM orchestration_events halt
        WHERE halt.aggregate_kind='thread' AND halt.stream_id=${alias}.thread_id
          AND halt.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested')
          AND halt.sequence>COALESCE(started.sequence,0)
          AND (halt.command_id GLOB 'session-stop-for-settle:*'
            OR halt.command_id GLOB 'cp-handoff-stop:*') IS NOT 1)
        OR EXISTS (SELECT 1 FROM orchestration_events halt
        WHERE halt.aggregate_kind='thread' AND halt.stream_id=${alias}.thread_id
          AND halt.event_type='thread.history-restored'
          AND halt.sequence>COALESCE(started.sequence,0)
          AND json_extract(halt.payload_json,'$.event.type')
            IN ('thread.session-stop-requested','thread.turn-interrupt-requested')
          AND (json_extract(halt.payload_json,'$.event.commandId') GLOB 'session-stop-for-settle:*'
            OR json_extract(halt.payload_json,'$.event.commandId') GLOB 'cp-handoff-stop:*') IS NOT 1)
        THEN 'requested'
      WHEN ${alias}.status NOT IN ('starting','running') AND started.sequence IS NOT NULL THEN 'idle' END
    FROM (SELECT COALESCE((SELECT moved.sequence FROM orchestration_events moved
        WHERE moved.aggregate_kind='thread' AND moved.stream_id=${alias}.thread_id
          AND moved.event_type='thread.history-restored' AND moved.sequence>COALESCE(plain.sequence,0)
          AND json_extract(moved.payload_json,'$.event.type')='thread.turn-start-requested'
        ORDER BY moved.sequence DESC LIMIT 1), plain.sequence) AS sequence
      FROM (SELECT MAX(sequence) AS sequence FROM orchestration_events
        WHERE aggregate_kind='thread' AND stream_id=${alias}.thread_id
          AND event_type='thread.turn-start-requested') plain) started) END`;
};

type SessionView = Pick<OrchestrationThreadShell, "session" | "sessionStop" | "latestTurn"> &
  Partial<Pick<OrchestrationThreadShell, "settledAt">>;

/** The session was put to sleep while idle. Its next message starts it again. */
export const isAsleep = (thread: Pick<SessionView, "session" | "sessionStop">) =>
  thread.session?.status === "stopped" && thread.sessionStop === "idle";

/** Nothing is running and a message can start the next turn. */
export const isResting = (thread: Pick<SessionView, "session" | "sessionStop">) =>
  !thread.session || thread.session.status === "ready" || isAsleep(thread);

/** The latest turn was cut off, whether by the user or by a provider that crashed. */
const cutOff = (thread: SessionView) =>
  thread.session?.status === "interrupted" || thread.latestTurn?.state === "interrupted";

/**
 * What keeps an agent from starting new work: a Stop, or a session that is down
 * for an unknown reason because its machine predates `sessionStop`. Only the
 * recorded request proves a Stop, never the turn's state. Settling takes the
 * session down itself, so a settled agent's reason is never unknown.
 */
export const sessionHalt = (thread: SessionView): "stopped" | "unknown" | null => {
  if (thread.sessionStop) return thread.sessionStop === "requested" ? "stopped" : null;
  if (thread.settledAt != null) return null;
  return thread.session?.status === "stopped" || cutOff(thread) ? "unknown" : null;
};

/**
 * The turn that ended without a Stop because its provider went down. A new
 * message wakes the agent. One queued before the crash never does on its own.
 */
export const crashedTurn = (thread: SessionView) =>
  thread.sessionStop === "idle" && thread.latestTurn?.state === "interrupted"
    ? thread.latestTurn.turnId
    : null;

/** `machine` is null for an agent on this server. */
export const haltDetail = (halt: "stopped" | "unknown", title: string, machine: string | null) => {
  const where = machine ? ` on ${machine}` : "";
  return halt === "stopped"
    ? `"${title}" was stopped. Ask the user to open it${where} and send it a message to restart it.`
    : `Control Plane cannot tell whether "${title}" is asleep or was stopped. ${machine ? `Update Control Plane on ${machine}, or ask` : "Ask"} the user to open it${where} and send it a message.`;
};

/**
 * Why no agent may start a turn in this thread right now. The machine that runs
 * the thread checks this as it admits the start, so a Stop or approval that
 * lands after the sender looked still counts. `automatic` marks a result, which
 * never reopens a settled agent either. The coordinator's own thread is exempt.
 */
export const agentStartBlock = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  automatic: boolean,
) {
  const [row] = yield* sql<{ title: string; reason: "stopped" | "waiting" | "settled" | null }>`
    SELECT t.title, CASE
      WHEN json_extract(p.assistant_json,'$.coordinatorThreadId') IS t.thread_id THEN NULL
      WHEN ${sessionStopReason(sql, "s")}='requested' THEN 'stopped'
      WHEN t.pending_approval_count>0 OR t.pending_user_input_count>0 THEN 'waiting'
      WHEN t.settled_at IS NOT NULL AND ${automatic ? 1 : 0}=1 THEN 'settled' END AS reason
    FROM projection_threads t
    LEFT JOIN projection_projects p ON p.project_id=t.project_id
    LEFT JOIN projection_thread_sessions s ON s.thread_id=t.thread_id
    WHERE t.thread_id=${threadId}`;
  if (!row?.reason) return null;
  const { reason, title } = row;
  return {
    reason,
    detail:
      (reason === "stopped"
        ? haltDetail("stopped", title, null)
        : reason === "waiting"
          ? `"${title}" awaits approval or user input. Ask the user to answer it, then send this again.`
          : `"${title}" was settled, so a result cannot reopen it.`) + " Nothing was sent.",
  };
});

/**
 * For an agent whose provider crashed during its latest turn, the messages that
 * arrived after the crash. Only those may start it again. Null for any other
 * agent and for the coordinator. Retention leaves a thread with a waiting
 * message alone, so without a recorded crash nothing older is waiting.
 */
export const messagesSinceCrash = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  const [crash] = yield* sql<{ sequence: number }>`
    SELECT COALESCE(
      (SELECT MIN(down.sequence) FROM orchestration_events down
        WHERE down.aggregate_kind='thread' AND down.stream_id=t.thread_id
          AND down.event_type='thread.session-set'
          AND down.sequence>COALESCE((SELECT MAX(sequence) FROM orchestration_events
            WHERE aggregate_kind='thread' AND stream_id=t.thread_id
              AND event_type='thread.turn-start-requested'),0)
          AND json_extract(down.payload_json,'$.session.status') IN ('stopped','interrupted')),
      (SELECT MAX(sequence) FROM orchestration_events
        WHERE aggregate_kind='thread' AND stream_id=t.thread_id
          AND event_type='thread.history-restored'),
      0) AS sequence
    FROM projection_threads t
    JOIN projection_turns turn ON turn.thread_id=t.thread_id AND turn.turn_id=t.latest_turn_id
    LEFT JOIN projection_projects p ON p.project_id=t.project_id
    WHERE t.thread_id=${threadId} AND turn.state='interrupted'
      AND json_extract(p.assistant_json,'$.coordinatorThreadId') IS NOT t.thread_id`;
  if (!crash) return null;
  const rows = yield* sql<{ id: string }>`
    SELECT json_extract(payload_json,'$.messageId') AS id FROM orchestration_events
    WHERE aggregate_kind='thread' AND stream_id=${threadId}
      AND event_type='thread.message-sent' AND sequence>${crash.sequence}`;
  return new Set(rows.map((row) => row.id));
});
