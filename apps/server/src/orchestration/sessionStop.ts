import type { OrchestrationThreadShell } from "@cp/contracts";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Why the session joined as `session` is stopped, from the recorded events.
 * The idle reaper stops a session without a request, while a Stop always
 * records `thread.session-stop-requested`. Settling also requests one, but
 * the settled state carries that meaning on its own. Retention keeps both the
 * latest turn start and every Stop, so this never depends on timing. A Stop
 * counts before the session shows it, so nothing starts in between. An
 * interrupted turn leaves the session up, so it counts once the session is
 * down: falling asleep must not turn a user's interrupt into permission to
 * resume. Null means the session is up, or nothing recorded proves a reason.
 */
export const sessionStopReason = (sql: SqlClient.SqlClient, session: "sessions" | "s" | "ws") => {
  const alias = sql.literal(session);
  return sql`CASE WHEN ${alias}.thread_id IS NOT NULL THEN (
    SELECT CASE
      WHEN EXISTS (SELECT 1 FROM orchestration_events halt
        WHERE halt.aggregate_kind='thread' AND halt.stream_id=${alias}.thread_id
          AND (halt.event_type='thread.session-stop-requested'
            OR (halt.event_type='thread.turn-interrupt-requested' AND ${alias}.status='stopped'))
          AND halt.sequence>COALESCE(started.sequence,0)
          AND (halt.command_id GLOB 'session-stop-for-settle:*') IS NOT 1) THEN 'requested'
      WHEN ${alias}.status='stopped' AND started.sequence IS NOT NULL THEN 'idle' END
    FROM (SELECT MAX(sequence) AS sequence FROM orchestration_events
      WHERE aggregate_kind='thread' AND stream_id=${alias}.thread_id
        AND event_type='thread.turn-start-requested') started) END`;
};

type SessionView = Pick<OrchestrationThreadShell, "session" | "sessionStop">;

/** The session was put to sleep while idle. Its next message starts it again. */
export const isAsleep = (thread: SessionView) =>
  thread.session?.status === "stopped" && thread.sessionStop === "idle";

/** Nothing is running and a message can start the next turn. */
export const isResting = (thread: SessionView) =>
  !thread.session || thread.session.status === "ready" || isAsleep(thread);

/** Whether a session that is down was stopped, or cannot be told apart from one that sleeps. */
export const sessionDown = (thread: SessionView): "stopped" | "unknown" | null => {
  if (thread.sessionStop === "requested") return "stopped";
  return thread.session?.status === "stopped" && thread.sessionStop !== "idle" ? "unknown" : null;
};

/**
 * What keeps an owner from starting new work: a Stop, or a stopped session
 * whose reason is not known because its machine predates `sessionStop`.
 */
export const sessionHalt = (
  thread: SessionView & Pick<OrchestrationThreadShell, "latestTurn">,
): "stopped" | "unknown" | null =>
  thread.session?.status === "interrupted" || thread.latestTurn?.state === "interrupted"
    ? "stopped"
    : sessionDown(thread);

/** `machine` is null for an agent on this server. */
export const haltDetail = (halt: "stopped" | "unknown", title: string, machine: string | null) => {
  const where = machine ? ` on ${machine}` : "";
  return halt === "stopped"
    ? `"${title}" was stopped. Ask the user to open it${where} and send it a message to restart it.`
    : `Control Plane cannot tell whether "${title}" is asleep or was stopped. ${machine ? `Update Control Plane on ${machine}, or ask` : "Ask"} the user to open it${where} and send it a message.`;
};
