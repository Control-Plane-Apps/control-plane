import * as NodeUtil from "node:util";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  isProjectInAssistantReach,
  type OrchestrationEvent,
  type QuietActivity,
  type ThreadId,
} from "@t3tools/contracts";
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
import { QuietThreadEngine } from "../quietThreads/engine.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { quietStatus } from "./quietStatus.ts";

function relevant(event: OrchestrationEvent) {
  switch (event.type) {
    case "project.status-updated":
    case "project.meta-updated":
    case "project.created":
    case "project.deleted":
    case "thread.session-set":
    case "thread.archived":
    case "thread.unarchived":
      return true;
    case "thread.message-sent":
      return event.payload.role === "user";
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
    return Effect.gen(function* () {
      const db = yield* Effect.acquireRelease(
        Effect.sync(
          () => new NodeSqlite.DatabaseSync(dbPath === ":memory:" ? dbPath : dbPath + ".quiet"),
        ),
        (connection) => Effect.sync(() => connection.close()),
      );
      const engine = new QuietThreadEngine(db);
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
      const activeCounts = new Map<ThreadId, number>();
      const pendingFinishes = new Map<ThreadId, string[]>();
      const refresh = Effect.fn("quiet.refresh")(function* (
        events: readonly (OrchestrationEvent | "refresh" | "deadline")[],
      ) {
        const projects = (yield* snapshots.getProjectShells()).filter(
          (p) => p.assistant && !p.assistant.archivedAt && !p.assistant.retiredAt,
        );
        const access = (yield* settings.getSettings).assistant;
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
        const activity = new Map<ThreadId, QuietActivity[]>();
        const requested = new Set<string>();
        const sessions = new Set<string>();
        const add = (threadId: ThreadId, item: QuietActivity) => {
          const list = activity.get(threadId) ?? [];
          list.push(item);
          activity.set(threadId, list);
        };
        for (const event of events) {
          if (typeof event === "string") continue;
          if (event.type === "project.status-updated") {
            dirty.add(event.payload.projectId);
            changed.add(JSON.stringify([event.payload.projectId, event.payload.statusId]));
            continue;
          }
          if (
            event.aggregateKind !== "thread" ||
            !projects.some((p) => p.assistant?.coordinatorThreadId === event.aggregateId)
          )
            continue;
          const at = event.occurredAt;
          if (event.type === "thread.session-set") sessions.add(event.payload.threadId);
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
                result: text.slice(0, 240),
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
            }>`SELECT coalesce(json_extract(m.source_json,'$.threadTitle'),'Agent') AS source
          FROM projection_turns t JOIN projection_thread_messages m
          ON t.thread_id=m.thread_id AND t.pending_message_id=m.message_id
          WHERE t.thread_id=${threadId} AND t.turn_id=${turnId}
          AND json_extract(m.source_json,'$.kind')='agent'
          AND json_extract(m.source_json,'$.quietOrigin')=1
          AND json_extract(m.source_json,'$.scheduleId') IS NULL`;
            if (agent)
              add(threadId, {
                id: "turn:" + turnId,
                turnId,
                at,
                source: agent.source,
                action: "Agent turn",
              });
          }
        }
        const active = yield* sql<{
          project: string;
          count: number;
        }>`SELECT t.project_id AS project,count(*) AS count
      FROM projection_thread_sessions s JOIN projection_threads t ON t.thread_id=s.thread_id
      WHERE s.status='running' AND t.deleted_at IS NULL AND t.archived_at IS NULL AND t.created_by_thread_id IS NOT NULL
      GROUP BY t.project_id`;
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
              p.assistant?.statuses?.some((s) => s.decision?.answerMessageId)
            ) &&
            !requested.has(threadId) &&
            !boards.some((board) => dirty.has(board.id))
          )
            continue;
          const current = Option.getOrUndefined(yield* snapshots.getThreadShellById(threadId));
          if (!current) continue;
          due.delete(threadId);
          const previous = current.quietThread;
          if (previous?.readRevision) engine.markRead(threadId, previous.readRevision);
          const visible = new Set(previous?.items.map((item) => item.id));
          // Keep a newly completed item through the coalescing window, even
          // when unrelated events arrive before its publication deadline.
          for (const id of pendingFinishes.get(threadId) ?? []) visible.add(id);
          const answers =
            p.assistant?.statuses?.flatMap((row) =>
              row.decision?.answerMessageId ? [row.decision.answerMessageId] : [],
            ) ?? [];
          const delivery = new Map<string, string>();
          if (!global && answers.length) {
            const rows = yield* sql<{
              id: string;
              state: string;
            }>`SELECT pending_message_id AS id,state
              FROM projection_turns WHERE thread_id=${threadId}
              AND pending_message_id IN (SELECT value FROM json_each(${JSON.stringify(answers)}))
              ORDER BY requested_at`;
            for (const row of rows) delivery.set(row.id, row.state);
          }
          const outcome = quietStatus(boards, global, visible, changed, delivery);
          pendingFinishes.set(
            threadId,
            outcome.items.filter((i) => i.kind === "done").map((i) => i.id),
          );
          const next = engine.sync(threadId, {
            ...outcome,
            reconnect,
            activeCount,
            activity: activity.get(threadId) ?? [],
            requested: requested.has(threadId),
          });
          const state = global
            ? {
                ...next,
                history: next.history.map((h) => ({
                  ...h,
                  items: h.items.filter((i) => boards.some((b) => b.id === i.projectId)),
                  decisions: h.decisions.filter((d) => boards.some((b) => b.id === d.projectId)),
                })),
              }
            : next;
          activeCounts.set(threadId, activeCount);
          if (NodeUtil.isDeepStrictEqual(previous, state)) continue;
          yield* commands.dispatch({
            type: "thread.quiet.publish",
            threadId,
            quietThread: state,
            commandId: CommandId.make("quiet:" + NodeCrypto.randomUUID()),
            createdAt: new Date().toISOString(),
          });
        }
        // Deleted and archived coordinators must not leave an overdue timer
        // spinning after their board disappears.
        for (const id of due) engine.sync(id, { offline: true });
      });
      yield* Queue.offer(queue, "refresh");
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            const due = engine.nextDeadline();
            const first =
              due === null
                ? yield* Queue.take(queue)
                : yield* Queue.take(queue).pipe(
                    Effect.timeoutOption(Math.max(0, due - Date.now())),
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
