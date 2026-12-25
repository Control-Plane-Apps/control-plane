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
 * A Project move stores each event inside `thread.history-restored`. Only the
 * latest one that starts or stops work counts, and only past the latest plain
 * turn start. The GLOB skips the other events without parsing their JSON, since
 * every snapshot reads this until the moved thread runs a turn here.
 */
export const sessionStopReason = (sql: SqlClient.SqlClient, session: "sessions" | "s" | "ws") => {
  const alias = sql.literal(session);
  return sql`CASE WHEN ${alias}.thread_id IS NOT NULL THEN (
    WITH plain AS MATERIALIZED (SELECT MAX(sequence) AS sequence FROM orchestration_events
      WHERE aggregate_kind='thread' AND stream_id=${alias}.thread_id
        AND event_type='thread.turn-start-requested'),
    moved AS MATERIALIZED (SELECT event.sequence,
        json_extract(event.payload_json,'$.event.type')='thread.turn-start-requested' AS started
      FROM orchestration_events event
      WHERE event.aggregate_kind='thread' AND event.stream_id=${alias}.thread_id
        AND event.event_type='thread.history-restored'
        AND event.sequence>COALESCE((SELECT sequence FROM plain),0)
        AND event.payload_json GLOB '*-requested"*'
        AND json_extract(event.payload_json,'$.event.type') IN ('thread.turn-start-requested',
          'thread.session-stop-requested','thread.turn-interrupt-requested')
        AND (json_extract(event.payload_json,'$.event.commandId') GLOB 'session-stop-for-settle:*'
          OR json_extract(event.payload_json,'$.event.commandId') GLOB 'cp-handoff-stop:*') IS NOT 1
      ORDER BY event.sequence DESC LIMIT 1)
    SELECT CASE
      WHEN (SELECT started FROM moved)=0
        OR EXISTS (SELECT 1 FROM orchestration_events halt
        WHERE halt.aggregate_kind='thread' AND halt.stream_id=${alias}.thread_id
          AND halt.event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested')
          AND halt.sequence>COALESCE((SELECT sequence FROM moved),(SELECT sequence FROM plain),0)
          AND (halt.command_id GLOB 'session-stop-for-settle:*'
            OR halt.command_id GLOB 'cp-handoff-stop:*') IS NOT 1)
        THEN 'requested'
      WHEN ${alias}.status NOT IN ('starting','running')
        AND COALESCE((SELECT started FROM moved),(SELECT sequence FROM plain)) IS NOT NULL
        THEN 'idle' END) END`;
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
 * never reopens a settled agent either. The coordinator's own thread is exempt,
 * except from a delivery report (`report`): Control Plane's own word on an
 * earlier message never restarts what the user stopped.
 */
export const agentStartBlock = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  automatic: boolean,
  report = false,
) {
  const [row] = yield* sql<{ title: string; reason: "stopped" | "waiting" | "settled" | null }>`
    SELECT t.title, CASE
      WHEN ${report ? 1 : 0}=1 AND ${sessionStopReason(sql, "s")}='requested' THEN 'stopped'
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
