import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { OrchestrationEventStore } from "../Services/OrchestrationEventStore.ts";
import { OrchestrationEventStoreLive } from "../Layers/OrchestrationEventStore.ts";
import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import { EventId, ProjectAssistant, ProjectId, ThreadId } from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";
import { projectStatusUpdate, readStatusUpdates } from "../../orchestration/statusUpdates.ts";

const encodeBoard = Schema.encodeSync(Schema.fromJsonString(ProjectAssistant));
const at = "2026-12-21T00:00:00.000Z";
const projectId = ProjectId.make("acme");
const status = {
  id: "ship",
  title: "Ship",
  state: "working",
  summary: "Checking",
  updatedAt: at,
} as const;
const key = { projectId, statusId: status.id };

for (const start of [80, 82]) {
  it.effect(`upgrades migration ${start} without rewriting an existing board`, () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: start });
      const marker = encodeBoard({
        coordinatorThreadId: ThreadId.make("owner"),
        statuses: [status],
      });
      yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at,assistant_json)
        VALUES (${projectId},'Acme','/tmp/acme','[]',${at},${at},${marker})`;
      yield* runMigrations({ toMigrationInclusive: 83 });
      expect(yield* sql`SELECT assistant_json FROM projection_projects`).toEqual([
        { assistant_json: marker },
      ]);
      expect(yield* readStatusUpdates(sql, key)).toEqual({ updates: [] });
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );
}

it.effect("pages tied timestamps, isolates rows and skips expired history on replay", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* TestClock.setTime(Date.parse(at));
    const replay = Effect.gen(function* () {
      for (const sequence of [1, 2, 3, 4, 5]) {
        yield* projectStatusUpdate(sql, sequence, {
          ...key,
          status,
          ...(sequence === 4 ? { projectId: ProjectId.make("other") } : {}),
          ...(sequence === 5 ? { statusId: "other" } : {}),
          update: { at, actor: "status-model", text: String(sequence) },
        });
      }
    });
    yield* replay;
    yield* replay;
    const page = yield* readStatusUpdates(sql, { ...key, limit: 2 });
    expect(page.updates.map((u) => u.text)).toEqual(["3", "2"]);
    expect(page.before).toBe(2);
    expect(
      (yield* readStatusUpdates(sql, { ...key, before: page.before! })).updates.map((u) => u.text),
    ).toEqual(["1"]);
    yield* TestClock.adjust("5 days");
    yield* replay;
    expect(yield* sql`SELECT sequence FROM projection_status_updates`).toEqual([]);
    expect((yield* readStatusUpdates(sql, key)).updates.map((u) => u.text)).toEqual(["3"]);
    const replacement = {
      at: "2026-12-26T00:00:00.000Z",
      actor: "coordinator",
      text: "New text.",
    } as const;
    yield* projectStatusUpdate(sql, 6, { ...key, status, update: replacement });
    yield* replay;
    expect(yield* readStatusUpdates(sql, key)).toEqual({ updates: [replacement] });
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("keeps the latest text on a done line across restart and full event replay", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "status-retention-" });
    const open = () =>
      OrchestrationEventStoreLive.pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: dir + "/state.sqlite" })),
      );
    const latest = {
      at,
      actor: "status-model",
      text: "Downloads work offline. Next we will check interrupted transfers.",
    } as const;
    const readEvents = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{
        payload: string;
      }>`SELECT payload_json AS payload FROM orchestration_events ORDER BY sequence`;
    });
    const rebuild = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* OrchestrationEventStore;
      yield* Stream.runForEach(store.readFromSequence(0), (event) =>
        event.type === "project.status-updated"
          ? projectStatusUpdate(sql, event.sequence, event.payload)
          : Effect.void,
      );
    });
    yield* TestClock.setTime(Date.parse(at));
    const original = yield* Effect.gen(function* () {
      yield* runMigrations();
      const store = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      for (const [index, payload] of (
        [
          { ...key, status, update: { ...latest, text: "Earlier work." } },
          { ...key, status, update: latest },
          { ...key, status: { ...status, kind: "done", state: "done", doneAt: at } },
        ] as const
      ).entries()) {
        yield* store.append({
          type: "project.status-updated",
          eventId: EventId.make("status-" + index),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: at,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload,
        });
      }
      yield* rebuild;
      const events = yield* readEvents;
      expect(events[1]?.payload).not.toContain("Earlier work.");
      expect(events[1]?.payload).toContain(latest.text);
      expect(events[2]?.payload).not.toContain(latest.text);
      expect((yield* readStatusUpdates(sql, key)).updates).toHaveLength(2);
      return events;
    }).pipe(Effect.provide(open()));
    yield* TestClock.adjust("30 days");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      expect(yield* runMigrations()).toEqual([]);
      expect(yield* readStatusUpdates(sql, key)).toEqual({ updates: [latest] });
      expect(yield* readStatusUpdates(sql, { ...key, before: 100 })).toEqual({ updates: [] });
      yield* sql`DELETE FROM projection_status_latest`;
      yield* rebuild;
      expect(yield* sql`SELECT sequence FROM projection_status_updates`).toEqual([]);
      expect(yield* readStatusUpdates(sql, key)).toEqual({ updates: [latest] });
      expect(yield* readEvents).toEqual(original);
      yield* projectStatusUpdate(sql, 4, { ...key, status: null });
      expect(yield* readStatusUpdates(sql, key)).toEqual({ updates: [] });
    }).pipe(Effect.provide(open()));
  }).pipe(Effect.provide(NodeServices.layer)),
);
