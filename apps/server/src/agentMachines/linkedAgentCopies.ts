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
import {
  adoptAgent,
  type Copies,
  difference,
  mergeAgent,
  type Difference,
} from "./linkedAgentMerge.ts";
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

/**
 * The two copies the file can be. `copy_*` is the last one known to be in place. `next_copy_*` is
 * one that may be: it is always committed before the rename, so whatever is killed or undone after
 * that, nobody takes the file for something it is not.
 */
interface CopyState {
  readonly revision: number;
  readonly copy_kind: CopyKind | null;
  readonly copy_revision: number | null;
  /** Set when the file was not written here but is already taken in. */
  readonly copy_hash: string | null;
  readonly next_copy_kind: CopyKind | null;
  readonly next_copy_revision: number | null;
}

type Found =
  | { readonly is: "current" | "next" | "outdated" | "missing" }
  /** An older release saved it, or it is ahead of this database. */
  | { readonly is: "foreign" | "ahead"; readonly bytes: Buffer };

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
  /**
   * The file and the `copy_*` it was last known to be. Both, because a caller can undo the save
   * that wrote `copy_*` while the file stays as it is.
   */
  let seen: string | null = null;
  let hold: number | null = null;
  /** Between start and quit, when a first save may need a paused copy at any moment. */
  let running = false;
  let changed = false;
  let failures = 0;

  const signature = () => {
    const stat = NodeFS.statSync(filePath, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}` : "missing";
  };
  const seenAs = (file: string, state: CopyState) =>
    `${file} ${state.copy_kind} ${state.copy_revision} ${state.copy_hash}`;
  const selectState = sql<CopyState>`SELECT revision, copy_kind, copy_revision, copy_hash,
    next_copy_kind, next_copy_revision FROM linked_agent_store WHERE id = 1`.pipe(
    Effect.flatMap((found) =>
      found[0]
        ? Effect.succeed(found[0])
        : Effect.fail(new RemoteAgentStoreError({ detail: "The linked-agent store is missing." })),
    ),
  );
  // On its own it could run inside another caller's open transaction, like the read of the rows.
  const readState = Effect.flatMap(Effect.serviceOption(sql.transactionService), (nested) =>
    Option.isSome(nested) ? selectState : sql.withTransaction(selectState),
  );

  /** What the file is. The file itself decides, never only what the database says about it. */
  const look = (state: CopyState) =>
    Effect.try({
      try: (): Found => {
        const now = signature();
        if (now === "missing") return { is: "missing" };
        if (seenAs(now, state) === seen) return { is: "current" };
        const bytes = NodeFS.readFileSync(filePath);
        const mark = readCopyMark(bytes);
        const isMark = (kind: CopyKind | null, revision: number | null) =>
          mark?.kind === kind && mark?.revision === revision;
        const current =
          state.copy_hash === null
            ? isMark(state.copy_kind, state.copy_revision)
            : fileDigest(bytes) === state.copy_hash;
        if (current) {
          seen = seenAs(now, state);
          return { is: "current" };
        }
        if (!mark) return { is: "foreign", bytes };
        if (isMark(state.next_copy_kind, state.next_copy_revision)) return { is: "next" };
        return mark.revision > state.revision ? { is: "ahead", bytes } : { is: "outdated" };
      },
      catch: storeFailure("read remote-agents.json"),
    });

  /** Notes, before a rename, which copy may be in place from now on. Null when none may be. */
  const setNext = Effect.fnUntraced(function* (
    next: { readonly kind: CopyKind; readonly saved: Saved } | null,
  ) {
    yield* sql`UPDATE linked_agents SET next_copied = NULL WHERE next_copied IS NOT NULL`;
    yield* sql`UPDATE linked_agent_store SET next_copy_kind = ${next?.kind ?? null},
      next_copy_revision = ${next?.saved.revision ?? null} WHERE id = 1`;
    if (!next) return;
    // These changed while the copy was being made, so it has them as they were.
    const later = yield* sql<{ id: string }>`SELECT thread_id AS id FROM linked_agents
      WHERE revision > ${next.saved.revision}`;
    for (const { id } of later) {
      const entry = next.saved.entries.get(id);
      if (entry)
        yield* sql`UPDATE linked_agents SET next_copied = ${toRows(entry.record).record}
          WHERE thread_id = ${id}`;
    }
  });

  /** The copy that may have been in place is. */
  const confirmNext = Effect.gen(function* () {
    yield* sql`UPDATE linked_agents SET next_copied = NULL, copied = CASE WHEN revision >
        (SELECT next_copy_revision FROM linked_agent_store WHERE id = 1) THEN next_copied END
      WHERE copied IS NOT NULL OR next_copied IS NOT NULL`;
    yield* sql`UPDATE linked_agent_store SET copy_kind = next_copy_kind,
      copy_revision = next_copy_revision, copy_hash = NULL, next_copy_kind = NULL,
      next_copy_revision = NULL WHERE id = 1`;
  });

  /** Brings the database up to what the file is. Runs under the write lock. */
  const settleFile = Effect.gen(function* () {
    const before = yield* readState;
    const found = yield* look(before);
    if (found.is === "next") yield* confirmNext;
    if (found.is === "foreign")
      yield* mergeFile({ sql, stateDir, rows, state: before, bytes: found.bytes });
    if (found.is === "ahead") {
      yield* keepNewer({ sql, stateDir, bytes: found.bytes });
      changed = true;
    }
    if (found.is === "outdated") changed = true;
    // The first save after a complete copy replaces it before it commits, and its caller may
    // still undo that save. So what it may write is noted here, where nothing can undo it.
    const state = yield* readState;
    const saved = yield* rows.read;
    const expected = running && state.copy_kind !== "paused" ? "paused" : null;
    if (
      state.next_copy_kind !== expected ||
      (expected && state.next_copy_revision !== saved.revision)
    )
      yield* setNext(expected ? { kind: expected, saved } : null);
  });

  /** Takes in what an older release wrote. Cheap when nothing did. */
  const settle = Effect.flatMap(readState, (state) =>
    seenAs(signature(), state) === seen ? Effect.void : registryWrite(settleFile),
  );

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

  /** Puts a finished temp file in place. Runs under the write lock, once it is noted as next. */
  const replace = Effect.fnUntraced(function* (temp: string) {
    yield* Effect.try({
      try: () => NodeFS.renameSync(temp, filePath),
      catch: storeFailure("replace remote-agents.json"),
    });
    seen = null;
    yield* confirmNext;
  });

  const sizeOf = (parts: readonly Buffer[]) => parts.reduce((sum, part) => sum + part.length, 0);

  const failed = Effect.fnUntraced(function* (cause: Cause.Cause<unknown>) {
    failures++;
    changed = true;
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
      const state = yield* readState;
      const found = yield* look(state);
      if (found.is === "next") return yield* confirmNext;
      // Only what is noted already may be written here. The loop below can note it first.
      if (
        found.is === "foreign" ||
        found.is === "ahead" ||
        state.next_copy_kind !== "paused" ||
        state.next_copy_revision !== saved.revision
      ) {
        changed = true;
        return yield* wake.open;
      }
      const parts = yield* copyBytes({
        records: saved.records,
        revision: saved.revision,
        kind: "paused",
        hold: yield* holdNumber,
      });
      const temp = yield* tempPath;
      yield* Effect.try({
        try: () => NodeFS.writeFileSync(temp, Buffer.concat(parts)),
        catch: storeFailure("write remote-agents.json"),
      }).pipe(
        Effect.andThen(replace(temp)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(temp, { force: true }))),
      );
      failures = 0;
      yield* options.onCopy("start", sizeOf(parts));
    }).pipe(
      Effect.catchCauseIf((cause) => !Cause.hasInterrupts(cause), failed),
      Effect.orDie,
    );

  const attempt = Effect.fnUntraced(function* (kind: CopyKind, reason: string) {
    yield* settle;
    const saved = yield* rows.read;
    const state = yield* readState;
    const { is } = yield* look(state);
    // An older release starts empty without a file, which is right when there is nothing to list.
    if (is === "missing" && saved.records.length === 0) return true;
    // Another server, or the copy just before this one, may already have written all of it.
    if (
      (state.copy_revision ?? -1) >= saved.revision &&
      (state.copy_kind === kind || kind === "paused") &&
      is === "current"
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
      // Merge first, or leave a newer copy where it is.
      const mayReplace = Effect.gen(function* () {
        const latest = yield* readState;
        const { is } = yield* look(latest);
        return is !== "foreign" && is !== "ahead" && is !== "next"
          ? (latest.copy_revision ?? -1) <= saved.revision && latest
          : false;
      });
      const noted = yield* registryWrite(
        Effect.gen(function* () {
          if (!(yield* mayReplace)) return false;
          yield* setNext({ kind, saved });
          return true;
        }),
      );
      if (!noted) return false;
      const replaced = yield* registryWrite(
        Effect.gen(function* () {
          const latest = yield* mayReplace;
          if (
            !latest ||
            latest.next_copy_kind !== kind ||
            latest.next_copy_revision !== saved.revision
          )
            return false;
          yield* replace(temp);
          return true;
        }),
      );
      if (replaced) yield* options.onCopy(reason, sizeOf(parts));
      return replaced;
    }).pipe(Effect.ensuring(Effect.sync(() => NodeFS.rmSync(temp, { force: true }))));
  });

  /**
   * Writes a copy that has everything saved so far, and says whether that worked. Copies asked
   * for meanwhile share the next.
   */
  const write = (kind: CopyKind, reason: string) =>
    writing
      .withPermits(1)(
        Effect.gen(function* () {
          changed = false;
          for (let tries = 0; tries < 5; tries++)
            if (yield* attempt(kind, reason)) {
              failures = 0;
              return true;
            }
          return yield* new RemoteAgentStoreError({
            detail: "remote-agents.json kept changing while it was being replaced.",
          });
        }),
      )
      .pipe(
        Effect.uninterruptible,
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) => Effect.as(failed(cause), false),
        ),
        Effect.orDie,
      );

  /**
   * Called by the store after a save. Returns once an urgent change is in the file, unless the
   * caller has a transaction open: then the change can still be undone, and the copy follows
   * right after the commit.
   */
  const afterSave = Effect.fnUntraced(function* (saved: {
    readonly changed: boolean;
    readonly urgent: readonly string[];
  }) {
    if (!saved.changed) return;
    changed = true;
    if (saved.urgent.length === 0) return;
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
    running = false;
    yield* registryWrite(settleFile);
    yield* write("complete", "quit");
  }).pipe(Effect.catchCause((cause) => failed(cause)));

  const start = Effect.gen(function* () {
    yield* Effect.try(() => removeLeftovers(stateDir)).pipe(Effect.ignore);
    running = true;
    // One hold number for all copies of this run, saved before any of them.
    yield* registryWrite(Effect.andThen(settleFile, holdNumber)).pipe(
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
  readonly next_copied: string | null;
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
  const base = new Map<string, BaseRow>();
  for (const row of yield* sql<BaseRow>`SELECT thread_id, revision, removed_at, copied, next_copied
    FROM linked_agents`)
    base.set(row.thread_id, row);
  const origin = (
    kind: CopyKind | null,
    revision: number | null,
    column: "copied" | "next_copied",
  ) => ({
    kind: kind ?? "complete",
    revision: revision ?? -1,
    recordOf: (id: string): RemoteAgentRecord | undefined => {
      const row = base.get(id);
      if (!row) return undefined;
      const text = row[column];
      if (text !== null) return Option.getOrUndefined(fromRows(text, "[]"));
      return row.removed_at === null && row.revision <= (revision ?? -1)
        ? saved.entries.get(id)?.record
        : undefined;
    },
  });
  // The older release started from one of these. With two, nobody can tell which.
  const origins = [origin(state.copy_kind, state.copy_revision, "copied")];
  if (state.next_copy_kind)
    origins.push(origin(state.next_copy_kind, state.next_copy_revision, "next_copied"));
  const copiesOf = (id: string): Copies =>
    origins.map(({ kind, recordOf }) => ({ kind, record: recordOf(id) }));
  const lastRevision = Math.max(...origins.map(({ revision }) => revision));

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

  const known = [...base.keys()].filter((id) => copiesOf(id).some(({ record }) => record));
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
    const copies = copiesOf(id);
    if (theirs && theirs.homeProjectId === record.homeProjectId) {
      const late = yield* sql<{ id: string }>`SELECT result_id AS id FROM linked_agent_results
        WHERE thread_id = ${id} AND revision > ${lastRevision}`;
      const merged = mergeAgent({
        copies,
        saved: record,
        file: theirs,
        lateResults: new Set(late.map((row) => row.id)),
        holdId: `cp-merge:${id}:${at}`,
      });
      next.push(merged.record);
      reports.push(...merged.differences);
    } else if (theirs || present.has(id) || lost) next.push(record);
    else if (!copies.every((copy) => copy.record)) {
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
    // Removed here after the last copy, and the older release did nothing with it.
    const untouched = copiesOf(id).some((copy) => {
      if (!copy.record) return false;
      const { record } = mergeAgent({
        copies: [copy],
        saved: copy.record,
        file: theirs,
        lateResults: new Set(),
        holdId: "",
      });
      return NodeUtil.isDeepStrictEqual(toRows(record).record, toRows(copy.record).record);
    });
    if (untouched) continue;
    next.push(adopted);
  }

  const after = yield* rows.save(next);
  const revision = Math.max(after.revision, state.revision);
  // The next merge compares with this file, so remember how it has each agent. Whatever is not
  // in it as it is here counts as changed after it, so the next copy has something to write.
  yield* sql`UPDATE linked_agents SET copied = NULL, next_copied = NULL
    WHERE copied IS NOT NULL OR next_copied IS NOT NULL`;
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
    copy_hash = ${hash}, next_copy_kind = NULL, next_copy_revision = NULL,
    revision = ${newer.length > 0 ? later : revision} WHERE id = 1`;
  yield* addLinkedAgentReports(sql, reports, at);
  yield* Effect.logInfo("took in linked agents changed by an older version", {
    agents: inFile.size,
    reported: reports.length,
  });
});

/**
 * The file is a copy of ours from a revision this database never had: someone restored an older
 * database, or a power cut took its last commits. Which one is right cannot be told from here, so
 * the database stays in charge, the file is kept and the next copy replaces it.
 */
const keepNewer = Effect.fnUntraced(function* (options: {
  readonly sql: SqlClient.SqlClient;
  readonly stateDir: string;
  readonly bytes: Buffer;
}) {
  const { sql, stateDir, bytes } = options;
  yield* Effect.try({
    try: () => NodeFS.writeFileSync(`${stateDir}/remote-agents.json.newer`, bytes),
    catch: storeFailure("keep the newer remote-agents.json"),
  });
  const hash = fileDigest(bytes);
  yield* sql`UPDATE linked_agents SET copied = NULL, next_copied = NULL
    WHERE copied IS NOT NULL OR next_copied IS NOT NULL`;
  // Nothing here is as that file has it, so the next copy always replaces it.
  yield* sql`UPDATE linked_agent_store SET copy_kind = 'complete', copy_revision = -1,
    copy_hash = ${hash}, next_copy_kind = NULL, next_copy_revision = NULL WHERE id = 1`;
  yield* addLinkedAgentReports(
    sql,
    [
      {
        id: `list:newer:${hash}`,
        outcome: "needs-check",
        title: "Linked agents",
        detail:
          "The database is older than remote-agents.json, as after restoring a backup or a power cut. The database is used, and the file was kept as remote-agents.json.newer. Agents, results and messages from the time between are missing here.",
      },
    ],
    DateTime.formatIso(yield* DateTime.now),
  );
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
