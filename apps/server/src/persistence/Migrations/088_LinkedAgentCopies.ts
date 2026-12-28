import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * What `remote-agents.json` has while the database is in charge; see
 * `agentMachines/linkedAgentCopies.ts`. The release before this one saves to the same tables and
 * knows none of this, so every column may stay empty and triggers fill them, whichever release saves.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The store knows two copies: `copy_*` is the last one known to be in place, `next_copy_*` one
  // that may be. Until an agent changes, a copy has it as it is here. From then on `copied` and
  // `next_copied` hold the record that copy has.
  yield* sql`ALTER TABLE linked_agents ADD COLUMN copied TEXT`;
  yield* sql`ALTER TABLE linked_agents ADD COLUMN next_copied TEXT`;
  yield* sql`ALTER TABLE linked_agent_store ADD COLUMN next_copy_kind TEXT`;
  yield* sql`ALTER TABLE linked_agent_store ADD COLUMN next_copy_revision INTEGER`;
  // The store's revision when a result came in, so also whether a copy lists it.
  yield* sql`ALTER TABLE linked_agent_results ADD COLUMN revision INTEGER`;
  yield* sql`CREATE TRIGGER IF NOT EXISTS linked_agents_keep_copied
    AFTER UPDATE OF record, removed_at ON linked_agents
    WHEN OLD.removed_at IS NULL AND NEW.revision > OLD.revision
    BEGIN
      UPDATE linked_agents SET
        copied = CASE WHEN copied IS NULL AND OLD.revision <=
          (SELECT copy_revision FROM linked_agent_store WHERE id = 1)
          THEN OLD.record ELSE copied END,
        next_copied = CASE WHEN next_copied IS NULL AND OLD.revision <=
          (SELECT next_copy_revision FROM linked_agent_store WHERE id = 1)
          THEN OLD.record ELSE next_copied END
      WHERE thread_id = NEW.thread_id;
    END`;
  yield* sql`CREATE TRIGGER IF NOT EXISTS linked_agent_results_revision
    AFTER INSERT ON linked_agent_results WHEN NEW.revision IS NULL
    BEGIN
      UPDATE linked_agent_results
        SET revision = (SELECT revision FROM linked_agent_store WHERE id = 1)
        WHERE thread_id = NEW.thread_id AND result_id = NEW.result_id;
    END`;
});
