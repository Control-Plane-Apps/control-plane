// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionPipeline } from "../orchestration/Services/ProjectionPipeline.ts";
import { DatabaseRetention, DatabaseRetentionLive } from "./DatabaseRetention.ts";
import { DEFAULT_DATABASE_RETENTION_POLICY } from "./DatabaseRetentionPolicy.ts";
import { ATTACHMENT_CLEANUP_PROJECTOR_NAME } from "./DatabaseRetentionState.ts";
import { OrchestrationEventStoreLive } from "./Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "./Layers/Sqlite.ts";
import { OrchestrationEventStore } from "./Services/OrchestrationEventStore.ts";

const config = Layer.effect(
  ServerConfig,
  Effect.map(ServerConfig, (base) => ({
    ...base,
    dbRetention: { ...DEFAULT_DATABASE_RETENTION_POLICY, enabled: true, batchPauseMs: 0 },
  })),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "cp-ret-attachments-" })));
const layer = Layer.mergeAll(DatabaseRetentionLive, OrchestrationProjectionPipelineLive).pipe(
  Layer.provideMerge(OrchestrationEventStoreLive),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(config),
  Layer.provideMerge(NodeServices.layer),
);

const now = DateTime.toDateUtc(DateTime.makeUnsafe("2026-04-15T12:00:00.000Z"));
const at = "2026-04-15T11:59:00.000Z";
const oldIso = "2026-04-01T12:00:00.000Z";

/** The files each thread starts with, one per place that can show it. */
const FILES = ["message", "keptAnswer", "revertedAnswer"] as const;
type FileName = (typeof FILES)[number];

const makeThreads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* OrchestrationEventStore;
  const pipeline = yield* OrchestrationProjectionPipeline;
  const retention = yield* DatabaseRetention;
  const { attachmentsDir } = yield* ServerConfig;
  NodeFS.mkdirSync(attachmentsDir, { recursive: true });

  let events = 0;
  const append = (
    type: string,
    id: string,
    payload: object,
    options: { occurredAt?: string; commandId?: string; metadata?: object } = {},
  ) =>
    Effect.suspend(() => {
      events += 1;
      return store.append({
        type,
        eventId: `event-${events}`,
        aggregateKind: type.startsWith("project.") ? "project" : "thread",
        aggregateId: id,
        occurredAt: options.occurredAt ?? at,
        commandId: options.commandId ?? `command-${events}`,
        causationEventId: null,
        correlationId: null,
        metadata: options.metadata ?? {},
        payload,
      } as never);
    });
  const project = (...input: Parameters<typeof append>) =>
    Effect.flatMap(append(...input), pipeline.projectEvent);
  /** The same on a server that stopped before it cleaned the files. */
  const projectOnly = (...input: Parameters<typeof append>) =>
    append(...input).pipe(Effect.flatMap(pipeline.projectEventDeferred), Effect.asVoid);

  const fileId = (thread: string, name: FileName) =>
    `${thread}-00000000-0000-4000-8000-00000000000${FILES.indexOf(name)}-txt`;
  const file = (thread: string, name: FileName) => ({
    type: "file",
    id: fileId(thread, name),
    name: "note.txt",
    mimeType: "text/plain",
    sizeBytes: 4,
  });

  yield* project("project.created", "p", {
    projectId: "p",
    title: "Project",
    workspaceRoot: "/tmp/p",
    defaultModelSelection: null,
    scripts: [],
    createdAt: at,
    updatedAt: at,
  });

  /** Two turns, each with an answer that has a file. The first also has a message with one. */
  const thread = (id: string) =>
    Effect.gen(function* () {
      yield* project("thread.created", id, {
        threadId: id,
        projectId: "p",
        title: "Thread",
        modelSelection: { instanceId: "codex", model: "m" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: at,
        updatedAt: at,
      });
      for (const [turn, answer] of [
        [1, "keptAnswer"],
        [2, "revertedAnswer"],
      ] as const) {
        const turnId = `${id}-turn-${turn}`;
        yield* project("thread.turn-diff-completed", id, {
          threadId: id,
          turnId,
          checkpointTurnCount: turn,
          checkpointRef: `refs/${id}/${turn}`,
          status: "ready",
          files: [],
          assistantMessageId: `${id}-message-${turn}`,
          completedAt: at,
        });
        yield* project("thread.message-sent", id, {
          threadId: id,
          messageId: `${id}-message-${turn}`,
          role: "assistant",
          text: "text",
          attachments: turn === 1 ? [file(id, "message")] : [],
          turnId,
          streaming: false,
          createdAt: at,
          updatedAt: at,
        });
        yield* project("thread.activity-appended", id, {
          threadId: id,
          activity: {
            id: `${id}-${answer}`,
            kind: "user-input.answer-submitted",
            tone: "info",
            summary: "Question answer submitted",
            createdAt: at,
            turnId,
            payload: {
              requestId: `${id}-request-${turn}`,
              answers: { q: "see file" },
              attachmentsByQuestionId: { q: [file(id, answer)] },
            },
          },
        });
      }
      for (const name of FILES)
        NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${fileId(id, name)}.txt`), "note");
    });

  const revertPayload = (id: string) => ({ threadId: id, turnCount: 1 });
  return {
    sql,
    thread,
    projectOnly,
    /** Back to the first turn. */
    revert: (id: string) => project("thread.reverted", id, revertPayload(id)),
    /** The event is old enough for the next sweep to delete it. */
    revertWithoutCleanup: (id: string) =>
      projectOnly("thread.reverted", id, revertPayload(id), { occurredAt: oldIso }),
    sweep: retention.runSweep({ now, drainAll: true, skipReclamation: true }),
    files: (id: string) =>
      FILES.filter((name) =>
        NodeFS.existsSync(NodePath.join(attachmentsDir, `${fileId(id, name)}.txt`)),
      ),
    /** Threads whose cleanup is still to be tried again. */
    waiting: sql<{ readonly projector: string }>`
      SELECT projector FROM projection_state
      WHERE projector GLOB ${`${ATTACHMENT_CLEANUP_PROJECTOR_NAME}:*`}
    `.pipe(Effect.map((rows) => rows.length)),
    reverts: sql`
      SELECT sequence FROM orchestration_events WHERE event_type = 'thread.reverted'
    `.pipe(Effect.map((rows) => rows.length)),
  };
});

const run = <A, E, R>(body: (db: Effect.Success<typeof makeThreads>) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(makeThreads, body).pipe(Effect.provide(layer));

describe("retention and the files of a reverted thread", () => {
  it.effect("keeps the files of answers that are still in the thread", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* db.thread("t");
        yield* db.sweep;
        expect(db.files("t")).toEqual(FILES);
        yield* db.revert("t");
        expect(db.files("t")).toEqual(["message", "keptAnswer"]);
        yield* db.sweep;
        expect(db.files("t")).toEqual(["message", "keptAnswer"]);
      }),
    ),
  );

  it.effect("removes the file of a reverted answer the server did not get to", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* db.thread("t");
        yield* db.revertWithoutCleanup("t");
        expect(db.files("t")).toEqual(FILES);
        yield* db.sweep;
        expect(db.files("t")).toEqual(["message", "keptAnswer"]);
        expect(yield* db.waiting).toBe(0);
      }),
    ),
  );

  it.effect.each([
    {
      lookup: "messages",
      damage: "UPDATE projection_thread_messages SET attachments_json = '[' || attachments_json",
      repair:
        "UPDATE projection_thread_messages SET attachments_json = substr(attachments_json, 2)",
      where: "WHERE message_id = 't-message-1'",
    },
    {
      lookup: "answers",
      damage: "UPDATE projection_thread_activities SET payload_json = '[' || payload_json",
      repair: "UPDATE projection_thread_activities SET payload_json = substr(payload_json, 2)",
      where: "WHERE activity_id = 't-keptAnswer'",
    },
  ])(
    "keeps every file while the $lookup cannot be read, then cleans up",
    ({ damage, repair, where }) =>
      run((db) =>
        Effect.gen(function* () {
          for (const id of ["t", "other"]) {
            yield* db.thread(id);
            yield* db.revertWithoutCleanup(id);
          }
          yield* db.sql.unsafe(`${damage} ${where}`);
          for (let sweeps = 0; sweeps < 2; sweeps += 1) {
            const result = yield* db.sweep;
            expect(result.skippedReason).toBeNull();
            expect(db.files("t")).toEqual(FILES);
            expect(yield* db.waiting).toBe(1);
            // The other thread is cleaned, and the sweep goes on to delete old events.
            expect(db.files("other")).toEqual(["message", "keptAnswer"]);
            expect(yield* db.reverts).toBe(0);
          }

          yield* db.sql.unsafe(`${repair} ${where}`);
          yield* db.sweep;
          expect(db.files("t")).toEqual(["message", "keptAnswer"]);
          expect(yield* db.waiting).toBe(0);
        }),
      ),
  );

  it.effect("cleans up after a revert whose event has damaged metadata", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* db.thread("t");
        yield* db.revertWithoutCleanup("t");
        yield* db.sql`UPDATE orchestration_events SET metadata_json = '['
          WHERE event_type = 'thread.reverted'`;
        expect((yield* db.sweep).skippedReason).toBeNull();
        expect(db.files("t")).toEqual(["message", "keptAnswer"]);
      }),
    ),
  );

  it.effect("does not count reverts it could not list as cleaned", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* db.thread("t");
        yield* db.revertWithoutCleanup("t");
        yield* db.sql`ALTER TABLE orchestration_events RENAME COLUMN metadata_json TO unreadable`;
        expect((yield* db.sweep).skippedReason).toBe("attachment_cleanup_drain_failed");
        expect(db.files("t")).toEqual(FILES);
        yield* db.sql`ALTER TABLE orchestration_events RENAME COLUMN unreadable TO metadata_json`;
        // The client remembers a query it could not prepare for ten minutes.
        yield* TestClock.adjust("11 minutes");
        yield* db.sweep;
        expect(db.files("t")).toEqual(["message", "keptAnswer"]);
      }),
    ),
  );
});

it.effect("a Project move that takes back its copy leaves the files it did not place", () =>
  run((db) =>
    Effect.gen(function* () {
      for (const id of ["moved", "deleted"]) yield* db.thread(id);
      yield* db.projectOnly(
        "thread.deleted",
        "moved",
        { threadId: "moved", deletedAt: at },
        { commandId: "cp-project-cleanup:move:digest:0", metadata: { historyImport: true } },
      );
      yield* db.projectOnly("thread.deleted", "deleted", { threadId: "deleted", deletedAt: at });
      yield* db.sweep;
      expect(db.files("moved")).toEqual(FILES);
      expect(db.files("deleted")).toEqual([]);
    }),
  ),
);
