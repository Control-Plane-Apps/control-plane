import { expect, it } from "@effect/vitest";
import * as Client from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ReceiptCaptureError, visitMoveReceipts } from "./projectMoveReceipts.ts";
import { historyWriter, portableId } from "./projectMoveRecords.ts";

const seed = (sql: SqlClient.SqlClient, all: number, matches: number, threads: number) =>
  Effect.gen(function* () {
    yield* sql`CREATE TABLE projection_threads (project_id TEXT, thread_id TEXT)`;
    yield* sql`CREATE TABLE orchestration_command_receipts (command_id TEXT PRIMARY KEY,
    aggregate_kind TEXT, aggregate_id TEXT, accepted_at TEXT, status TEXT, error TEXT)`;
    yield* sql`CREATE INDEX idx_orch_command_receipts_aggregate ON orchestration_command_receipts(aggregate_kind,aggregate_id)`;
    yield* sql`WITH RECURSIVE t(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM t WHERE n+1<${threads})
    INSERT INTO projection_threads SELECT 'home', 't'||n FROM t`;
    yield* sql`WITH RECURSIVE t(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM t WHERE n+1<${all})
    INSERT INTO orchestration_command_receipts SELECT printf('test:%09d',n),'thread',
    CASE WHEN n<${matches} THEN 't'||CAST(n%${threads} AS INTEGER) ELSE 'other' END,
    '2026-12-17T00:00:00.000Z','accepted',NULL FROM t`;
    yield* sql`INSERT INTO orchestration_command_receipts VALUES
    ('cp-status:one','project','home','2026-12-17T00:00:00.000Z','accepted',NULL),
    ('cp-schedule-run:one','project','home','2026-12-17T00:00:00.000Z','rejected','no'),
    ('cp-status:other','project','another','2026-12-17T00:00:00.000Z','accepted',NULL),
    ('excluded','project','home','2026-12-17T00:00:00.000Z','accepted',NULL),
    ('Ω','thread','t0','2026-12-17T00:00:00.000Z','accepted',NULL)`;
  });

it.live(
  "preserves 122 receipt pages, digest and scope, and releases temporary keys on failure",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seed(sql, 7521, 3200, 2);
      const reference = yield* sql<{
        commandId: string;
        aggregateKind: "project" | "thread";
        aggregateId: string;
        acceptedAt: string;
        status: "accepted" | "rejected";
        error: string | null;
      }>`
      SELECT command_id AS commandId, aggregate_kind AS aggregateKind, aggregate_id AS aggregateId,
        accepted_at AS acceptedAt, status, error FROM orchestration_command_receipts
      WHERE command_id>'' AND ((aggregate_kind='project' AND aggregate_id='home'
        AND (command_id GLOB 'cp-schedule-run:*' OR command_id GLOB 'cp-status:*'))
        OR (aggregate_kind='thread' AND aggregate_id IN
          (SELECT thread_id FROM projection_threads WHERE project_id='home'))) ORDER BY command_id`;
      const failed = yield* Effect.result(
        visitMoveReceipts(sql, "home", () => Effect.fail("stop")),
      );
      expect(failed._tag).toBe("Failure");
      const expected = historyWriter(),
        actual = historyWriter();
      const portable = (rows: readonly (typeof reference)[number][]) =>
        rows.map((r) => (r.aggregateKind === "project" ? { ...r, aggregateId: portableId } : r));
      for (let i = 0; i < reference.length; i += 128)
        yield* expected.page({ receipts: portable(reference.slice(i, i + 128)) });
      let last = 0;
      yield* visitMoveReceipts(
        sql,
        "home",
        (rows) => actual.page({ receipts: portable(rows) }),
        (done, total) => {
          expect(total).toBe(3203);
          expect(done).toBeGreaterThanOrEqual(last);
          last = done;
        },
      );
      expect(last).toBe(reference.length);
      expect(actual.finish()).toEqual(expected.finish());
      expect(
        yield* sql`SELECT name FROM sqlite_temp_master WHERE name='move_receipt_keys'`,
      ).toHaveLength(0);
    }).pipe(Effect.provide(Client.layer({ filename: ":memory:" }))),
);

it.live("fails with a tagged error when receipts disappear during capture", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seed(sql, 1200, 1200, 1);
    const failed = yield* Effect.result(
      visitMoveReceipts(sql, "home", () => sql`DELETE FROM orchestration_command_receipts`),
    );
    expect(failed._tag).toBe("Failure");
    if (failed._tag === "Failure") {
      expect(failed.failure).toBeInstanceOf(ReceiptCaptureError);
      expect(failed.failure).toMatchObject({
        _tag: "ReceiptCaptureError",
        message: "Project receipts changed during capture.",
      });
    }
    expect(
      yield* sql`SELECT name FROM sqlite_temp_master WHERE name='move_receipt_keys'`,
    ).toHaveLength(0);
  }).pipe(Effect.provide(Client.layer({ filename: ":memory:" }))),
);
