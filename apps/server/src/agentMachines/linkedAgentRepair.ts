/**
 * Writes everything into `remote-agents.json` without starting the server. For going back to an
 * older release after a crash, or when this one no longer starts: the file a crash leaves behind
 * misses the last minute and every waiting message.
 *
 * @module linkedAgentRepair
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { makeLinkedAgentCopies } from "./linkedAgentCopies.ts";
import { makeLinkedAgentRows, makeRegistryWrite } from "./linkedAgentDatabase.ts";
import { RemoteAgentStoreError } from "./remoteAgentStoreError.ts";

/** Null when the file is in charge anyway. Needs a server that is stopped and stays stopped. */
export const writeLinkedAgentFile = Effect.fn("linkedAgents.writeFile")(function* (
  stateDir: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [table] = yield* sql`SELECT 1 FROM sqlite_master
    WHERE type = 'table' AND name = 'linked_agent_store'`;
  if (!table) return null;
  const readStore = sql<{ active: number; kind: string | null; current: number }>`
    SELECT active, copy_kind AS kind, copy_revision = revision AS current
    FROM linked_agent_store WHERE id = 1`;
  if ((yield* readStore)[0]?.active !== 1) return null;
  const rows = makeLinkedAgentRows(sql);
  const copies = makeLinkedAgentCopies({
    sql,
    stateDir,
    rows,
    registryWrite: makeRegistryWrite(sql),
    onCopy: () => Effect.void,
  });
  // Joins what an older release left in the file first, as a start does.
  yield* copies.write("complete", "repair");
  const [store] = yield* readStore;
  if (store?.kind !== "complete" || store.current !== 1)
    return yield* new RemoteAgentStoreError({
      detail: "remote-agents.json could not be written. The log above says why.",
    });
  const saved = yield* rows.read;
  return { agents: saved.records.length, unreadable: saved.unreadable.size };
});
