import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import { ProjectAssistant, ProjectId, ThreadId } from "@cp/contracts";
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
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
