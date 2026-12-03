import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthSessionId, MACHINE_PROJECT_LIST_TTL } from "@t3tools/contracts";
import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { EnvironmentAuth, type AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { expireProjectLists, readProjectLists, receiveProjectList } from "./projectListInbox.ts";
import { projectListProjection } from "./projectListProjection.ts";
import { makeRecord, TEST_NOW } from "./testFixtures.ts";

const list = { projects: [{ id: "p", name: "Project", mark: null }], threads: [] };
const update = { version: 1, sender: "mac", revision: 1, list };
const post = (body: unknown, session: Partial<AuthenticatedSession> = {}) =>
  receiveProjectList.pipe(
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(
        new Request("http://fixture/", {
          method: "POST",
          headers: { authorization: "Bearer fixture" },
          body: Schema.encodeSync(Schema.UnknownFromJsonString)(body),
        }),
      ),
    ),
    Effect.provide(
      Layer.mock(EnvironmentAuth)({
        authenticateHttpRequest: () =>
          Effect.succeed({
            sessionId: AuthSessionId.make("session-a"),
            method: "bearer-access-token",
            subject: "agent-machine:mac",
            scopes: ["orchestration:read", "orchestration:operate"],
            ...session,
          }),
      }),
    ),
    Effect.map((response) => response.status),
  );

it.effect(
  "authenticates the sender, isolates link lineages, and preserves deletion and expiry across restart",
  () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "machine-project-list-"));
      const filename = join(dir, "state.sqlite");
      try {
        yield* Effect.gen(function* () {
          yield* runMigrations();
          expect(yield* post(update, { method: "browser-session-cookie" })).toBe(403);
          expect(yield* post(update, { subject: "agent-tool" })).toBe(403);
          expect(yield* post(update, { scopes: ["orchestration:operate"] })).toBe(403);
          expect(yield* post(update, { subject: "agent-machine:other" })).toBe(403);
          expect(yield* post({ ...update, list: { ...list, messages: [] } })).toBe(400);
          expect(yield* post(update)).toBe(200);
          expect(yield* post(update)).toBe(409);
          expect(yield* post({ ...update, revision: 3, list: null })).toBe(200);
          expect(yield* post({ ...update, revision: 2 })).toBe(409);
          expect(yield* readProjectLists).toHaveLength(0);
          expect(yield* post(update, { sessionId: AuthSessionId.make("session-b") })).toBe(200);
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO agent_machine_link_renewals VALUES('session-a','session-child',NULL,'now')`;
          expect(yield* post(update, { sessionId: AuthSessionId.make("session-child") })).toBe(409);
        }).pipe(Effect.provide(Sqlite.layer({ filename })));
        yield* TestClock.adjust(MACHINE_PROJECT_LIST_TTL);
        yield* Effect.gen(function* () {
          expect(yield* readProjectLists).toHaveLength(0);
          yield* expireProjectLists;
          expect(yield* post(update, { sessionId: AuthSessionId.make("session-b") })).toBe(409);
        }).pipe(Effect.provide(Sqlite.layer({ filename })));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "projects only list fields, including owned mini workers and excluding destination and settled workers",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at,assistant_json) VALUES('p','Example','/SECRET_PATH','[]',${TEST_NOW},${TEST_NOW},'{"coordinatorThreadId":"coord","instructions":"SECRET_PROMPT"}')`;
      yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,model_selection_json,branch,created_at,updated_at,runtime_mode,interaction_mode) VALUES('coord','p','Plan','{"model":"SECRET_MODEL"}','SECRET_BRANCH',${TEST_NOW},${TEST_NOW},'full-access','default')`;
      yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at) VALUES('m','coord','user','SECRET_MESSAGE',0,${TEST_NOW},${TEST_NOW})`;
      for (const [id, creator, settled] of [
        ["Local worker", "coord", null],
        ["SECRET_UNRELATED", "different", null],
        ["SECRET_LOCAL_SETTLED", "coord", "settled"],
      ] as const) {
        yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,model_selection_json,created_at,updated_at,runtime_mode,interaction_mode,settled_override)
          VALUES(${id},'p',${id},'{}',${TEST_NOW},${TEST_NOW},'full-access','default',${settled})`;
        yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
          VALUES(${id},'thread',${id},1,'thread.created',${TEST_NOW},'user',json_object('createdByThreadId',${creator}),'{}')`;
      }
      const base = { homeProjectId: "p", creatorThreadId: "coord", state: "open" as const };
      const result = yield* projectListProjection("pc", [
        makeRecord({ ...base, title: "Review" }),
        makeRecord({ ...base, machineId: "pc", title: "SECRET_DUPLICATE" }),
        makeRecord({ ...base, state: "settled", title: "SECRET_SETTLED" }),
      ]);
      expect(result.threads.map((t) => t.title)).toEqual(["Plan", "Local worker", "Review"]);
      expect(Schema.encodeSync(Schema.UnknownFromJsonString)(result)).not.toContain("SECRET_");
      expect(Object.keys(result.threads[0]!).sort()).toEqual([
        "id",
        "lastActivity",
        "phase",
        "projectId",
        "role",
        "title",
      ]);
    }).pipe(Effect.provide(Sqlite.layerMemory())),
);
