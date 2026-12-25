/**
 * Logs turns the saved session still calls "running" after the provider went
 * idle. Nothing else can end such a turn: ingestion ignores every later turn
 * end because it names another turn, and the session reaper skips threads with
 * an active turn.
 *
 * LOG ONLY. It writes nothing but its own file, stuck-turns.ndjson in the logs
 * folder, and never changes a session, message, queue or process. "would-close"
 * marks what a future version could close, so real long turns must never get it.
 *
 * @module StuckTurnLog
 */
import { RotatingFileSink } from "@cp/shared/logging";
import { causeErrorTag } from "@cp/shared/observability";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { forkParked } from "../serverActivation.ts";
import { serviceDrain } from "../serviceDrain.ts";
import { AGENT_DELIVERY_START_PREFIX } from "./agentProtocol.ts";
import { ProviderRuntimeIngestionService } from "./Services/ProviderRuntimeIngestion.ts";
import { ThreadBackgroundLivenessService } from "./ThreadBackgroundLiveness.ts";

export const CHECK_INTERVAL_MS = 3 * 60_000;
export const DRAIN_TIMEOUT_MS = 30_000;
/** Checks further apart than this mean the server was frozen or asleep, so the wait proves nothing. */
const MAX_GAP_MS = CHECK_INTERVAL_MS + DRAIN_TIMEOUT_MS + 10_000;
export const COUNTS_INTERVAL_MS = 24 * 60 * 60_000;

/** Every lookup goes through a thread_id key. The thread list is the few live, idle sessions. */
export const readSavedSessions = (sql: SqlClient.SqlClient, threadIds: ReadonlyArray<string>) =>
  sql<{
    threadId: string;
    status: string;
    turnId: string | null;
    provider: string | null;
    updatedAt: string;
    startedAt: string;
    turnEndedAt: string | null;
    startedBy: "message" | "background" | "unknown";
    pendingInput: number;
    pendingStart: number;
    updating: number;
  }>`
    SELECT s.thread_id AS "threadId", s.status, s.active_turn_id AS "turnId",
      s.provider_name AS provider, s.updated_at AS "updatedAt",
      coalesce(turn.requested_at, s.updated_at) AS "startedAt",
      turn.completed_at AS "turnEndedAt",
      CASE WHEN turn.turn_id IS NULL THEN 'unknown'
        WHEN turn.pending_message_id IS NULL THEN 'background' ELSE 'message' END AS "startedBy",
      t.pending_approval_count + t.pending_user_input_count AS "pendingInput",
      EXISTS (SELECT 1 FROM projection_turns p
        WHERE p.thread_id = s.thread_id AND p.turn_id IS NULL AND p.state = 'pending') AS "pendingStart",
      -- An unreadable payload may hide an update, so it counts as one for this thread only.
      CASE WHEN NOT json_valid(r.runtime_payload_json) THEN 1
        ELSE coalesce(json_extract(r.runtime_payload_json, '$.continueAfterServerUpdate'),
          json_extract(r.runtime_payload_json, '$.continueAfterServerUpdatePrepared')) IS NOT NULL
        END AS updating
    FROM projection_thread_sessions s
    JOIN projection_threads t ON t.thread_id = s.thread_id AND t.deleted_at IS NULL
    LEFT JOIN projection_turns turn ON turn.thread_id = s.thread_id AND turn.turn_id = s.active_turn_id
    LEFT JOIN provider_session_runtime r ON r.thread_id = s.thread_id
    WHERE s.thread_id IN ${sql.in(threadIds)}`;

/**
 * Messages Control Plane sent since the turn began that are still held back from the provider.
 * The unary plus keeps SQLite on the time index, so older messages are never read.
 */
export const countWaitingMessages = (sql: SqlClient.SqlClient, threadId: string, since: string) =>
  sql<{ count: number }>`
    SELECT count(*) AS count FROM projection_thread_messages m
    WHERE m.thread_id = ${threadId} AND m.created_at > ${since} AND m.role = 'user'
      AND +m.message_id GLOB 'cp-*'
      AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts c
        WHERE c.command_id = ${AGENT_DELIVERY_START_PREFIX} || m.message_id)`.pipe(
    Effect.map(([row]) => row?.count ?? 0),
  );

/**
 * What a turn's row says once it is no longer the saved running turn. A late end keeps the
 * provider's own end time. A stuck turn gets the time it was stopped or replaced.
 */
export const readTurnEnd = (sql: SqlClient.SqlClient, threadId: string, turnId: string) =>
  sql<{ turnState: string; turnEndedAt: string | null }>`
    SELECT state AS "turnState", completed_at AS "turnEndedAt" FROM projection_turns
    WHERE thread_id = ${threadId} AND turn_id = ${turnId}`.pipe(
    Effect.map(([row]) => row ?? { turnState: "deleted", turnEndedAt: null }),
  );

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const newCounts = (since: number) => ({
  since,
  checks: 0,
  /** Times a stuck Claude turn was put to the guards, so heldBy has something to compare with. */
  judged: 0,
  lines: { held: 0, "would-close": 0, mismatch: 0, cleared: 0, "check-failed": 0 },
  heldBy: {} as Record<string, number>,
});

interface Seen {
  readonly turnId: string;
  firstSeenAt: number;
  state: string;
  verdict?: "held" | "would-close" | "mismatch";
  readonly heldBy: Record<string, number>;
}

export const StuckTurnLogLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const providers = yield* ProviderService;
    const ingestion = yield* ProviderRuntimeIngestionService;
    const liveness = yield* ThreadBackgroundLivenessService;
    const seenByThread = new Map<string, Seen>();
    const { logsDir } = yield* ServerConfig;
    let lastCheckAt = 0;
    let counts = newCounts(yield* Clock.currentTimeMillis);

    let sink: RotatingFileSink | undefined;
    const save = (event: string, fields: Record<string, unknown>) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        const filePath = `${logsDir}/stuck-turns.ndjson`;
        sink ??= new RotatingFileSink({ filePath, maxBytes: 1024 * 1024, maxFiles: 5 });
        sink.write(`${JSON.stringify({ at: iso(now), event, ...fields })}\n`);
      }).pipe(Effect.ignoreCause);
    const report = (event: keyof typeof counts.lines, fields: Record<string, unknown>) => {
      counts.lines[event] += 1;
      // The trace file only keeps log lines written inside a span.
      return Effect.logWarning(`provider.turn.stuck.${event}`, fields).pipe(
        Effect.withSpan(`provider.turn.stuck.${event}`),
        Effect.andThen(save(event, fields)),
      );
    };
    const saveCounts = (now: number, shutdown: boolean) => {
      const { since, ...rest } = counts;
      counts = newCounts(now);
      return save("counts", { since: iso(since), shutdown, ...rest });
    };

    const read = Effect.gen(function* () {
      const live = yield* providers.listSessions();
      const ids = new Set<string>(live.filter((s) => !s.activeTurnId).map((s) => s.threadId));
      for (const id of seenByThread.keys()) ids.add(id);
      const rows = ids.size === 0 ? [] : yield* readSavedSessions(sql, [...ids]);
      return rows.map((row) => {
        const sessions = live.filter((session) => session.threadId === row.threadId);
        const guards = {
          adapterIdle:
            sessions.length === 1 && sessions[0]?.status === "ready" && !sessions[0].activeTurnId,
          noBackgroundWork:
            !sessions.some((session) => session.claudeHasBackgroundWork) &&
            liveness.getThreadBackgroundLiveness(row.threadId) === null,
          noPendingStart: row.pendingStart === 0,
          noPendingInput: row.pendingInput === 0,
          noServerUpdate: row.updating === 0 && serviceDrain()?.draining !== true,
        };
        const stuck =
          row.status === "running" &&
          row.turnId !== null &&
          !sessions.some((session) => session.activeTurnId === row.turnId);
        // Includes the guards, so work that ended between two checks starts the wait again.
        const stamps = sessions.map((s) => [s.providerInstanceId, s.createdAt, s.updatedAt]);
        return { ...row, stuck, guards, state: JSON.stringify([row.updatedAt, stamps, guards]) };
      });
    });

    const check = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const gap = now - lastCheckAt;
      const onTime = gap >= 0 && gap <= MAX_GAP_MS;
      lastCheckAt = now;
      if (Math.abs(now - counts.since) >= COUNTS_INTERVAL_MS) yield* saveCounts(now, false);
      counts.checks += 1;
      let rows = yield* read;
      let drained = true;
      const undecided = rows.some((row) => {
        const seen = seenByThread.get(row.threadId);
        return row.stuck && seen?.turnId === row.turnId && seen.verdict !== "would-close";
      });
      if (undecided) {
        // The turn's end may still be queued. Handle it, then look again before deciding.
        const drain = yield* ingestion.drain.pipe(Effect.timeoutOption(DRAIN_TIMEOUT_MS));
        drained = Option.isSome(drain);
        rows = yield* read;
      }

      for (const [threadId, seen] of seenByThread) {
        const row = rows.find((candidate) => candidate.threadId === threadId);
        if (row?.stuck && row.turnId === seen.turnId) continue;
        const end = seen.verdict ? yield* readTurnEnd(sql, threadId, seen.turnId) : undefined;
        seenByThread.delete(threadId);
        if (!end) continue;
        yield* report("cleared", {
          threadId,
          turnId: seen.turnId,
          verdict: seen.verdict,
          mismatchMs: now - seen.firstSeenAt,
          savedStatus: row?.status ?? "deleted",
          savedTurnId: row?.turnId ?? null,
          savedUpdatedAt: row?.updatedAt ?? null,
          ...end,
          heldBy: seen.heldBy,
        });
      }

      for (const row of rows) {
        if (!row.stuck || row.turnId === null) continue;
        const seen = seenByThread.get(row.threadId);
        if (!seen) {
          const { turnId, state } = row;
          seenByThread.set(row.threadId, { turnId, state, firstSeenAt: now, heldBy: {} });
          continue;
        }
        const claude = row.provider === "claudeAgent";
        const guards = { onTime, drained, unchanged: seen.state === row.state, ...row.guards };
        seen.state = row.state;
        seen.firstSeenAt = Math.min(seen.firstSeenAt, now);
        if (seen.verdict === "would-close") continue;
        const failed = Object.entries(guards).filter(([, held]) => !held);
        if (claude) {
          counts.judged += 1;
          for (const [name] of failed)
            for (const tally of [seen.heldBy, counts.heldBy]) tally[name] = (tally[name] ?? 0) + 1;
        }
        const verdict = !claude ? "mismatch" : failed.length > 0 ? "held" : "would-close";
        if (seen.verdict === verdict) continue;
        const waitingMessages = yield* countWaitingMessages(sql, row.threadId, row.startedAt);
        seen.verdict = verdict;
        yield* report(verdict, {
          threadId: row.threadId,
          turnId: row.turnId,
          provider: row.provider,
          turnAgeMs: Math.max(0, now - Date.parse(row.startedAt)),
          mismatchMs: now - seen.firstSeenAt,
          // Usually null. A time here was saved before the verdict, so it is no late end.
          turnEndedAt: row.turnEndedAt,
          startedBy: row.startedBy,
          waitingMessages,
          ...(claude ? { guards, heldBy: { ...seen.heldBy } } : {}),
        });
      }
    });

    // One small append, so shutdown never waits for a check, the queue or the database.
    yield* Effect.addFinalizer(() =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => saveCounts(now, true)),
    );
    yield* forkParked(
      check.pipe(
        Effect.catchCause((cause) => report("check-failed", { errorTag: causeErrorTag(cause) })),
        Effect.repeat(Schedule.spaced(CHECK_INTERVAL_MS)),
      ),
    );
  }),
);
