// @effect-diagnostics nodeBuiltinImport:off - replaces one file under the SQLite write lock.
/**
 * Keeps `remote-agents.json` fit for an older release while the database is in charge, and takes
 * in what an older release left there. The database is the truth; the file is its copy.
 *
 * @module linkedAgentCopies
 */
import { RemoteAgentRecord, type LinkedAgentDifference } from "@cp/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

import { copyBytes, readCopyMark, type CopyKind } from "./linkedAgentCopy.ts";
import type { LinkedAgentRows, RegistryWrite, Saved } from "./linkedAgentDatabase.ts";
import { adoptAgent, difference, mergeAgent, type Difference } from "./linkedAgentMerge.ts";
import { addLinkedAgentReports } from "./linkedAgentReports.ts";
import { canKeep, fromRows, toRows } from "./linkedAgentRows.ts";
import { RemoteAgentStoreError, storeFailure } from "./remoteAgentStoreError.ts";

const COPY_EVERY_MS = 60_000;
/** After this many failures in a row the app says so. */
const FAILURES_SHOWN = 3;
/** Lost and settled agents leave an older release's list after this long. */
const EXPIRES_MS = 7 * 24 * 60 * 60 * 1000;

const Json = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeSync(Json);
const decodeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), agents: Schema.Array(Schema.Unknown) }),
  ),
);
const decodeRecord = Schema.decodeUnknownOption(RemoteAgentRecord);
const decodeId = Schema.decodeUnknownOption(Schema.Struct({ threadId: Schema.String }));
const decodeTexts = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

export const fileDigest = (bytes: Buffer) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

interface CopyState {
  readonly revision: number;
  readonly copy_kind: CopyKind | null;
  readonly copy_revision: number | null;
  readonly copy_hash: string | null;
}

/** A copy still being written when its server was killed. A running server keeps its own. */
const removeLeftovers = (stateDir: string) => {
  for (const name of NodeFS.readdirSync(stateDir)) {
    const pid = /^remote-agents\.json\.(\d+)\.\d+\.copy\.tmp$/.exec(name)?.[1];
    if (!pid) continue;
    try {
      if (Number(pid) !== process.pid) process.kill(Number(pid), 0);
      else NodeFS.rmSync(`${stateDir}/${name}`, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH")
        NodeFS.rmSync(`${stateDir}/${name}`, { force: true });
    }
  }
};

export const makeLinkedAgentCopies = (options: {
  readonly sql: SqlClient.SqlClient;
  readonly stateDir: string;
  readonly rows: LinkedAgentRows;
  readonly registryWrite: RegistryWrite;
  readonly onCopy: (reason: string, bytes: number) => Effect.Effect<void>;
}) => {
  const { sql, stateDir, rows, registryWrite } = options;
  const filePath = `${stateDir}/remote-agents.json`;
  const writing = Semaphore.makeUnsafe(1);
  const wake = Latch.makeUnsafe(false);
  /** The file as it was when it was last known to need no merge. */
  let seen: string | null = null;
  let hold: number | null = null;
  let changed = false;
  let failures = 0;

  const signature = () => {
    const stat = NodeFS.statSync(filePath, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}` : "missing";
  };
  const readState = sql<CopyState>`SELECT revision, copy_kind, copy_revision, copy_hash
    FROM linked_agent_store WHERE id = 1`.pipe(
    Effect.flatMap((found) =>
      found[0]
        ? Effect.succeed(found[0])
        : Effect.fail(new RemoteAgentStoreError({ detail: "The linked-agent store is missing." })),
    ),
  );

  /** The bytes an older release wrote, or null when the file holds nothing new. */
  const readForeign = Effect.fnUntraced(function* (state: CopyState) {
    const found = yield* Effect.try({
      try: () => {
        const now = signature();
        if (now === seen) return null;
        if (now === "missing") return { now, bytes: null };
        return { now, bytes: NodeFS.readFileSync(filePath) };
      },
      catch: storeFailure("read remote-agents.json"),
    });
    if (!found) return null;
    const { now, bytes } = found;
    if (bytes === null) {
      seen = now;
      return null;
    }
    const mark = readCopyMark(bytes);
    if (mark) {
      // Killed after the file was replaced and before that was recorded.
      const recorded = state.copy_revision ?? -1;
      if (
        mark.revision <= state.revision &&
        (mark.revision > recorded || (mark.revision === recorded && mark.kind !== state.copy_kind))
      )
        yield* recordCopy(mark.revision, mark.kind, null);
    } else if (fileDigest(bytes) !== state.copy_hash) return bytes;
    seen = now;
    return null;
  });

  /** From here on the file counts as having every agent as it was at `revision`. */
  const recordCopy = Effect.fnUntraced(function* (
    revision: number,
    kind: CopyKind,
    saved: Saved | null,
  ) {
    yield* sql`UPDATE linked_agents SET copied = NULL
      WHERE copied IS NOT NULL AND revision <= ${revision}`;
    if (saved) {
      // These changed while the file was being written, so it still has them as they were.
      const later = yield* sql<{ id: string }>`SELECT thread_id AS id FROM linked_agents
        WHERE revision > ${revision}`;
      for (const { id } of later) {
        const entry = saved.entries.get(id);
        yield* sql`UPDATE linked_agents SET copied = ${entry ? toRows(entry.record).record : null}
          WHERE thread_id = ${id}`;
      }
    }
    yield* sql`UPDATE linked_agent_store SET copy_kind = ${kind}, copy_revision = ${revision},
      copy_hash = NULL WHERE id = 1`;
  });

  const tempPath = Effect.map(
    DateTime.now,
    (now) => `${filePath}.${process.pid}.${DateTime.toEpochMillis(now)}.copy.tmp`,
  );

  const holdNumber = Effect.gen(function* () {
    if (hold !== null) return hold;
    const [row] = yield* sql<{ hold: number }>`UPDATE linked_agent_store
      SET hold_number = hold_number + 1 WHERE id = 1 RETURNING hold_number AS hold`;
    return row?.hold ?? 1;
  });

  /** Puts a finished temp file in place. Runs under the write lock. */
  const replace = Effect.fnUntraced(function* (temp: string, saved: Saved, kind: CopyKind) {
    yield* Effect.try({
      try: () => NodeFS.renameSync(temp, filePath),
      catch: storeFailure("replace remote-agents.json"),
    });
    seen = null;
    yield* recordCopy(saved.revision, kind, saved);
  });

  const sizeOf = (parts: readonly Buffer[]) => parts.reduce((sum, part) => sum + part.length, 0);

  const failed = Effect.fnUntraced(function* (cause: Cause.Cause<unknown>) {
    failures++;
    yield* Effect.logWarning("could not write the linked-agent copy for older versions", {
      failures,
      cause: Cause.squash(cause),
    });
  });

  /**
   * Before the first change after a complete copy. A crash would otherwise leave a file that is
   * out of date and still lists messages as waiting. Runs inside the save, before its rows, so
   * the caller's change is only worked out once.
   */
  const beforeRunning = (saved: Saved) =>
    Effect.gen(function* () {
      // The next check merges what an older release wrote. Until then its file stays.
      if ((yield* readForeign(yield* readState)) !== null)
        return yield* Effect.as(wake.open, false);
      const number = yield* holdNumber;
      const parts = yield* copyBytes({
        records: saved.records,
        revision: saved.revision,
        kind: "paused",
        hold: number,
      });
      const temp = yield* tempPath;
      yield* Effect.try({
        try: () => NodeFS.writeFileSync(temp, Buffer.concat(parts)),
        catch: storeFailure("write remote-agents.json"),
      }).pipe(
        Effect.andThen(replace(temp, saved, "paused")),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(temp, { force: true }))),
      );
      failures = 0;
      yield* options.onCopy("start", sizeOf(parts));
      return true;
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) => Effect.as(failed(cause), false),
      ),
      Effect.orDie,
    );

  const takeIn = (state: CopyState, bytes: Buffer) =>
    mergeFile({ sql, stateDir, rows, state, bytes }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          seen = null;
        }),
      ),
    );

  /** Takes in what an older release wrote. Only a stat call when nothing did. */
  const settle = Effect.suspend(() =>
    signature() === seen
      ? Effect.void
      : registryWrite(
          Effect.gen(function* () {
            const state = yield* readState;
            const bytes = yield* readForeign(state);
            if (bytes) yield* takeIn(state, bytes);
          }),
        ),
  );

  const attempt = Effect.fnUntraced(function* (kind: CopyKind, reason: string) {
    yield* settle;
    const saved = yield* rows.read;
    const state = yield* readState;
    // Another server, or the copy just before this one, may already have written all of it.
    if (
      (state.copy_revision ?? -1) >= saved.revision &&
      (state.copy_kind === kind || kind === "paused")
    )
      return true;
    hold = yield* registryWrite(holdNumber);
    const parts = yield* copyBytes({
      records: saved.records,
      revision: saved.revision,
      kind,
      hold,
    });
    const temp = yield* tempPath;
    return yield* Effect.gen(function* () {
      yield* Effect.tryPromise({
        try: async () => {
          const file = await NodeFS.promises.open(temp, "w");
          try {
            await file.writev(parts);
          } finally {
            await file.close();
          }
        },
        catch: storeFailure("write remote-agents.json"),
      });
      const replaced = yield* registryWrite(
        Effect.gen(function* () {
          const latest = yield* readState;
          // Merge first, or leave a newer copy where it is.
          if ((yield* readForeign(latest)) !== null) return false;
          if ((latest.copy_revision ?? -1) > saved.revision) return false;
          yield* replace(temp, saved, kind);
          return true;
        }),
      );
      if (replaced) yield* options.onCopy(reason, sizeOf(parts));
      return replaced;
    }).pipe(Effect.ensuring(Effect.sync(() => NodeFS.rmSync(temp, { force: true }))));
  });

  /** Writes a copy that has everything saved so far. Copies asked for meanwhile share the next. */
  const write = (kind: CopyKind, reason: string) =>
    writing
      .withPermits(1)(
        Effect.gen(function* () {
          for (let tries = 0; tries < 5; tries++)
            if (yield* attempt(kind, reason)) {
              failures = 0;
              return;
            }
          return yield* new RemoteAgentStoreError({
            detail: "remote-agents.json kept changing while it was being replaced.",
          });
        }),
      )
      .pipe(
        Effect.uninterruptible,
        Effect.catchCauseIf((cause) => !Cause.hasInterrupts(cause), failed),
        Effect.orDie,
      );

  /** Called by the store after a save. Returns once an urgent change is in the file. */
  const afterSave = Effect.fnUntraced(function* (saved: {
    readonly changed: boolean;
    readonly urgent: readonly string[];
  }) {
    if (!saved.changed) return;
    changed = true;
    if (saved.urgent.length === 0) return;
    // Inside a caller's transaction the change may still be undone. The loop below has its own
    // connection turn, so it writes right after the commit.
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) return yield* wake.open;
    yield* write("paused", saved.urgent[0]!);
  });

  const everyMinute = Effect.gen(function* () {
    const woken = yield* wake.await.pipe(
      Effect.as(true),
      Effect.timeoutOrElse({
        duration: COPY_EVERY_MS,
        orElse: () => Effect.succeed(false),
      }),
    );
    yield* wake.close;
    if (changed) yield* write("paused", woken ? "transaction" : "minute");
    else
      yield* settle.pipe(
        Effect.catchCauseIf((cause) => !Cause.hasInterrupts(cause), failed),
        Effect.orDie,
      );
  }).pipe(Effect.forever);

  /** Everything, once nothing sends any more. A run that changed nothing leaves the file alone. */
  const onQuit = Effect.gen(function* () {
    const state = yield* readState;
    if (state.copy_kind === "complete" && state.copy_revision === state.revision) return;
    yield* write("complete", "quit");
  }).pipe(Effect.catchCause((cause) => failed(cause)));

  const start = Effect.gen(function* () {
    yield* Effect.try(() => removeLeftovers(stateDir)).pipe(Effect.ignore);
    yield* settle.pipe(
      // One number for all copies of this run, saved before any of them.
      Effect.andThen(registryWrite(holdNumber)),
      Effect.tap((number) => Effect.sync(() => (hold = number))),
      Effect.catchCauseIf((cause) => !Cause.hasInterrupts(cause), failed),
      Effect.orDie,
    );
    // Finalizers run last to first, so the loop has ended before the last copy.
    yield* Effect.addFinalizer(() => onQuit);
    yield* Effect.forkScoped(everyMinute);
  });

  return {
    start,
    write,
    beforeRunning,
    afterSave,
    failing: Effect.sync(() => failures >= FAILURES_SHOWN),
  };
};
export type LinkedAgentCopies = ReturnType<typeof makeLinkedAgentCopies>;

interface BaseRow {
  readonly thread_id: string;
  readonly revision: number;
  readonly removed_at: string | null;
  readonly copied: string | null;
}

/** Takes in one file that an older release wrote. Needs the write lock. */
const mergeFile = Effect.fn("linkedAgents.merge")(function* (options: {
  readonly sql: SqlClient.SqlClient;
  readonly stateDir: string;
  readonly rows: LinkedAgentRows;
  readonly state: CopyState;
  readonly bytes: Buffer;
}) {
  const { sql, stateDir, rows, state, bytes } = options;
  const now = yield* DateTime.now;
  const at = DateTime.formatIso(now);
  const hash = fileDigest(bytes);
  const reports: Difference[] = [];
  const file = decodeFile(bytes.toString("utf8"));
  if (Option.isNone(file)) {
    yield* keepUnreadable(stateDir, bytes);
    yield* sql`UPDATE linked_agent_store SET copy_hash = ${hash} WHERE id = 1`;
    return yield* addLinkedAgentReports(sql, [unreadableRegistry(hash)], at);
  }

  const saved = yield* rows.read;
  const kind = state.copy_kind ?? "complete";
  const copyRevision = state.copy_revision ?? -1;
  const base = new Map<string, BaseRow>();
  for (const row of yield* sql<BaseRow>`SELECT thread_id, revision, removed_at, copied
    FROM linked_agents`)
    base.set(row.thread_id, row);
  const copiedOf = (id: string): RemoteAgentRecord | undefined => {
    const row = base.get(id);
    if (!row) return undefined;
    if (row.copied !== null) return Option.getOrUndefined(fromRows(row.copied, "[]"));
    return row.removed_at === null && row.revision <= copyRevision
      ? saved.entries.get(id)?.record
      : undefined;
  };

  const inFile = new Map<string, RemoteAgentRecord>();
  const present = new Set<string>();
  const unreadable: string[] = [];
  for (const [index, agent] of file.value.agents.entries()) {
    if (index % 50 === 49) yield* Effect.yieldNow;
    const id = Option.getOrUndefined(decodeId(agent))?.threadId;
    if (id) present.add(id);
    const record = decodeRecord(agent);
    if (Option.isSome(record) && canKeep(record.value))
      inFile.set(record.value.threadId, record.value);
    else if (!id || !saved.entries.has(id)) unreadable.push(encodeJson(agent));
  }

  const known = [...base.keys()].filter((id) => copiedOf(id) !== undefined);
  // An older release that could not read the file starts with an empty list. It removed nothing.
  const lost = known.length > 0 && !known.some((id) => present.has(id));
  if (lost)
    reports.push({
      id: `list:kept:${hash}`,
      outcome: "kept",
      title: "Linked agents",
      detail:
        "The older version had lost its list of agents, so none were removed here. Check whether any were started twice.",
    });

  const next: RemoteAgentRecord[] = [];
  for (const [index, record] of saved.records.entries()) {
    if (index % 50 === 49) yield* Effect.yieldNow;
    const id = record.threadId;
    const theirs = inFile.get(id);
    const copied = copiedOf(id);
    if (theirs && theirs.homeProjectId === record.homeProjectId) {
      const late = yield* sql<{ id: string }>`SELECT result_id AS id FROM linked_agent_results
        WHERE thread_id = ${id} AND revision > ${copyRevision}`;
      const merged = mergeAgent({
        copied,
        kind,
        saved: record,
        file: theirs,
        lateResults: new Set(late.map((row) => row.id)),
        holdId: `cp-merge:${id}:${at}`,
      });
      next.push(merged.record);
      reports.push(...merged.differences);
    } else if (theirs || present.has(id) || lost) next.push(record);
    else if (!copied) {
      next.push(record);
      reports.push(
        difference(
          record,
          "kept",
          "agent",
          "It was started just before the older version ran, which did not know it.",
        ),
      );
    } else {
      const expired =
        record.endedAt !== null &&
        DateTime.toEpochMillis(now) - Date.parse(record.endedAt) >= EXPIRES_MS;
      const waiting = record.queuedSends.length;
      if (!expired || waiting > 0)
        reports.push(
          difference(
            record,
            "removed",
            "agent",
            `The older version removed it.${waiting > 0 ? ` ${waiting} waiting ${waiting === 1 ? "message was" : "messages were"} dropped.` : ""}`,
          ),
        );
    }
  }
  for (const [id, theirs] of inFile) {
    if (saved.entries.has(id) || saved.unreadable.has(id)) continue;
    const adopted = adoptAgent(theirs);
    const copied = copiedOf(id);
    // Removed here after the last copy, and the older release did nothing with it.
    if (copied) {
      const merged = mergeAgent({
        copied,
        kind,
        saved: copied,
        file: theirs,
        lateResults: new Set(),
        holdId: "",
      }).record;
      if (NodeUtil.isDeepStrictEqual(toRows(merged).record, toRows(copied).record)) continue;
    }
    next.push(adopted);
  }

  const { revision } = yield* rows.save(next);
  // The next merge compares with this file, so remember how it has each agent. Whatever is not
  // in it as it is here counts as changed after it, so the next copy has something to write.
  yield* sql`UPDATE linked_agents SET copied = NULL WHERE copied IS NOT NULL`;
  const later = revision + 1;
  const newer: string[] = [];
  for (const record of next) {
    const id = record.threadId;
    const theirs = inFile.get(id);
    if (!theirs) {
      newer.push(id);
      continue;
    }
    const text = toRows(theirs).record;
    if (toRows(record).record !== text) {
      newer.push(id);
      yield* sql`UPDATE linked_agents SET copied = ${text} WHERE thread_id = ${id}`;
    }
    const listed = new Set(theirs.resultReceipts);
    for (const result of record.resultReceipts ?? []) {
      if (listed.has(result)) continue;
      newer.push(id);
      yield* sql`UPDATE linked_agent_results SET revision = ${later}
        WHERE thread_id = ${id} AND result_id = ${result}`;
    }
  }
  const kept = new Set(next.map((record) => record.threadId));
  newer.push(...[...inFile.keys()].filter((id) => !kept.has(id)));
  for (const id of new Set(newer))
    yield* sql`UPDATE linked_agents SET revision = ${later} WHERE thread_id = ${id}`;
  if (unreadable.length > 0) {
    const [row] = yield* sql<{ unreadable: string }>`SELECT unreadable FROM linked_agent_store`;
    const texts = Option.getOrElse(decodeTexts(row?.unreadable ?? "[]"), () => [] as const);
    yield* sql`UPDATE linked_agent_store
      SET unreadable = ${encodeJson([...new Set([...texts, ...unreadable])])} WHERE id = 1`;
  }
  yield* sql`UPDATE linked_agent_store SET copy_kind = 'complete', copy_revision = ${revision},
    copy_hash = ${hash}, revision = ${newer.length > 0 ? later : revision} WHERE id = 1`;
  yield* addLinkedAgentReports(sql, reports, at);
  yield* Effect.logInfo("took in linked agents changed by an older version", {
    agents: inFile.size,
    reported: reports.length,
  });
});

/** Set aside as an older release does, but as a second file: if the commit fails nothing moved. */
export const keepUnreadable = (stateDir: string, bytes: Buffer) =>
  Effect.try({
    try: () => NodeFS.writeFileSync(`${stateDir}/remote-agents.json.unreadable`, bytes),
    catch: storeFailure("set aside the unreadable remote-agents.json"),
  });

/** The list that was set aside, or null. */
export const readUnreadable = (stateDir: string) => {
  const path = `${stateDir}/remote-agents.json.unreadable`;
  return NodeFS.existsSync(path) ? NodeFS.readFileSync(path) : null;
};

export const unreadableRegistry = (hash: string): Omit<LinkedAgentDifference, "at"> => ({
  id: `list:unreadable:${hash}`,
  outcome: "needs-check",
  title: "Linked agents",
  detail:
    "remote-agents.json could not be read, so it was set aside as remote-agents.json.unreadable. Agents that only that file lists are missing here.",
});
