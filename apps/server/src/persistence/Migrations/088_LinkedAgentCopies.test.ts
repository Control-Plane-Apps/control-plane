import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { januaryAgent, januaryResult } from "../../agentMachines/linkedAgentJanuary.testHelper.ts";
import { runMigrations } from "../Migrations.ts";

it.effect("adds to 087 without changing its rows, and the release with 087 can still save", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const save = (id: string, revision: number, record: string) =>
      Effect.andThen(
        sql`UPDATE linked_agent_store SET revision = ${revision}`,
        sql.unsafe(januaryAgent, [
          id,
          "project",
          "office",
          "coordinator",
          "open",
          0,
          0,
          0,
          null,
          0,
          revision,
          record,
        ]),
      );
    const result = (id: string) => sql.unsafe(januaryResult, ["a", id, 0, null, null]);

    yield* runMigrations({ toMigrationInclusive: 87 });
    yield* save("a", 1, "one");
    yield* result("before");
    expect(yield* runMigrations({ toMigrationInclusive: 88 })).toEqual([[88, "LinkedAgentCopies"]]);
    expect(yield* sql`SELECT record, copied, next_copied FROM linked_agents`).toEqual([
      { record: "one", copied: null, next_copied: null },
    ]);

    // Without a copy there is nothing to keep.
    yield* save("a", 2, "two");
    expect(yield* sql`SELECT copied, next_copied FROM linked_agents`).toEqual([
      { copied: null, next_copied: null },
    ]);
    // One is in place, and a later one may be.
    yield* sql`UPDATE linked_agent_store SET copy_revision = 2`;
    yield* save("a", 3, "three");
    yield* sql`UPDATE linked_agent_store SET next_copy_revision = 3`;
    yield* save("a", 4, "four");
    yield* save("a", 5, "five");
    yield* save("b", 6, "new");
    yield* sql`UPDATE linked_agents SET removed_at = 'now', revision = 7 WHERE thread_id = 'b'`;
    expect(
      yield* sql`SELECT thread_id, record, copied, next_copied FROM linked_agents ORDER BY thread_id`,
    ).toEqual([
      { thread_id: "a", record: "five", copied: "two", next_copied: "three" },
      { thread_id: "b", record: "new", copied: null, next_copied: null },
    ]);

    yield* result("after");
    expect(
      yield* sql`SELECT result_id, revision FROM linked_agent_results ORDER BY result_id`,
    ).toEqual([
      { result_id: "after", revision: 6 },
      { result_id: "before", revision: null },
    ]);

    // The release with 087 opens the same database.
    expect(yield* runMigrations({ toMigrationInclusive: 87 })).toEqual([]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
