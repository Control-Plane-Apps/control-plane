// @effect-diagnostics nodeBuiltinImport:off - works on one file under the SQLite write lock.
/**
 * Moves `remote-agents.json` into the database once. Everything happens in one transaction that
 * also switches the store on, so before its commit the file is in charge and after it the
 * database is. A kill at any point leaves the file as it was, and the next start begins again.
 *
 * @module linkedAgentImport
 */
import { RemoteAgentRecord } from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeFS from "node:fs";

import {
  fileDigest as digest,
  keepUnreadable,
  readUnreadable,
  unreadableRegistry,
} from "./linkedAgentCopies.ts";
import type { LinkedAgentRows } from "./linkedAgentDatabase.ts";
import { addLinkedAgentReports } from "./linkedAgentReports.ts";
import { canKeep } from "./linkedAgentRows.ts";
import { RemoteAgentStoreError, storeFailure } from "./remoteAgentStoreError.ts";

/**
 * The registry exactly as it was before the import. Only for repairing a bad import: it is out
 * of date from the first minute, so never rename it back by hand.
 */
export const UNTOUCHED_COPY = "remote-agents.before-database.json";

const Json = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeSync(Json);
const decodeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), agents: Schema.Array(Schema.Unknown) }),
  ),
);
const decodeRecord = Schema.decodeUnknownOption(RemoteAgentRecord);
const encodeRecord = Schema.encodeSync(Schema.fromJsonString(RemoteAgentRecord));

/** A real copy on disk, checked by reading it back. Replaces one from an earlier attempt. */
const keepUntouched = (stateDir: string, bytes: Buffer, now: number) => {
  const prefix = `${UNTOUCHED_COPY}.`;
  // Only written under this lock, so one found now was left by a killed server.
  for (const name of NodeFS.readdirSync(stateDir))
    if (name.startsWith(prefix) && name.endsWith(".copy.tmp"))
      NodeFS.rmSync(`${stateDir}/${name}`, { force: true });
  const target = `${stateDir}/${UNTOUCHED_COPY}`;
  const temp = `${stateDir}/${prefix}${process.pid}.${now}.copy.tmp`;
  try {
    NodeFS.writeFileSync(temp, bytes, { flush: true });
    NodeFS.renameSync(temp, target);
  } finally {
    NodeFS.rmSync(temp, { force: true });
  }
  if (digest(NodeFS.readFileSync(target)) !== digest(bytes))
    throw new Error("The untouched copy differs from remote-agents.json.");
};

export const importLinkedAgents = Effect.fn("linkedAgents.import")(function* (options: {
  readonly sql: SqlClient.SqlClient;
  readonly stateDir: string;
  readonly rows: LinkedAgentRows;
}) {
  const { sql, stateDir, rows } = options;
  const filePath = `${stateDir}/remote-agents.json`;
  const now = yield* DateTime.now;
  const at = DateTime.formatIso(now);
  // The file still is a complete copy of what was just imported.
  const switchOn = (hash: string | null, unreadable: readonly string[]) =>
    sql`UPDATE linked_agent_store SET active = 1, imported_at = ${at}, imported_hash = ${hash},
      import_error = NULL, unreadable = ${encodeJson(unreadable)},
      copy_kind = 'complete', copy_revision = revision, copy_hash = ${hash} WHERE id = 1`;

  const bytes = yield* Effect.try({
    try: () => (NodeFS.existsSync(filePath) ? NodeFS.readFileSync(filePath) : null),
    catch: storeFailure("read remote-agents.json"),
  });
  // An earlier version, or this one in a run whose import failed, set a list aside. Nobody was told.
  const aside = yield* Effect.try({
    try: () => readUnreadable(stateDir),
    catch: storeFailure("read remote-agents.json.unreadable"),
  });
  if (aside) yield* addLinkedAgentReports(sql, [unreadableRegistry(digest(aside))], at);
  if (bytes === null) return yield* switchOn(null, []);
  yield* Effect.try({
    try: () => keepUntouched(stateDir, bytes, DateTime.toEpochMillis(now)),
    catch: storeFailure("keep an untouched copy of remote-agents.json"),
  });

  const file = decodeFile(bytes.toString("utf8"));
  if (Option.isNone(file)) {
    yield* Effect.logWarning("remote-agents.json could not be read; starting empty", { filePath });
    yield* keepUnreadable(stateDir, bytes);
    yield* addLinkedAgentReports(sql, [unreadableRegistry(digest(bytes))], at);
    return yield* switchOn(digest(bytes), []);
  }

  const records: RemoteAgentRecord[] = [];
  const unreadable: string[] = [];
  const ids = new Set<string>();
  for (const [index, agent] of file.value.agents.entries()) {
    if (index % 50 === 49) yield* Effect.yieldNow;
    const record = decodeRecord(agent);
    if (Option.isNone(record) || !canKeep(record.value)) {
      unreadable.push(encodeJson(agent));
      continue;
    }
    if (ids.has(record.value.threadId))
      return yield* new RemoteAgentStoreError({
        detail: `remote-agents.json lists ${record.value.threadId} twice.`,
      });
    ids.add(record.value.threadId);
    records.push(record.value);
  }
  yield* rows.save(records);

  const saved = (yield* rows.read).records;
  if (saved.length !== records.length)
    return yield* new RemoteAgentStoreError({
      detail: `The import saved ${saved.length} of ${records.length} linked agents.`,
    });
  for (const [index, record] of records.entries()) {
    if (index % 50 === 49) yield* Effect.yieldNow;
    if (encodeRecord(saved[index]!) !== encodeRecord(record))
      return yield* new RemoteAgentStoreError({
        detail: `Linked agent ${record.threadId} changed during the import.`,
      });
  }
  if (unreadable.length > 0)
    yield* Effect.logWarning("some linked agents could not be read; their text is kept", {
      count: unreadable.length,
    });
  yield* switchOn(digest(bytes), unreadable);
  yield* Effect.logInfo("linked agents moved into the database", { count: records.length });
});
