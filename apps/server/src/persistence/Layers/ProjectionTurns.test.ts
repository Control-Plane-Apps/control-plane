import { ThreadId } from "@cp/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { type ProjectionTurn, ProjectionTurnRepository } from "../Services/ProjectionTurns.ts";
import { ProjectionTurnRepositoryLive } from "./ProjectionTurns.ts";
import { SqlitePersistenceMemory } from "./Sqlite.ts";

const layer = it.layer(
  ProjectionTurnRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)),
);

const insertTurn = Effect.fn(function* (row: {
  readonly thread: string;
  readonly turn: string | null;
  readonly state: string;
  readonly second?: number;
  readonly count?: number;
  readonly files?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const count = row.count ?? null;
  const at = `2026-01-01T00:00:0${row.second ?? 0}.000Z`;
  const files =
    row.files ??
    (count === null
      ? "[]"
      : `[{"path":"src/${row.turn}.ts","kind":"modified","additions":${count},"deletions":1}]`);
  yield* sql`
    INSERT INTO projection_turns (
      thread_id, turn_id, pending_message_id, source_proposed_plan_thread_id,
      source_proposed_plan_id, assistant_message_id, state, requested_at, started_at,
      completed_at, checkpoint_turn_count, checkpoint_ref, checkpoint_status, checkpoint_files_json
    ) VALUES (
      ${row.thread}, ${row.turn}, ${`message-${row.turn}`}, 'plan-thread', 'plan',
      ${`answer-${row.turn}`}, ${row.state}, ${at}, ${at}, ${count === null ? null : at}, ${count},
      ${count === null ? null : `ref-${row.turn}`}, ${count === null ? null : "ready"}, ${files}
    )`;
});

/** The new read must equal the full read filtered in memory; returns the turn ids. */
const runningTurnIds = Effect.fn(function* (thread: string) {
  const turns = yield* ProjectionTurnRepository;
  const threadId = ThreadId.make(thread);
  const running = yield* turns.listRunningByThreadId({ threadId });
  const all = yield* turns.listByThreadId({ threadId });
  assert.deepStrictEqual<ReadonlyArray<ProjectionTurn>>(
    running,
    all.filter((turn) => turn.turnId !== null && turn.state === "running"),
  );
  return running.map((turn) => String(turn.turnId));
});

layer("ProjectionTurnRepository.listRunningByThreadId", (it) => {
  it.effect("returns nothing for a thread without turns or without running turns", () =>
    Effect.gen(function* () {
      yield* insertTurn({ thread: "finished", turn: "done", state: "completed", count: 1 });
      assert.deepStrictEqual(yield* runningTurnIds("empty"), []);
      assert.deepStrictEqual(yield* runningTurnIds("finished"), []);
    }),
  );

  it.effect("returns one running turn among every other kind of row", () =>
    Effect.gen(function* () {
      const thread = "mixed";
      for (const [index, state] of ["completed", "error", "interrupted", "pending"].entries()) {
        yield* insertTurn({ thread, turn: `${state}-counted`, state, count: index + 1 });
        yield* insertTurn({ thread, turn: `${state}-uncounted`, state });
      }
      for (const state of ["pending", "running", "completed", "error", "interrupted"]) {
        yield* insertTurn({ thread, turn: null, state });
      }
      yield* insertTurn({ thread: "mixed-other", turn: "other", state: "running", count: 1 });
      yield* insertTurn({ thread, turn: "live", state: "running", count: 9 });
      assert.deepStrictEqual(yield* runningTurnIds(thread), ["live"]);
      const [live] = yield* (yield* ProjectionTurnRepository).listRunningByThreadId({
        threadId: ThreadId.make(thread),
      });
      assert.deepStrictEqual(live?.checkpointFiles, [
        { path: "src/live.ts", kind: "modified", additions: 9, deletions: 1 },
      ]);
    }),
  );

  it.effect("keeps the order of the full read for several running turns", () =>
    Effect.gen(function* () {
      const thread = "several";
      const state = "running";
      yield* insertTurn({ thread, turn: "b", state, second: 3 });
      yield* insertTurn({ thread, turn: "a", state, second: 3 });
      yield* insertTurn({ thread, turn: "z", state, second: 2 });
      yield* insertTurn({ thread, turn: "c", state, second: 1, count: 5 });
      yield* insertTurn({ thread, turn: "d", state, second: 4, count: 2 });
      assert.deepStrictEqual(yield* runningTurnIds(thread), ["d", "c", "z", "a", "b"]);
    }),
  );

  it.effect("does not decode the file lists of finished turns", () =>
    Effect.gen(function* () {
      const turns = yield* ProjectionTurnRepository;
      const thread = "damaged";
      const threadId = ThreadId.make(thread);
      yield* insertTurn({ thread, turn: "old", state: "completed", count: 1, files: "{" });
      yield* insertTurn({ thread, turn: "live", state: "running" });
      assert.strictEqual(
        (yield* Effect.flip(turns.listByThreadId({ threadId })))._tag,
        "PersistenceDecodeError",
      );
      assert.deepStrictEqual(
        (yield* turns.listRunningByThreadId({ threadId })).map((turn) => String(turn.turnId)),
        ["live"],
      );
    }),
  );
});
