import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";
import migrate from "./063_ProjectStatusKinds.ts";

const json = Schema.fromJsonString(Schema.Unknown);
const encode = Schema.encodeSync(json);
const decode = Schema.decodeUnknownSync(json);

it.layer(NodeSqliteClient.layerMemory())("063_ProjectStatusKinds", (it) => {
  it.effect(
    "maps historical rows exactly once, preserving extra fields, unknown records and ordering",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 62 });
        const at = "2026-11-01T00:00:00.000Z";
        const base = { title: "Work", summary: "Call Anna", updatedAt: at };
        const rows = [
          {
            ...base,
            id: "ask",
            state: "needs-you",
            decision: { question: "Ship?", recommendation: "Ship", openedAt: at },
          },
          { ...base, id: "call", state: "needs-you", extra: "preserve" },
          { ...base, id: "build", state: "working" },
          { ...base, id: "queue", state: "queued" },
          { ...base, id: "done", state: "done" },
          { future: true },
        ];
        yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at,assistant_json) VALUES('p','P','/p','[]',${at},${at},${encode({ extra: 1, statuses: rows })})`;
        yield* runMigrations({ toMigrationInclusive: 63 });
        const read = sql<{
          assistant_json: string;
        }>`SELECT assistant_json FROM projection_projects WHERE project_id='p'`;
        const first = (yield* read)[0]!.assistant_json;
        const kinds = ["decide", "your-move", "in-progress", "queued", "done"];
        assert.deepEqual(decode(first), {
          extra: 1,
          statuses: rows.map((row, i) =>
            kinds[i]
              ? {
                  ...row,
                  kind: kinds[i],
                  kindSince: at,
                  ...(i === 1 ? { action: base.summary } : {}),
                }
              : row,
          ),
        });
        yield* migrate;
        assert.strictEqual((yield* read)[0]!.assistant_json, first);
      }),
  );
});
