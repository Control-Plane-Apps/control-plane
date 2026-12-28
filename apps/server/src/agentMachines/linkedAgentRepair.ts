// @effect-diagnostics nodeBuiltinImport:off - copies one file before it is replaced.
/**
 * Writes everything into `remote-agents.json` without starting the server. For going back to an
 * older release after a crash, or when this one no longer starts: the file a crash leaves behind
 * misses the last minute and every waiting message.
 *
 * @module linkedAgentRepair
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeFS from "node:fs";

import { lockDatabaseOffline } from "../persistence/DatabaseRetentionOffline.ts";
import { makeLinkedAgentCopies } from "./linkedAgentCopies.ts";
import { makeLinkedAgentRows, makeRegistryWrite } from "./linkedAgentDatabase.ts";
import { RemoteAgentStoreError, storeFailure } from "./remoteAgentStoreError.ts";

/**
 * Null when the file is in charge anyway. Holds the database for itself, so it fails while a
 * server has it open, also one that is only starting, and none can start before it is done.
 */
export const writeLinkedAgentFile = Effect.fn("linkedAgents.writeFile")(function* (options: {
  readonly stateDir: string;
  readonly dbPath: string;
}) {
  const { stateDir, dbPath } = options;
  const sql = yield* SqlClient.SqlClient;
  yield* lockDatabaseOffline(dbPath);
  const [table] = yield* sql`SELECT 1 FROM sqlite_master
    WHERE type = 'table' AND name = 'linked_agent_store'`;
  if (!table) return null;
  const [store] = yield* sql<{ active: number }>`SELECT active FROM linked_agent_store
    WHERE id = 1`;
  if (store?.active !== 1) return null;

  const backup = `${stateDir}/linked-agents.before-repair.${DateTime.toEpochMillis(yield* DateTime.now)}`;
  const filePath = `${stateDir}/remote-agents.json`;
  yield* Effect.try({
    try: () => {
      if (NodeFS.existsSync(filePath)) NodeFS.copyFileSync(filePath, `${backup}.json`);
    },
    catch: storeFailure("back up remote-agents.json"),
  });
  // The repair changes these tables only. The whole database can be many gigabytes.
  yield* sql`ATTACH ${`${backup}.sqlite`} AS backup`;
  for (const name of ["linked_agents", "linked_agent_results", "linked_agent_store"])
    yield* sql.unsafe(`CREATE TABLE backup.${name} AS SELECT * FROM main.${name}`);
  yield* sql`DETACH backup`;

  const rows = makeLinkedAgentRows(sql);
  const copies = makeLinkedAgentCopies({
    sql,
    stateDir,
    rows,
    registryWrite: makeRegistryWrite(sql),
    onCopy: () => Effect.void,
  });
  // Joins what an older release left in the file first, as a start does.
  if (!(yield* copies.write("complete", "repair")))
    return yield* new RemoteAgentStoreError({
      detail: "remote-agents.json could not be written. The log above says why.",
    });
  const saved = yield* rows.read;
  return { agents: saved.records.length, unreadable: saved.unreadable.size, backup };
});
