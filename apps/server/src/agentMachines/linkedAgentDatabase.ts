// @effect-diagnostics nodeBuiltinImport:off - the import works on one file under the SQLite write lock.
/**
 * Linked agents in the database, for `RemoteAgentStore`. Switched off: nothing in this release
 * asks for the import, so `remote-agents.json` stays in charge. A database that a later release
 * already switched on is used as it is, which makes going back to this one safe.
 *
 * @module linkedAgentDatabase
 */
import type { RemoteAgentRecord } from "@cp/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeFS from "node:fs";

import { importLinkedAgents, UNTOUCHED_COPY } from "./linkedAgentImport.ts";
import { urgentChange, type UrgentChange } from "./linkedAgentCopy.ts";
import { makeLinkedAgentCopies } from "./linkedAgentCopies.ts";
import { changeLinkedAgentReports } from "./linkedAgentReports.ts";
import { fromRows, toRows } from "./linkedAgentRows.ts";
import {
  describeFailure,
  isRemoteAgentStoreError,
  RemoteAgentStoreError,
  storeFailure,
} from "./remoteAgentStoreError.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long the file from before the import stays, and how long a removed agent keeps its row. */
export const LINKED_AGENT_KEEP_DAYS = 30;

interface Entry {
  readonly record: RemoteAgentRecord;
  readonly position: number;
}

/** The saved agents as of one revision. Never changed in place. */
export interface Saved {
  readonly revision: number;
  readonly checkedAt: number;
  readonly entries: ReadonlyMap<string, Entry>;
  readonly records: readonly RemoteAgentRecord[];
  /** Agents only another version can read. They are kept, never listed and never replaced. */
  readonly unreadable: ReadonlyMap<string, { readonly position: number }>;
}

interface AgentRow {
  readonly thread_id: string;
  readonly position: number;
  readonly revision: number;
  readonly removed_at: string | null;
  readonly record: string;
  readonly results: string;
}

const NOTHING: Saved = {
  revision: 0,
  checkedAt: 0,
  entries: new Map(),
  records: [],
  unreadable: new Map(),
};

/** Reads and writes the rows. Writes need the caller's transaction, with the write lock taken. */
export const makeLinkedAgentRows = (sql: SqlClient.SqlClient) => {
  let memory = NOTHING;

  const apply = Effect.fnUntraced(function* (base: Saved, rows: readonly AgentRow[], now: number) {
    const entries = new Map(base.entries);
    const unreadable = new Map(base.unreadable);
    let revision = base.revision;
    for (const [index, row] of rows.entries()) {
      if (index % 50 === 49) yield* Effect.yieldNow;
      revision = Math.max(revision, row.revision);
      entries.delete(row.thread_id);
      unreadable.delete(row.thread_id);
      if (row.removed_at !== null) continue;
      const record = fromRows(row.record, row.results);
      if (Option.isSome(record))
        entries.set(row.thread_id, { record: record.value, position: row.position });
      else {
        unreadable.set(row.thread_id, { position: row.position });
        yield* Effect.logWarning("a linked agent's saved record could not be read", {
          threadId: row.thread_id,
        });
      }
    }
    const records = [...entries.values()]
      .sort((left, right) => left.position - right.position)
      .map((entry) => entry.record);
    return { revision, checkedAt: now, entries, records, unreadable } satisfies Saved;
  });

  const read = Effect.gen(function* () {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    // Rows of removed agents go away in the end. A list this old may have missed one.
    const base = now - memory.checkedAt < DAY_MS ? memory : NOTHING;
    const nested = Option.isSome(yield* Effect.serviceOption(sql.transactionService));
    // One statement, so agents and results always belong together. Every write gives the rows it
    // touches a new revision, so nothing newer means nothing changed, whichever server wrote.
    const select = sql<AgentRow>`SELECT thread_id, position, revision, removed_at, record,
      (SELECT json_group_array(json_array(r.position, r.result_id, r.assignment, r.placement))
        FROM linked_agent_results r WHERE r.thread_id = a.thread_id) AS results
      FROM linked_agents a WHERE revision > ${base.revision}`;
    // A statement on its own may pause once it has the connection and then run inside another
    // caller's open transaction. In a transaction of its own it sees only finished saves.
    const rows = yield* nested ? select : sql.withTransaction(select);
    const next = rows.length === 0 ? { ...base, checkedAt: now } : yield* apply(base, rows, now);
    // Inside the caller's transaction these rows may still be undone, so only it may see them.
    if (!nested) memory = next;
    return next;
  }).pipe(Effect.mapError(storeFailure("read")));

  const nextRevision = sql<{ revision: number; kind: string | null; copied: number | null }>`
    UPDATE linked_agent_store SET revision = revision + 1 WHERE id = 1
    RETURNING revision, copy_kind AS kind, copy_revision AS copied`.pipe(
    Effect.flatMap((rows) =>
      rows[0]
        ? Effect.succeed(rows[0])
        : Effect.fail(new RemoteAgentStoreError({ detail: "The linked-agent store is missing." })),
    ),
  );

  const saveResults = Effect.fnUntraced(function* (
    previous: RemoteAgentRecord | undefined,
    next: RemoteAgentRecord,
    revision: number,
  ) {
    const id = next.threadId;
    const before = previous ? toRows(previous).results : [];
    // A removed agent's row may still have results from its earlier life.
    if (!previous) yield* sql`DELETE FROM linked_agent_results WHERE thread_id = ${id}`;
    const after = toRows(next).results;
    const kept = new Set(after.map((row) => row[0]));
    for (const [resultId] of before)
      if (!kept.has(resultId))
        yield* sql`DELETE FROM linked_agent_results
          WHERE thread_id = ${id} AND result_id = ${resultId}`;
    for (const [position, [resultId, assignment, placement]] of after.entries()) {
      const old = before[position];
      if (old?.[0] === resultId && old[1] === assignment && old[2] === placement) continue;
      yield* sql`INSERT INTO linked_agent_results
        (thread_id, result_id, position, revision, assignment, placement)
        VALUES (${id}, ${resultId}, ${position}, ${revision}, ${assignment}, ${placement})
        ON CONFLICT (thread_id, result_id) DO UPDATE SET position = excluded.position,
          assignment = excluded.assignment, placement = excluded.placement`;
    }
  });

  // What the file says about an agent, kept from its first change after that copy was written.
  const keepCopied = (copied: number) => sql`copied = CASE
    WHEN copied IS NULL AND removed_at IS NULL AND linked_agents.revision <= ${copied}
    THEN linked_agents.record ELSE copied END`;

  const saveAgent = Effect.fnUntraced(function* (
    previous: RemoteAgentRecord | undefined,
    next: RemoteAgentRecord,
    position: number,
    revision: number,
    copied: number,
  ) {
    yield* saveResults(previous, next, revision);
    yield* sql`INSERT INTO linked_agents (thread_id, project_id, machine_id, creator_thread_id,
        state, manager, held, queued, ended_at, position, revision, removed_at, record)
      VALUES (${next.threadId}, ${next.homeProjectId}, ${next.machineId}, ${next.creatorThreadId},
        ${next.state}, ${next.manager === true ? 1 : 0}, ${next.waitId != null ? 1 : 0},
        ${next.queuedSends.length > 0 ? 1 : 0}, ${next.endedAt}, ${position}, ${revision}, NULL,
        ${toRows(next).record})
      ON CONFLICT (thread_id) DO UPDATE SET ${keepCopied(copied)}, project_id = excluded.project_id,
        machine_id = excluded.machine_id, creator_thread_id = excluded.creator_thread_id,
        state = excluded.state, manager = excluded.manager, held = excluded.held,
        queued = excluded.queued, ended_at = excluded.ended_at, position = excluded.position,
        revision = excluded.revision, removed_at = NULL, record = excluded.record`;
  });

  const sameRows = (left: RemoteAgentRecord, right: RemoteAgentRecord) => {
    if (left === right) return true;
    const [a, b] = [toRows(left), toRows(right)];
    return (
      a.record === b.record &&
      a.results.length === b.results.length &&
      a.results.every((row, index) => row.every((part, at) => part === b.results[index]![at]))
    );
  };

  /**
   * Makes `next` the whole list, in this order, and writes only the agents that differ.
   * `beforeRunning` gets the list as it was, before the first change after a complete copy, and
   * says whether the file now has exactly that.
   */
  const save = Effect.fnUntraced(
    function* (
      next: readonly RemoteAgentRecord[],
      beforeRunning?: (saved: Saved) => Effect.Effect<boolean>,
    ) {
      const saved = yield* read;
      for (const { threadId } of next) {
        if (saved.entries.has(threadId)) continue;
        const unread = yield* sql`SELECT 1 FROM linked_agent_store s, json_each(s.unreadable) agent
        WHERE s.id = 1 AND json_extract(agent.value, '$.threadId') = ${threadId}`;
        if (saved.unreadable.has(threadId) || unread.length > 0)
          return yield* new RemoteAgentStoreError({
            detail: "The linked agent's saved record cannot be read, so it was not replaced.",
          });
      }
      // Positions only grow, so an agent put at the end leaves the others alone.
      let end = -1;
      for (const { position } of [...saved.entries.values(), ...saved.unreadable.values()])
        end = Math.max(end, position);
      let last = -1;
      const changes: { record: RemoteAgentRecord; position: number }[] = [];
      for (const record of next) {
        const entry = saved.entries.get(record.threadId);
        const position = entry && entry.position > last ? entry.position : ++end;
        last = position;
        if (entry?.position !== position || !sameRows(entry.record, record))
          changes.push({ record, position });
      }
      const kept = new Set(next.map((record) => record.threadId));
      const removed = [...saved.entries.keys()].filter((id) => !kept.has(id));
      if (changes.length + removed.length === 0)
        return { revision: saved.revision, changed: false, urgent: [] };
      const { revision, kind, copied } = yield* nextRevision;
      const written = kind !== "paused" && beforeRunning ? yield* beforeRunning(saved) : false;
      const inFile = written ? saved.revision : (copied ?? -1);
      const urgent: UrgentChange[] = [];
      for (const { record, position } of changes) {
        const previous = saved.entries.get(record.threadId)?.record;
        yield* saveAgent(previous, record, position, revision, inFile);
        const reason = urgentChange(previous, record);
        if (reason) urgent.push(reason);
      }
      const now = DateTime.formatIso(yield* DateTime.now);
      for (const id of removed)
        yield* sql`UPDATE linked_agents SET ${keepCopied(inFile)}, removed_at = ${now},
          revision = ${revision} WHERE thread_id = ${id}`;
      return { revision, changed: true, urgent };
    },
    Effect.mapError((cause) =>
      isRemoteAgentStoreError(cause) ? cause : storeFailure("write")(cause),
    ),
  );

  return { read, save };
};
export type LinkedAgentRows = ReturnType<typeof makeLinkedAgentRows>;

/** Runs `work` in a transaction that already holds the SQLite write lock. */
export type RegistryWrite = <A, E, R>(
  work: Effect.Effect<A, E, R>,
) => Effect.Effect<A, RemoteAgentStoreError, R>;

export const makeRegistryWrite =
  (sql: SqlClient.SqlClient): RegistryWrite =>
  (work) =>
    sql
      .withTransaction(
        sql`UPDATE project_move_fences SET move_id=move_id WHERE 0`.pipe(Effect.andThen(work)),
      )
      .pipe(
        Effect.mapError((cause) =>
          isRemoteAgentStoreError(cause) ? cause : storeFailure("write registry")(cause),
        ),
      );

/** The database store when it is switched on, or null while the file is in charge. */
export const openLinkedAgentDatabase = Effect.fnUntraced(function* (options: {
  readonly sql: SqlClient.SqlClient;
  readonly stateDir: string;
  readonly registryWrite: RegistryWrite;
  /** Import `remote-agents.json` and switch over when that has not happened yet. */
  readonly switchOn: boolean;
  readonly onCopy: (reason: string, bytes: number) => Effect.Effect<void>;
  /** Only tests leave a copy out, to show what it is there for. */
  readonly withoutUrgent?: readonly UrgentChange[] | undefined;
}) {
  const { sql, stateDir, registryWrite } = options;
  const isActive = sql<{
    active: number;
  }>`SELECT active FROM linked_agent_store WHERE id = 1`.pipe(
    Effect.map((rows) => rows[0]?.active === 1),
    // Falling back to the file here could bring an old list back to life.
    Effect.orDie,
  );
  const rows = makeLinkedAgentRows(sql);
  if (!(yield* isActive)) {
    if (!options.switchOn) return null;
    yield* registryWrite(
      // Another server may have finished the import while this one waited for the lock.
      Effect.flatMap(isActive, (done) =>
        done ? Effect.void : Effect.asVoid(importLinkedAgents({ sql, stateDir, rows })),
      ),
    ).pipe(
      // A failed COMMIT is a defect, not a typed error.
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        Effect.fnUntraced(function* (cause) {
          const error = Cause.squash(cause);
          const detail = describeFailure(error);
          yield* Effect.logError(
            "linked agents stay in remote-agents.json for this run; the import is tried again at the next start",
            { detail, cause: error },
          );
          yield* sql`UPDATE linked_agent_store SET import_error = ${detail}
            WHERE id = 1 AND active = 0`.pipe(Effect.ignore);
        }),
      ),
    );
    // The commit decides, whatever was reported about it.
    if (!(yield* isActive)) return null;
  }

  const strict = Effect.gen(function* () {
    const unreadable = new RemoteAgentStoreError({
      detail: "Recover the unreadable linked-agent registry before moving a coordinator.",
    });
    const [store] = yield* sql<{ clean: number }>`SELECT unreadable = '[]' AS clean
      FROM linked_agent_store WHERE id = 1`.pipe(Effect.mapError(() => unreadable));
    const saved = yield* rows.read;
    if (
      store?.clean !== 1 ||
      saved.unreadable.size > 0 ||
      NodeFS.existsSync(`${stateDir}/remote-agents.json.unreadable`)
    )
      return yield* unreadable;
    return [...saved.records];
  });

  const cleanUp = Effect.gen(function* () {
    const before = DateTime.formatIso(
      DateTime.subtract(yield* DateTime.now, { days: LINKED_AGENT_KEEP_DAYS }),
    );
    yield* registryWrite(
      Effect.gen(function* () {
        yield* sql`DELETE FROM linked_agent_results WHERE thread_id IN
          (SELECT thread_id FROM linked_agents WHERE removed_at < ${before})`;
        yield* sql`DELETE FROM linked_agents WHERE removed_at < ${before}`;
        yield* changeLinkedAgentReports(sql, (reports) => {
          const kept = reports.filter((report) => !report.seen || report.at >= before);
          return kept.length === reports.length ? reports : kept;
        });
      }),
    );
    // Still needed for a repair while anything about the import is open.
    const [settled] = yield* sql`SELECT 1 FROM linked_agent_store WHERE id = 1
      AND imported_at < ${before} AND unreadable = '[]' AND reports = '[]'`;
    const copy = `${stateDir}/${UNTOUCHED_COPY}`;
    if (!settled || !NodeFS.existsSync(copy)) return;
    yield* Effect.try(() => NodeFS.rmSync(copy));
    yield* Effect.logInfo("removed the linked-agent file kept from before the import", { copy });
  }).pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      (cause) =>
        Effect.logWarning("could not clean up old linked-agent data", {
          cause: Cause.squash(cause),
        }),
    ),
  );
  const copies = makeLinkedAgentCopies({
    sql,
    stateDir,
    rows,
    registryWrite,
    onCopy: options.onCopy,
  });
  yield* copies.start;
  yield* rows.read;
  yield* cleanUp.pipe(Effect.repeat(Schedule.spaced("1 day")), Effect.forkScoped);

  return {
    load: Effect.map(rows.read, (saved) => [...saved.records]),
    loadForMove: strict,
    save: (next: readonly RemoteAgentRecord[]) =>
      rows.save(next, copies.beforeRunning).pipe(
        Effect.map((saved) => ({
          ...saved,
          urgent: saved.urgent.filter((change) => !options.withoutUrgent?.includes(change)),
        })),
      ),
    afterSave: copies.afterSave,
    copyFailing: copies.failing,
    unreadableRows: Effect.map(rows.read, (saved) => new Set(saved.unreadable.keys())),
  };
});
