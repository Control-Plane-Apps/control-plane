import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as NodeUtil from "node:util";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  isProjectInAssistantReach,
  isThreadAlert,
  type OrchestrationEvent,
  type QuietActivity,
  ProjectStatus,
  type AssistantStatusBoard,
  type ThreadId,
  type TurnId,
} from "@cp/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { expandQuietPayload } from "../quietThreads/codec.ts";
import {
  cleanupUndone,
  packPageSize,
  packQuietPage,
  reclaimQuietPages,
} from "../quietThreads/compact.ts";
import { QuietStore } from "../quietThreads/store.ts";
import { QuietThreadEngine } from "../quietThreads/engine.ts";
import {
  projectAgents,
  readPlacements,
  reconcileWork,
  type Watch,
} from "../quietThreads/coordinatorPulse.ts";
import {
  investigationEvidence,
  type InvestigationPhase,
  NUDGE_INTERVAL_MS,
  nudgeDue,
} from "../quietThreads/coordinatorNudge.ts";
import { shownQuestion } from "./answerMarks.ts";
import { currentHandoffs } from "./handoffRecovery.ts";
import { AgentCompletionReactor } from "./AgentCompletionReactor.ts";
import {
  dueAssignments,
  interruptedCandidate,
  reconcileAssignments,
} from "../quietThreads/assignmentRecovery.ts";
import { makeAgentPushQueries } from "./agentPushes.ts";
import { RemoteAgentStore, type RemoteAgentRecord } from "../agentMachines/RemoteAgentStore.ts";
import {
  OrchestrationEngineService,
  recoverInterruptedAssignment,
} from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { AssistantNeedsYou } from "../reach/AssistantNeedsYou.ts";
import { Reach } from "../reach/Reach.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import {
  answerReceipts,
  assistantBoards,
  automaticStatusId,
  quietStatus,
  statusQuestions,
} from "./quietStatus.ts";

// Each source advances independently. In particular, activity publications
// advance the event sequence without changing the work or receipt revision.
const pageSize = 32;
// These pages hold complete coordinator states, a few hundred kilobytes each.
const statePageSize = 4;
function recoverPages<Row extends { sequence: number }, E>(
  store: QuietStore,
  thread: string,
  source: "thread" | "restored" | "revisions" | "project" | "packed",
  size: number,
  read: (through: number, before: number) => Effect.Effect<readonly Row[], E>,
  write: (rows: readonly Row[]) => void,
) {
  return Effect.gen(function* () {
    for (;;) {
      const { through, head, before } = store.cursor(thread, source);
      const rows = yield* read(through, before);
      if (!rows.length && head === through) return;
      const newest = Math.max(head, rows[0]?.sequence ?? -1);
      store.transaction(() => {
        write(rows);
        if (rows.length < size)
          store.checkpoint(thread, source, newest, newest, Number.MAX_SAFE_INTEGER);
        else store.checkpoint(thread, source, through, newest, rows[rows.length - 1]!.sequence);
      });
      yield* Effect.yieldNow;
      // Probe above the completed range as well. A restart can bring newer
      // records while a previous range still has pages left to recover.
    }
  });
}

// Null means the row is damaged.
function storedQuietState(payload: string) {
  try {
    const event = expandQuietPayload(JSON.parse(payload)) as {
      quietThread?: { activity?: unknown; answerReceipts?: unknown };
    } | null;
    return event && (event.quietThread ?? {});
  } catch {
    return null;
  }
}

// Pack full copies left by older versions, then shrink the file. The cursor
// skips finished history on the next start. A thread that is moving or fails
// waits for a later round without holding up the others.
export const cleanQuietStorage = Effect.fn("cleanQuietStorage")(function* (
  sql: SqlClient.SqlClient,
  store: QuietStore,
) {
  const failed = new Set<string>();
  // Report a repeating failure once. False asks for another round.
  const attempt = <E>(step: string, work: Effect.Effect<boolean, E>) =>
    work.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        if (failed.has(step)) return Effect.succeed(false);
        failed.add(step);
        return Effect.logWarning("Quiet cleanup failed, retrying", step, cause).pipe(
          Effect.as(false),
        );
      }),
    );
  let threads: string[] = [];
  let listed = false;
  const checked = new Set<string>();
  for (;;) {
    listed ||= yield* attempt(
      "list",
      sql<{ thread_id: string }>`SELECT thread_id FROM projection_threads
        WHERE quiet_thread_json IS NOT NULL`.pipe(
        Effect.map((rows) => {
          threads = rows.map((row) => row.thread_id);
          return true;
        }),
      ),
    );
    const waiting: string[] = [];
    for (const thread of threads) {
      const done = yield* attempt(
        thread,
        Effect.gen(function* () {
          if (!checked.has(thread)) {
            if (yield* cleanupUndone(sql, thread, store.cursor(thread, "packed")))
              store.checkpoint(thread, "packed", -1, -1, Number.MAX_SAFE_INTEGER);
            checked.add(thread);
          }
          yield* recoverPages(
            store,
            thread,
            "packed",
            packPageSize,
            (through, before) => packQuietPage(sql, thread, through, before),
            () => {},
          );
          return true;
        }).pipe(Effect.catchTag("QuietCleanupDeferred", () => Effect.succeed(false))),
      );
      if (!done) waiting.push(thread);
    }
    const shrunk = yield* attempt("shrink", reclaimQuietPages(sql).pipe(Effect.as(true)));
    if (listed && shrunk && !waiting.length) return;
    threads = waiting;
    yield* Effect.sleep("1 minute");
  }
});

export const recoverQuietEvidence = Effect.fn("recoverQuietEvidence")(function* (
  sql: SqlClient.SqlClient,
  store: QuietStore,
  thread: string,
  project: string,
) {
  let lastActivity: string | null = null;
  let lastAnswers: string | null = null;
  // One bad event must not stop a coordinator from recovering.
  const damaged: number[] = [];
  // Read each type through its own index range. Imported history wraps the
  // original event, and an earlier ownership of this thread stays excluded.
  for (const [source, type] of [
    ["thread", "thread.meta-updated"],
    ["restored", "thread.history-restored"],
  ] as const)
    yield* recoverPages(
      store,
      thread,
      source,
      statePageSize,
      (through, before) =>
        sql<{ sequence: number; payload: string | null }>`
      SELECT sequence, CASE WHEN event_type='thread.meta-updated' OR NOT json_valid(payload_json) THEN payload_json
        WHEN json_extract(payload_json,'$.event.type')='thread.meta-updated'
        THEN json_extract(payload_json,'$.event.payload') END AS payload
      FROM orchestration_events
      WHERE aggregate_kind='thread' AND stream_id=${thread} AND event_type=${type}
        AND sequence > max(${through},(SELECT coalesce(max(sequence),0) FROM orchestration_events
          WHERE aggregate_kind='thread' AND stream_id=${thread} AND event_type='thread.deleted'
            AND substr(command_id,1,19)='cp-project-cleanup:')) AND sequence < ${before}
      ORDER BY sequence DESC LIMIT ${statePageSize}`,
      (rows) => {
        for (const { sequence, payload } of rows) {
          if (payload === null) continue;
          const state = storedQuietState(payload);
          if (!state) {
            damaged.push(sequence);
            continue;
          }
          const answers = state.answerReceipts ? encodeJson(state.answerReceipts) : null;
          const activity = state.activity ? encodeJson(state.activity) : null;
          if (answers && answers !== lastAnswers) {
            store.recoverAnswers(thread, answers);
            lastAnswers = answers;
          }
          if (activity && activity !== lastActivity) {
            store.recoverActivity(thread, activity);
            lastActivity = activity;
          }
        }
      },
    );
  if (damaged.length) yield* Effect.logWarning("Quiet recovery skipped damaged events", damaged);
  yield* recoverPages(
    store,
    thread,
    "revisions",
    pageSize,
    (through, before) => Effect.sync(() => store.revisionPage(thread, through, before, pageSize)),
    (rows) => {
      for (const row of rows) if (row.answers) store.recoverAnswers(thread, row.answers);
    },
  );
  // Limit the source before joining. Even a long run of events without
  // answers must pause between pages. Never cross coordinator ownership.
  yield* recoverPages(
    store,
    thread,
    "project",
    pageSize,
    (through, before) =>
      sql<{ sequence: number; status: string | null; deliveries: string }>`
    WITH page AS MATERIALIZED (
      SELECT sequence,json_extract(payload_json,'$.status') AS status
      FROM orchestration_events
      WHERE aggregate_kind='project' AND stream_id=${project} AND event_type='project.status-updated'
        AND sequence > ${through} AND sequence < ${before}
      ORDER BY sequence DESC LIMIT ${pageSize}
    )
    SELECT page.sequence, CASE WHEN count(m.message_id)>0 THEN page.status END AS status,
      json_group_object(m.message_id,t.state) FILTER (WHERE m.message_id IS NOT NULL) AS deliveries
    FROM page LEFT JOIN json_each(coalesce(json_extract(page.status,'$.questions'),
      json_array(json_extract(page.status,'$.decision')))) q
    LEFT JOIN projection_thread_messages m
      ON m.message_id=json_extract(q.value,'$.answerMessageId')
      AND m.thread_id=${thread} AND m.role='user'
    LEFT JOIN projection_turns t ON t.thread_id=m.thread_id AND t.turn_id=m.turn_id
    GROUP BY page.sequence ORDER BY page.sequence DESC`,
    (rows) => {
      const statuses: ProjectStatus[] = [];
      const delivery = new Map<string, string>();
      for (const row of rows.toReversed()) {
        if (!row.status) continue;
        const status = Option.getOrUndefined(decodeStatus(row.status));
        if (!status) continue;
        const owned = decodeDeliveries(row.deliveries);
        const questions = statusQuestions(status).filter((q) => {
          const id = q.answerMessageId;
          if (!id || !Object.hasOwn(owned, id)) return false;
          if (owned[id]) delivery.set(id, owned[id]);
          return true;
        });
        statuses.push({ ...status, questions });
      }
      for (const answer of answerReceipts(project, thread, [], statuses, delivery, []).toReversed())
        store.recoverDecision(thread, answer);
    },
  );
});

const decodeDeliveries = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
);
const decodeStatus = Schema.decodeUnknownOption(Schema.fromJsonString(ProjectStatus));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodePlan = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      plan: Schema.Array(Schema.Struct({ step: Schema.String, status: Schema.String })),
    }),
  ),
);

function relevant(event: OrchestrationEvent) {
  switch (event.type) {
    case "project.status-updated":
    case "project.meta-updated":
    case "project.created":
    case "project.deleted":
    case "thread.turn-interrupt-requested":
    case "thread.turn-diff-completed":
    case "thread.session-set":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.pull-request-linked":
    case "thread.pull-request-unlinked":
    case "thread.pull-request-synced":
      return true;
    case "thread.message-sent":
      return event.payload.role === "user";
    case "thread.activity-appended":
      return [
        "provider.turn.start.failed",
        "status.answer-held",
        "status.answer-retried",
        "agent-send.dropped",
        "provider.user-steer.accepted",
        // Coordinator agents' progress, input requests and their resolution.
        "turn.plan.updated",
        "approval.requested",
        "approval.resolved",
        "user-input.requested",
        "user-input.resolved",
      ].includes(event.payload.activity.kind);
    case "thread.meta-updated":
      return !!event.payload.quietThread;
    default:
      return false;
  }
}

export const QuietThreadReactor = Context.Reference<Effect.Effect<void, never, Scope.Scope>>(
  "t3/orchestration/QuietThreadReactor",
  { defaultValue: () => Effect.void },
);
export const layer = Layer.effect(
  QuietThreadReactor,
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig;
    const settings = yield* ServerSettingsService;
    const commands = yield* OrchestrationEngineService;
    const snapshots = yield* ProjectionSnapshotQuery;
    const sql = yield* SqlClient.SqlClient;
    const needsYou = yield* AssistantNeedsYou;
    const reach = yield* Reach;
    const environment = yield* ServerEnvironment;
    const nudge = yield* makeQuietChecks;
    const remoteAgents = Option.getOrUndefined(yield* Effect.serviceOption(RemoteAgentStore));
    return Effect.gen(function* () {
      const db = yield* Effect.acquireRelease(
        Effect.sync(
          () => new NodeSqlite.DatabaseSync(dbPath === ":memory:" ? dbPath : dbPath + ".quiet"),
        ),
        (connection) => Effect.sync(() => connection.close()),
      );
      const clock = yield* Clock.Clock;
      const now = () => clock.currentTimeMillisUnsafe();
      const store = new QuietStore(db);
      const engine = new QuietThreadEngine(store, now);
      yield* Effect.forkScoped(
        cleanQuietStorage(sql, store).pipe(
          Effect.catchCause((cause) => Effect.logWarning("Quiet cleanup failed", cause)),
        ),
      );
      const recovered = new Set<string>();
      const queue = yield* Queue.unbounded<OrchestrationEvent | "refresh" | "deadline">();
      yield* Effect.forkScoped(
        commands.streamDomainEvents.pipe(
          Stream.filter(relevant),
          Stream.runForEach((event) => Queue.offer(queue, event)),
        ),
        { startImmediately: true },
      );
      yield* Effect.forkScoped(
        settings.streamChanges.pipe(Stream.runForEach(() => Queue.offer(queue, "refresh"))),
      );
      const self = yield* environment.getDescriptor;
      let linked: AssistantStatusBoard[] = [];
      let validated = new Set<string>();
      let assistantActive = false;
      let linkedGeneration = 0;
      // Network reads must never stall a local hold or a settings revocation.
      const refreshLinked = Effect.gen(function* () {
        if (!assistantActive) return;
        const generation = ++linkedGeneration;
        const machines = yield* reach.machines;
        const result = machines.length ? yield* needsYou.read.pipe(Effect.option) : Option.none();
        const next = Option.isSome(result)
          ? assistantBoards(result.value).filter((b) => b.environmentId !== self.environmentId)
          : [];
        if (generation !== linkedGeneration || !assistantActive) return;
        const online = new Set<string>();
        if (Option.isSome(result) && result.value.boards) {
          for (const machine of result.value.machines)
            if (machine.state === "online" && machine.environmentId !== self.environmentId)
              online.add(machine.environmentId);
          for (const board of result.value.boards)
            if (board.stale) online.delete(board.environmentId);
        }
        if (
          !NodeUtil.isDeepStrictEqual(next, linked) ||
          !NodeUtil.isDeepStrictEqual(online, validated)
        ) {
          validated = online;
          linked = next;
          yield* Queue.offer(queue, "refresh");
        }
      });
      const activeCounts = new Map<ThreadId, number>();
      // Keep the last known ownership only for reconciling unverified work.
      let verified = true;
      let linkedRecords: readonly RemoteAgentRecord[] = [];
      let hasCoordinators = false;
      // The bridge updates placements even when this host receives no thread events.
      // Read only its local registry. The serialized refresh owns the authoritative read.
      const checkPlacements = Effect.gen(function* () {
        if (!remoteAgents || !hasCoordinators) return;
        const read = yield* readPlacements(Effect.suspend(() => remoteAgents.listForStatus));
        if (
          read === undefined
            ? verified
            : !verified || !NodeUtil.isDeepStrictEqual(read, linkedRecords)
        )
          yield* Queue.offer(queue, "deadline");
      });
      const failedAnswers = new Map<ThreadId, string[]>();
      const retry = new Map<
        ThreadId,
        { activity: QuietActivity[]; changed: Set<string>; requested: boolean; at: number }
      >();
      const refresh = Effect.fn("quiet.refresh")(function* (
        events: readonly (OrchestrationEvent | "refresh" | "deadline")[],
      ) {
        const projects = (yield* snapshots.getProjectShells()).filter(
          (p) => p.assistant && !p.assistant.archivedAt && !p.assistant.retiredAt,
        );
        const wasActive = assistantActive;
        assistantActive = projects.some((p) => p.assistant?.scope === "global");
        if (!assistantActive) {
          linked = [];
          validated.clear();
          linkedGeneration++;
        }
        if (!wasActive && assistantActive) yield* Effect.forkScoped(refreshLinked);
        const { assistant: access, agentPlacement } = yield* settings.getSettings;
        const configured = new Set(Object.keys(agentPlacement.machines));

        const changed = new Set<string>();
        const dirty = new Set<string>();
        const reconnect = events.some(
          (e) =>
            e === "refresh" ||
            (typeof e !== "string" &&
              (e.type === "project.meta-updated" ||
                e.type === "project.created" ||
                e.type === "project.deleted" ||
                e.type === "thread.unarchived")),
        );

        const due = new Set(engine.due());
        for (const [id, entry] of retry) {
          if (!projects.some((p) => p.assistant?.coordinatorThreadId === id)) retry.delete(id);
          else if (entry.at <= now()) due.add(id);
        }
        const activity = new Map<ThreadId, QuietActivity[]>();
        const requested = new Set<string>();
        const sessions = new Set<string>();
        const add = (threadId: ThreadId, item: QuietActivity) => {
          const list = activity.get(threadId) ?? [];
          list.push(item);
          activity.set(threadId, list);
        };
        const answered = new Map<string, ProjectStatus[]>();
        for (const event of events) {
          if (typeof event === "string") continue;
          if (event.type === "project.status-updated") {
            if (
              event.payload.status &&
              statusQuestions(event.payload.status).some((q) => q.answerMessageId)
            ) {
              const rows = answered.get(event.payload.projectId) ?? [];
              rows.push(event.payload.status);
              answered.set(event.payload.projectId, rows);
            }
            dirty.add(event.payload.projectId);
            changed.add(encodeJson([event.payload.projectId, event.payload.statusId]));
            continue;
          }
          if (
            event.aggregateKind !== "thread" ||
            !projects.some((p) => p.assistant?.coordinatorThreadId === event.aggregateId)
          )
            continue;
          const at = event.occurredAt;
          if (
            event.type === "thread.session-set" ||
            event.type === "thread.turn-interrupt-requested" ||
            event.type === "thread.turn-diff-completed" ||
            event.type === "thread.activity-appended"
          )
            sessions.add(event.payload.threadId);
          if (event.type === "thread.activity-appended") {
            const receipt = event.payload.activity;
            if (receipt.kind === "provider.user-steer.accepted" && receipt.turnId) {
              add(event.payload.threadId, {
                id: receipt.id,
                at,
                source: "User",
                action: "Direct steer",
                turnId: receipt.turnId,
              });
            }
          }
          if (event.type === "thread.message-sent") {
            const { threadId, messageId, source, text } = event.payload;
            if (source?.kind === "agent" && source.quietOrigin && !source.scheduleId) {
              add(threadId, {
                id: messageId,
                at,
                source: source.threadTitle ?? "Agent",
                ...(source.threadId ? { threadId: source.threadId } : {}),
                action: "Reported",
                messageId,
                result: shownQuestion(messageId, text).slice(0, 240),
              });
            } else if (
              source?.kind !== "agent" &&
              /^(?:status|recap|what changed|what.s the status)\??$/i.test(text.trim())
            )
              requested.add(threadId);
          }
          if (event.type === "thread.session-set" && event.payload.session.activeTurnId) {
            const { threadId, session } = event.payload;
            const turnId = session.activeTurnId;
            if (!turnId) continue;
            const [agent] = yield* sql<{
              source: string;
              owner: string | null;
            }>`SELECT CASE WHEN json_extract(m.source_json,'$.linkedResult') IS NULL
              THEN json_extract(m.source_json,'$.threadId') END AS owner, coalesce(json_extract(m.source_json,'$.threadTitle'),'Agent') AS source
          FROM projection_turns t JOIN projection_thread_messages m
          ON t.thread_id=m.thread_id AND t.pending_message_id=m.message_id
          WHERE t.thread_id=${threadId} AND t.turn_id=${turnId}
          AND json_extract(m.source_json,'$.kind')='agent'
          AND json_extract(m.source_json,'$.quietOrigin')=1
          AND json_extract(m.source_json,'$.scheduleId') IS NULL`;
            if (agent) {
              const board = projects.find(
                (p) => p.assistant?.coordinatorThreadId === threadId,
              )?.assistant;
              const boardStatusId =
                agent.owner && board?.scope !== "global"
                  ? automaticStatusId(board?.statuses ?? [], agent.owner)
                  : undefined;
              add(threadId, {
                id: "turn:" + turnId,
                turnId,
                at,
                source: agent.source,
                action: "Agent turn",
                // Persist the exact board association at dispatch, never infer it from reply text.
                ...(agent.owner && boardStatusId ? { threadId: agent.owner, boardStatusId } : {}),
              });
            }
          }
        }
        const active = yield* sql<{
          project: string;
          count: number;
        }>`SELECT t.project_id AS project,count(*) AS count
      FROM projection_thread_sessions s JOIN projection_threads t ON t.thread_id=s.thread_id
      WHERE s.status='running' AND t.deleted_at IS NULL AND t.archived_at IS NULL AND t.created_by_thread_id IS NOT NULL
      GROUP BY t.project_id`;
        // Include a manager's workers even between the manager's turns.
        const coordinatorIds = projects.flatMap((p) =>
          p.assistant?.scope ? [] : [p.assistant!.coordinatorThreadId],
        );
        hasCoordinators = coordinatorIds.length > 0;
        if (hasCoordinators && remoteAgents) {
          const read = yield* readPlacements(Effect.suspend(() => remoteAgents.listForStatus));
          verified = read !== undefined;
          if (read) linkedRecords = read;
        }
        for (const p of projects.toSorted(
          (a, b) => Number(!!a.assistant?.scope) - Number(!!b.assistant?.scope),
        )) {
          const threadId = p.assistant!.coordinatorThreadId;
          const global = p.assistant?.scope === "global";
          const boards = global
            ? projects.filter((b) => !b.assistant?.scope && isProjectInAssistantReach(access, b.id))
            : [p];
          const activeCount = active
            .filter((a) => boards.some((b) => b.id === a.project))
            .reduce((sum, a) => sum + a.count, 0);
          // A session change elsewhere should never fetch and rewrite every
          // coordinator's message history, thread shell and durable rollup.
          if (
            !reconnect &&
            activeCounts.get(threadId) === activeCount &&
            !due.has(threadId) &&
            !activity.has(threadId) &&
            !(
              sessions.has(threadId) &&
              p.assistant?.statuses?.some((s) => statusQuestions(s).some((q) => q.answerMessageId))
            ) &&
            !requested.has(threadId) &&
            !boards.some((board) => dirty.has(board.id))
          )
            continue;
          due.delete(threadId);
          const prior = retry.get(threadId);
          const updates = {
            activity: [...(prior?.activity ?? []), ...(activity.get(threadId) ?? [])],
            changed: new Set([...(prior?.changed ?? []), ...changed]),
            requested: requested.has(threadId) || !!prior?.requested,
          };
          yield* Effect.gen(function* () {
            const current = Option.getOrUndefined(yield* snapshots.getThreadShellById(threadId));
            if (!current) {
              retry.delete(threadId);
              engine.sync(threadId, { offline: true });
              return;
            }
            const previous = current.quietThread;
            if (!global && !recovered.has(threadId)) {
              engine.seedEvidence(threadId, previous);
              yield* recoverQuietEvidence(sql, store, threadId, p.id);
              recovered.add(threadId);
            }
            const pending = engine.reconcile(threadId, previous, global);
            const visible = new Set(previous?.items.map((item) => item.id));
            // Keep a newly completed item through the coalescing window, even
            // when unrelated events arrive before its publication deadline.
            for (const item of pending)
              if (item.kind === "done" || item.kind === "reported") visible.add(item.id);
            const statuses = [...(answered.get(p.id) ?? []), ...(p.assistant?.statuses ?? [])];
            const prior = previous?.answerReceipts ?? [];
            const answers = [
              ...new Set([
                ...prior
                  .filter((r) => r.stage === "received" || r.stage === "queued")
                  .map((r) => r.messageId),
                ...statuses.flatMap((row) =>
                  statusQuestions(row).flatMap((q) =>
                    q.answerMessageId ? [q.answerMessageId] : [],
                  ),
                ),
              ]),
            ];
            const delivery = new Map<string, string>();
            if (!global && answers.length) {
              const answerIdsJson = encodeJson(answers);
              const rows = yield* sql<{
                id: string;
                state: string;
              }>`SELECT pending_message_id AS id,state
              FROM projection_turns WHERE thread_id=${threadId}
              AND pending_message_id IN (SELECT value FROM json_each(${answerIdsJson}))
              ORDER BY requested_at`;
              for (const row of rows) delivery.set(row.id, row.state);
              const receipts = yield* sql<{
                id: string;
                kind: string;
                turn_state: string | null;
                delivery_held: number | null;
              }>`
              SELECT coalesce(json_extract(payload_json,'$.requestId'),json_extract(payload_json,'$.messageId')) AS id,a.kind,t.state AS turn_state,json_extract(payload_json,'$.deliveryHeld') AS delivery_held
              FROM projection_thread_activities a
              LEFT JOIN projection_turns t ON t.thread_id=a.thread_id AND t.turn_id=a.turn_id
              WHERE a.thread_id=${threadId}
              AND kind IN ('provider.turn.start.failed','agent-send.dropped','status.answer-held','status.answer-retried','provider.user-steer.accepted')
              AND coalesce(json_extract(payload_json,'$.requestId'),json_extract(payload_json,'$.messageId'))
                IN (SELECT value FROM json_each(${answerIdsJson}))
              ORDER BY a.rowid`;
              const retried = new Set<string>();
              for (const row of receipts) {
                if (row.kind === "status.answer-retried") {
                  retried.add(row.id);
                  if (delivery.get(row.id) === "dropped") delivery.set(row.id, "retrying");
                  continue;
                }
                if (row.kind === "provider.user-steer.accepted") {
                  // The request joins an existing turn and is never its pending_message_id.
                  delivery.set(row.id, row.turn_state ?? "pending");
                  continue;
                }
                const prior = delivery.get(row.id);
                if (prior === "completed" || prior === "running" || prior === "corrected") continue;
                // The hold request can race successful delivery. Only the provider
                // can attest that it actually stopped dispatch.
                if (row.kind === "provider.turn.start.failed" && row.delivery_held === 1) {
                  delivery.set(row.id, "corrected");
                  continue;
                }
                if (prior !== "correction-requested")
                  delivery.set(
                    row.id,
                    row.kind === "status.answer-held"
                      ? "correction-requested"
                      : retried.has(row.id)
                        ? "error"
                        : "dropped",
                  );
              }
            }
            const shared = global
              ? [
                  ...boards.map((b) => ({
                    environmentId: self.environmentId,
                    machineLabel: self.label,
                    projectId: b.id,
                    projectTitle: b.title,
                    ...(b.mark ? { mark: b.mark } : {}),
                    coordinatorThreadId: b.assistant!.coordinatorThreadId,
                    stale: false,
                    statuses: b.assistant!.statuses ?? [],
                    failedAnswerIds: failedAnswers.get(b.assistant!.coordinatorThreadId) ?? [],
                  })),
                  ...linked.filter(
                    (b) =>
                      configured.has(b.environmentId) &&
                      isProjectInAssistantReach(access, b.projectId),
                  ),
                ]
              : [];
            const outcome = quietStatus(
              global ? shared : boards,
              global,
              visible,
              updates.changed,
              delivery,
            );
            const receipts = global
              ? []
              : answerReceipts(
                  p.id,
                  threadId,
                  prior,
                  statuses,
                  delivery,
                  p.assistant?.statuses ?? [],
                );
            if (!global) {
              const failed = [
                ...new Set(receipts.flatMap((r) => (r.stage === "failed" ? [r.messageId] : []))),
              ];
              if (!NodeUtil.isDeepStrictEqual(failedAnswers.get(threadId) ?? [], failed)) {
                failedAnswers.set(threadId, failed);
                dirty.add(p.id);
              }
            }
            const state = engine.sync(threadId, {
              ...outcome,
              items: global ? outcome.items : outcome.items.filter(isThreadAlert),
              answerReceipts: receipts,
              resume: true,
              ...(global
                ? {
                    // A missing response is inconclusive. Only a successful overview,
                    // an unlink or a settings change can withdraw a frozen route.
                    unavailableRoute: (environmentId: string, projectId: string) =>
                      environmentId !== self.environmentId &&
                      configured.has(environmentId) &&
                      !validated.has(environmentId) &&
                      isProjectInAssistantReach(access, projectId),
                    assistantRoutes: new Set(
                      shared.map((b) =>
                        encodeJson([b.environmentId, b.projectId, b.coordinatorThreadId]),
                      ),
                    ),
                  }
                : {}),
              activeCount,
              ...(global
                ? {}
                : {
                    agents: [],
                    immediateQuestions: true,
                    progress: null,
                    // No publication watch. Recovery reads placements independently.
                  }),
              activity: updates.activity,
              requested: updates.requested,
            });
            activeCounts.set(threadId, activeCount);
            if (NodeUtil.isDeepStrictEqual(previous, state)) return;
            yield* commands.dispatch({
              type: "thread.quiet.publish",
              threadId,
              quietThread: state,
              commandId: CommandId.make("quiet:" + NodeCrypto.randomUUID()),
              createdAt: DateTime.formatIso(DateTime.makeUnsafe(now())),
            });
          }).pipe(
            Effect.tap(() => Effect.sync(() => retry.delete(threadId))),
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                yield* Effect.logWarning("Quiet thread synchronization failed", threadId, cause);
                engine.defer(threadId);
                retry.set(threadId, { ...updates, at: now() + 1000 });
              }),
            ),
          );
        }
        // Deleted and archived coordinators must not leave an overdue timer
        // spinning after their board disappears.
        for (const id of due) engine.sync(id, { offline: true });
      });
      yield* Queue.offer(queue, "refresh");
      yield* Effect.forkScoped(
        Effect.forever(Effect.sleep("10 seconds").pipe(Effect.andThen(checkPlacements))),
      );
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.sleep("20 seconds").pipe(
            Effect.andThen(Effect.suspend(() => nudge(now(), linkedRecords))),
            Effect.catchCause((cause) =>
              Effect.logWarning("Coordinator progress check failed", cause),
            ),
          ),
        ),
      );
      yield* Effect.forkScoped(
        Effect.forever(Effect.sleep("10 seconds").pipe(Effect.andThen(refreshLinked))),
      );
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            let due = engine.nextDeadline();
            for (const entry of retry.values()) due = Math.min(due ?? Infinity, entry.at);
            const first =
              due === null
                ? yield* Queue.take(queue)
                : yield* Queue.take(queue).pipe(
                    Effect.timeoutOption(Math.max(0, due - now())),
                    Effect.map(Option.getOrElse(() => "deadline" as const)),
                  );
            const batch = [first, ...(yield* Queue.clear(queue))];
            if (batch.every((e) => typeof e !== "string" && e.type === "thread.meta-updated"))
              return;
            yield* refresh(batch).pipe(
              Effect.catchCause((cause) =>
                Effect.gen(function* () {
                  yield* Effect.logWarning("Quiet thread synchronization failed", cause);
                  yield* Effect.sleep("1 second");
                  // Retain original event IDs through transient projection failures.
                  yield* Queue.offerAll(queue, [...batch, "refresh" as const]);
                }),
              ),
            );
          }),
        ),
      );
    });
  }),
);

function makeAgentReader(sql: SqlClient.SqlClient) {
  // Managers and workers under each coordinator, from the local projection.
  return Effect.fn("quiet.loadAgents")(function* (
    coordinatorIds: readonly ThreadId[],
    linkedRecords: readonly RemoteAgentRecord[],
  ) {
    if (!coordinatorIds.length) return [];
    const roots = encodeJson(coordinatorIds);
    const linkedManagers = encodeJson(
      linkedRecords
        .filter((r) => r.state === "open" && coordinatorIds.some((id) => id === r.creatorThreadId))
        .map((r) => r.threadId),
    );
    const agentRows = yield* sql<{
      threadId: string;
      projectId: string;
      coordinator: ThreadId;
      title: string;
      session: string | null;
      lastError: string | null;
      pendingInput: number;
      turnState: string | null;
      turnAt: string | null;
      requestId: string | null;
      turnId: TurnId | null;
      plan: string | null;
      planAt: string | null;
      updatedAt: string;
    }>`SELECT t.thread_id AS "threadId",t.project_id AS "projectId",
          coalesce(t.created_by_thread_id,t.thread_id) AS coordinator,t.title,s.status AS session,
          s.last_error AS "lastError",
          t.pending_approval_count+t.pending_user_input_count AS "pendingInput",
          lt.turn_id AS "turnId",lt.pending_message_id AS "requestId",lt.state AS "turnState",coalesce(lt.completed_at,lt.started_at,lt.requested_at) AS "turnAt",
          pa.payload_json AS plan,pa.created_at AS "planAt",t.updated_at AS "updatedAt"
        FROM projection_threads t
        LEFT JOIN projection_thread_sessions s ON s.thread_id=t.thread_id
        LEFT JOIN projection_turns lt ON lt.thread_id=t.thread_id AND lt.turn_id=t.latest_turn_id
        LEFT JOIN projection_thread_activities pa ON pa.rowid=(
          SELECT a.rowid FROM projection_thread_activities a
          WHERE a.thread_id=t.thread_id AND a.kind='turn.plan.updated' AND a.turn_id=t.latest_turn_id
          ORDER BY a.rowid DESC LIMIT 1)
        WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
        AND (t.created_by_thread_id IN (
          SELECT value FROM json_each(${roots})
          UNION SELECT value FROM json_each(${linkedManagers})
          UNION SELECT thread_id FROM projection_threads
            WHERE created_by_thread_id IN (SELECT value FROM json_each(${roots}))
              AND archived_at IS NULL AND deleted_at IS NULL)
          OR (t.thread_id IN (SELECT value FROM json_each(${roots})) AND s.status IN ('running','starting')))
        ORDER BY t.created_at,t.thread_id`;
    return agentRows.map(({ plan, ...row }) => ({
      ...row,
      plan: plan ? Option.getOrNull(Option.map(decodePlan(plan), (p) => p.plan)) : null,
    }));
  });
}

export const makeQuietChecks = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const snapshots = yield* ProjectionSnapshotQuery;
  const commands = yield* OrchestrationEngineService;
  const completion = Option.getOrUndefined(yield* Effect.serviceOption(AgentCompletionReactor));
  const remoteAgents = Option.getOrUndefined(yield* Effect.serviceOption(RemoteAgentStore));
  const loadAgents = makeAgentReader(sql);
  // Investigation clocks are independent of the coordinator publication clock.
  const recheck = new Map<string, number>();
  const watches = new Map<ThreadId, Watch[]>();
  const activeSince = new Map<ThreadId, number>();
  const pushes = makeAgentPushQueries(sql);
  return Effect.fn("quiet.nudge")(function* (
    at: number,
    linkedRecords: readonly RemoteAgentRecord[],
  ) {
    let checks = 0;
    const projects = (yield* snapshots.getProjectShells()).filter(
      (p) => p.assistant && !p.assistant.archivedAt && !p.assistant.retiredAt && !p.assistant.scope,
    );
    if (!projects.length) {
      watches.clear();
      activeSince.clear();
      recheck.clear();
      return checks;
    }
    let records = linkedRecords;
    let ok = true;
    if (remoteAgents) {
      const read = yield* readPlacements(Effect.suspend(() => remoteAgents.listForStatus));
      ok = read !== undefined;
      if (read) records = read;
    }
    const ids = projects.map((p) => p.assistant!.coordinatorThreadId);
    for (const id of watches.keys()) if (!ids.includes(id)) watches.delete(id);
    const local = yield* loadAgents(ids, records);
    for (const [key, deadline] of recheck) if (deadline <= at) recheck.delete(key);
    const windowStart = DateTime.formatIso(DateTime.makeUnsafe(at - NUDGE_INTERVAL_MS));
    for (const p of projects) {
      const threadId = p.assistant!.coordinatorThreadId;
      // Cached placements can identify missing observations, never authorize a wake.
      const { agents, work } = projectAgents(threadId, p.id, local, records, new Map(), ok);
      const assignments = yield* currentHandoffs(sql, records, p.id, { activeOnly: true });
      // A legacy or temporarily unavailable receipt still merits inspection.
      // It can never be used as the authority for a continuation.
      const covered = new Set<string>(assignments.map((a) => a.target));
      const unbound = reconcileWork(
        watches.get(threadId) ?? [],
        work.filter((w) => !covered.has(w.id) && w.reason !== "is on hold"),
        at,
      ).watches;
      watches.set(threadId, unbound);
      const inspect = unbound
        .filter((w) => w.due <= at)
        .map((w) => ({ target: w.id, since: w.at, key: encodeJson([p.id, w.id, w.at]) }))
        .filter(({ key }) => !recheck.has(key));
      const overdue = dueAssignments(assignments, agents, at)
        .map(({ row, since }) => ({
          row,
          since,
          key: encodeJson([p.id, row.request, row.version, row.revision, since]),
        }))
        .filter(({ key }) => !recheck.has(key));
      const phases = yield* sql<InvestigationPhase>`
            SELECT q.manager_id AS owner,coalesce(q.next_worker_id,q.manager_id) AS target,
              q.request_id AS request,q.receipt_revision AS revision,q.receipt_state AS receipt,
              q.scope_version AS "scopeVersion",
              (q.stopped IS NOT NULL OR coalesce((SELECT e.event_type FROM orchestration_events e
                WHERE e.aggregate_kind='thread' AND e.stream_id=coalesce(q.next_worker_id,q.manager_id)
                  AND e.event_type IN ('thread.turn-start-requested','thread.session-stop-requested',
                    'thread.turn-interrupt-requested') ORDER BY e.sequence DESC LIMIT 1)
                IN ('thread.session-stop-requested','thread.turn-interrupt-requested'),0)) AS stopped,
              q.hold IS NOT NULL AS held,
              (v.turn_id IS NOT NULL AND v.turn_id=t.latest_turn_id AND s.active_turn_id IS NULL
                AND t.deleted_at IS NULL AND t.archived_at IS NULL) AS adopted,
              (q.linked_completed IS NOT NULL OR v.state='completed') IS TRUE AS result,
              (q.accepted=0 OR EXISTS(SELECT 1 FROM projection_turns pending
                WHERE pending.thread_id=coalesce(q.next_worker_id,q.manager_id)
                AND pending.state='pending' AND pending.turn_id IS NULL)) AS queued,
              (q.linked_sent=1 AND q.accepted=0) AS uncertain
            FROM manager_phases q
            LEFT JOIN projection_turns v ON v.thread_id=coalesce(q.next_worker_id,q.manager_id)
              AND v.turn_id=q.adopted_turn_id AND v.pending_message_id=q.request_id
            LEFT JOIN projection_threads t ON t.thread_id=v.thread_id
            LEFT JOIN projection_thread_sessions s ON s.thread_id=t.thread_id
            WHERE q.project_id=${p.id} AND q.coordinator_id=${threadId}
              AND q.receipt_state IS NOT NULL AND q.receipt_state!='verified'
              AND NOT EXISTS (SELECT 1 FROM manager_phase_receipts r WHERE r.request_id=q.request_id
                AND r.scope_version=q.scope_version AND r.revision=q.receipt_revision AND r.state='not-needed')
              AND NOT EXISTS(SELECT 1 FROM manager_phases newer WHERE newer.project_id=q.project_id
                AND newer.assignment_id=q.assignment_id AND newer.scope_version>q.scope_version)
            ORDER BY q.rowid DESC`;
      const evidence = investigationEvidence(
        threadId,
        p.id,
        agents,
        records,
        ok,
        p.assistant!.statuses ?? [],
        phases,
      );
      const investigating = overdue.length > 0 || inspect.length > 0;
      if (!evidence && !investigating) {
        activeSince.delete(threadId);
        continue;
      }
      const since = activeSince.get(threadId) ?? at;
      activeSince.set(threadId, since);
      if (!investigating && at - since < NUDGE_INTERVAL_MS) continue;
      const [row] = yield* sql<{
        session: string | null;
        activeTurn: string | null;
        pendingInput: number;
        latestTurn: string | null;
        queued: number;
        snoozed: number;
        lastControl: string | null;
        lastReply: string | null;
      }>`SELECT s.status AS session,s.active_turn_id AS "activeTurn",
            t.pending_approval_count+t.pending_user_input_count AS "pendingInput",
            (SELECT lt.state FROM projection_turns lt
              WHERE lt.thread_id=t.thread_id AND lt.turn_id=t.latest_turn_id) AS "latestTurn",
            EXISTS(SELECT 1 FROM projection_turns q WHERE q.thread_id=t.thread_id
              AND q.state='pending' AND q.turn_id IS NULL) AS queued,
            (SELECT e.event_type FROM orchestration_events e
              WHERE e.aggregate_kind='thread' AND e.stream_id=t.thread_id
              AND e.event_type IN ('thread.turn-start-requested','thread.session-stop-requested',
                'thread.turn-interrupt-requested')
              ORDER BY e.sequence DESC LIMIT 1) AS "lastControl",
            coalesce(t.snoozed_until>${DateTime.formatIso(DateTime.makeUnsafe(at))},0) AS snoozed,
            (SELECT max(m.created_at) FROM projection_thread_messages m
              JOIN projection_turns r ON r.thread_id=m.thread_id AND r.turn_id=m.turn_id
              LEFT JOIN projection_thread_messages pm
                ON pm.thread_id=r.thread_id AND pm.message_id=r.pending_message_id
              WHERE m.thread_id=t.thread_id AND m.role='assistant' AND m.is_streaming=0
              AND m.created_at>=${windowStart} AND length(trim(m.text))>0
              AND coalesce(json_extract(pm.source_json,'$.kind'),'')<>'agent') AS "lastReply"
          FROM projection_threads t
          LEFT JOIN projection_thread_sessions s ON s.thread_id=t.thread_id
          WHERE t.thread_id=${threadId} AND t.deleted_at IS NULL AND t.archived_at IS NULL`;
      if (!row) continue;
      const parse = (value: string | null | undefined) => {
        const ms = value ? Date.parse(value) : Number.NaN;
        return Number.isFinite(ms) ? ms : null;
      };
      // A Status row change is the coordinator's quiet update.
      const statusAt = Math.max(
        -Infinity,
        ...(p.assistant!.statuses ?? []).map((s) => parse(s.updatedAt) ?? -Infinity),
      );
      const lastReply = parse(row.lastReply);
      const state = {
        session: row.session,
        activeTurn: !!row.activeTurn,
        pendingInput: row.pendingInput,
        latestTurn: row.latestTurn,
        queued: !!row.queued,
        snoozed: !!row.snoozed,
        // A Stop stays in force until a new turn is requested.
        stopped:
          row.lastControl === "thread.session-stop-requested" ||
          row.lastControl === "thread.turn-interrupt-requested",
        lastNudgeAt: null,
        lastUpdateAt: Math.max(lastReply ?? -Infinity, statusAt),
      };
      if (!nudgeDue(state, since, at, investigating)) continue;
      // A held delivery, including the previous check, means the
      // coordinator already has a backlog. Never stack another behind it.
      if (yield* pushes.hasHeldDelivery(threadId)) continue;
      // A timer is never a thread message. Only an independently
      // authorized queue or an atomic recovery claim can advance work.
      checks++;
      activeSince.set(threadId, at);
      for (const { key } of [...overdue, ...inspect]) recheck.set(key, at + NUDGE_INTERVAL_MS);
      if (ok && completion && overdue.length) {
        yield* reconcileAssignments(
          sql,
          p.id,
          overdue,
          p.assistant!.statuses ?? [],
          completion.enqueueProject,
        );
      }
      for (const { row: assignment } of overdue) {
        const turnId = interruptedCandidate(
          assignment,
          local,
          p.assistant!.statuses ?? [],
          ok && remoteAgents ? records : undefined,
        );
        if (!turnId) continue;
        yield* recoverInterruptedAssignment(
          commands,
          assignment,
          turnId,
          DateTime.formatIso(DateTime.makeUnsafe(at)),
        ).pipe(
          Effect.tapError((error) =>
            Effect.logDebug("Interrupted assignment claim deferred", error._tag),
          ),
          Effect.option,
        );
      }
    }
    return checks;
  });
});
