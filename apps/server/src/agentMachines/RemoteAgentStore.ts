// @effect-diagnostics nodeBuiltinImport:off - registry I/O runs under the SQLite write lock.
/**
 * The home's record of agents it started on linked machines. One JSON file in
 * the state dir, written atomically: a fork migration would renumber on every
 * upstream sync. Settled managers never expire and records carry briefs, queued
 * messages and receipts, so the file can reach several megabytes.
 * `linkedAgentDatabase.ts` can hold the same records in the database instead. It is switched off:
 * only a database that a later version switched on uses it.
 * Fork-owned; see docs/internals/multi-machine-agents.md.
 *
 * @module RemoteAgentStore
 */
import { hasReturnedWorkerRoute } from "../reach/projectMoveAgentRoutes.ts";
import { RemoteAgentRecord } from "@cp/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeFS from "node:fs";
import { projectMoveFenceOwner, withProjectWriter } from "../reach/projectMoveFence.ts";
import * as ServerConfig from "../config.ts";
import { openLinkedAgentDatabase } from "./linkedAgentDatabase.ts";
import type { UrgentChange } from "./linkedAgentCopy.ts";
import { makeCopyCounter } from "./linkedAgentCopyCount.ts";
import { makeLinkedAgentNotebook, type LinkedAgentNotebook } from "./linkedAgentReports.ts";
import { freeze } from "./linkedAgentRows.ts";
import { isRemoteAgentStoreError, RemoteAgentStoreError } from "./remoteAgentStoreError.ts";

/** Settled managers remain addressable. Lost agents and settled workers expire. */
export const REMOTE_AGENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export { RemoteAgentRequest, RemoteAgentQueuedSend, RemoteAgentRecord } from "@cp/contracts";

const StoreFile = Schema.Struct({
  version: Schema.Literal(1),
  agents: Schema.Array(RemoteAgentRecord),
});

const StoreFileJson = Schema.fromJsonString(StoreFile);
const decodeStoreFile = Schema.decodeUnknownOption(StoreFileJson);
const RecordJson = Schema.fromJsonString(RemoteAgentRecord);
const decodeRecord = Schema.decodeUnknownOption(RecordJson);
const encodeRecord = Schema.encodeSync(RecordJson);

const FILE_START = Buffer.from('{"version":1,"agents":[');
interface SavedChange {
  readonly changed: boolean;
  readonly urgent: readonly string[];
}
const NOT_COPIED: SavedChange = { changed: false, urgent: [] };
const COMMA = Buffer.from(",");
const FILE_END = Buffer.from("]}");

export { RemoteAgentStoreError };

export interface RemoteAgentStoreShape {
  readonly list: Effect.Effect<ReadonlyArray<RemoteAgentRecord>, RemoteAgentStoreError>;
  /** Read the atomically replaced registry while a shell reader holds a SQLite transaction. */
  readonly listForStatus: RemoteAgentStoreShape["list"];
  /** Verify the on-disk association inventory before a coordinator move. */
  readonly listForMove: Effect.Effect<ReadonlyArray<RemoteAgentRecord>, RemoteAgentStoreError>;
  /** Atomically replace this fenced Project's associations, preserving records belonging to others. */
  readonly replaceForMove: (
    projectId: string,
    moveId: string,
    agents: readonly RemoteAgentRecord[],
    verifyOnly: boolean,
    localThreads?: readonly string[],
  ) => Effect.Effect<void, RemoteAgentStoreError>;
  readonly get: (
    threadId: string,
  ) => Effect.Effect<Option.Option<RemoteAgentRecord>, RemoteAgentStoreError>;
  readonly put: (record: RemoteAgentRecord) => Effect.Effect<void, RemoteAgentStoreError>;
  /** Applies `change` to one record under the write lock; none when it is missing. */
  readonly update: (
    threadId: string,
    change: (record: RemoteAgentRecord) => RemoteAgentRecord,
  ) => Effect.Effect<Option.Option<RemoteAgentRecord>, RemoteAgentStoreError>;
  readonly remove: (threadId: string) => Effect.Effect<void, RemoteAgentStoreError>;
  /** What people and coordinators should hear about this list itself. */
  readonly notebook?: LinkedAgentNotebook;
}

export class RemoteAgentStore extends Context.Service<RemoteAgentStore, RemoteAgentStoreShape>()(
  "t3/agentMachines/RemoteAgentStore",
) {}

interface StoreOptions {
  readonly switchOn: boolean;
  readonly withoutUrgent?: readonly UrgentChange[];
}

const make = Effect.fnUntraced(function* (options: StoreOptions) {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const filePath = `${config.stateDir}/remote-agents.json`;
  const lock = yield* Semaphore.make(1);

  const fail = (detail: string) => (cause: unknown) => new RemoteAgentStoreError({ detail, cause });

  // Take the SQLite write lock before reading the file. The registry is one atomic
  // file shared by all Projects and every server using this state directory.
  const registryWrite = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    sql
      .withTransaction(
        sql`UPDATE project_move_fences SET move_id=move_id WHERE 0`.pipe(Effect.andThen(work)),
      )
      .pipe(
        Effect.mapError((cause) =>
          isRemoteAgentStoreError(cause) ? cause : fail("write registry")(cause),
        ),
      );
  const written = makeCopyCounter("written");
  const wouldWrite = makeCopyCounter("would-write");
  /** Null while the file is in charge, which is decided once, at start. */
  const database = yield* openLinkedAgentDatabase({
    sql,
    stateDir: config.stateDir,
    registryWrite,
    switchOn: options.switchOn,
    onCopy: written.onCopy,
    withoutUrgent: options.withoutUrgent,
  });
  yield* Effect.addFinalizer(() => (database ? written : wouldWrite).report);

  // Registry reads and writes run while registryWrite holds the server's only SQLite
  // connection. Keep them synchronous: async fs waits on libuv's small thread pool, and
  // a busy pool (slow DNS, slow disk) would then stall every query on the server.
  //
  // Every read still reads the file, because another server can replace it at any time.
  // `seen` only saves the decode, and only while the bytes are identical. It is never
  // evidence of what the file holds.
  let seen: { readonly bytes: Buffer; readonly agents: readonly RemoteAgentRecord[] } | null = null;
  /** The JSON of records this store decoded and froze, so an unchanged record is not encoded again. */
  const encoded = new WeakMap<RemoteAgentRecord, Buffer>();

  const decode = (bytes: Buffer | null): Option.Option<RemoteAgentRecord[]> => {
    if (bytes !== null && seen?.bytes.equals(bytes)) return Option.some([...seen.agents]);
    seen = null;
    if (bytes === null) return Option.some([]);
    return Option.map(decodeStoreFile(bytes.toString("utf8")), ({ agents }) => {
      seen = { bytes, agents: freeze(agents) };
      return [...agents];
    });
  };
  const encode = (records: ReadonlyArray<RemoteAgentRecord>) => {
    const texts = records.map((record) => {
      const known = encoded.get(record);
      if (known !== undefined) return known;
      const text = Buffer.from(encodeRecord(record));
      if (seen?.agents.includes(record)) encoded.set(record, text);
      return text;
    });
    const parts = texts.flatMap((text, index) => (index === 0 ? [text] : [COMMA, text]));
    return { texts, bytes: Buffer.concat([FILE_START, ...parts, FILE_END]) };
  };
  /** Keeps what was just written, taking new records from their JSON rather than from the caller. */
  const remember = (
    records: ReadonlyArray<RemoteAgentRecord>,
    { texts, bytes }: ReturnType<typeof encode>,
  ) => {
    const agents: RemoteAgentRecord[] = [];
    seen = null;
    for (const [index, record] of records.entries()) {
      const text = texts[index]!;
      if (encoded.has(record)) {
        agents.push(record);
        continue;
      }
      const stored = decodeRecord(text.toString("utf8"));
      if (Option.isNone(stored)) return;
      encoded.set(freeze(stored.value), text);
      agents.push(stored.value);
    }
    seen = { bytes, agents };
  };

  // Read and decode in one step. `listForStatus` takes no lock, so a pause between the two
  // could set `seen` back to an older file while a writer is about to compare against it.
  const read = Effect.try({
    try: () => decode(NodeFS.existsSync(filePath) ? NodeFS.readFileSync(filePath) : null),
    catch: fail("read"),
  });
  const loadFile = Effect.gen(function* () {
    const records = yield* read;
    if (Option.isSome(records)) return records.value;
    // Re-read under the shared writer lock before setting aside a legacy unreadable file.
    return yield* registryWrite(
      Effect.gen(function* () {
        const current = yield* read;
        if (Option.isSome(current)) return current.value;
        yield* Effect.logWarning("remote-agents.json could not be read; starting empty", {
          filePath,
        });
        yield* fileSystem
          .rename(filePath, filePath + ".unreadable")
          .pipe(Effect.catch(() => Effect.void));
        return [] as RemoteAgentRecord[];
      }),
    );
  });

  const load = database ? database.load : loadFile;

  const prune = (
    records: ReadonlyArray<RemoteAgentRecord>,
    nowMs: number,
    fenced: ReadonlySet<string>,
  ) =>
    records.filter(
      (record) =>
        fenced.has(record.homeProjectId) ||
        record.waitId != null ||
        (record.manager === true && record.state === "settled") ||
        record.endedAt === null ||
        nowMs - DateTime.toEpochMillis(DateTime.makeUnsafe(record.endedAt)) <
          REMOTE_AGENT_RETENTION_MS,
    );

  const persist = (next: ReadonlyArray<RemoteAgentRecord>, preserveAll = false) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const fences = yield* sql<{
        project_id: string;
      }>`SELECT project_id FROM project_move_fences`.pipe(
        Effect.mapError(fail("read Project fences")),
      );
      const kept = preserveAll
        ? next
        : prune(next, DateTime.toEpochMillis(now), new Set(fences.map((row) => row.project_id)));
      if (database) return yield* database.save(kept);
      const before = seen?.agents ?? [];
      const contents = encode(kept);
      // The caller read the file under this same lock, so identical bytes are already in place.
      if (seen?.bytes.equals(contents.bytes)) return NOT_COPIED;
      yield* Effect.try({
        try: () => {
          const temp = `${filePath}.${process.pid}.${DateTime.toEpochMillis(now)}.tmp`;
          try {
            NodeFS.writeFileSync(temp, contents.bytes);
            NodeFS.renameSync(temp, filePath);
          } finally {
            NodeFS.rmSync(temp, { force: true });
          }
        },
        catch: fail("write"),
      });
      remember(kept, contents);
      yield* wouldWrite.onFileSave(before, seen?.agents ?? [], contents.bytes.length);
      return NOT_COPIED;
    });
  /** What the caller sends next may depend on what an older release would find in the file. */
  const copied = <A, E, R>(
    save: Effect.Effect<{ readonly value: A; readonly saved: SavedChange }, E, R>,
  ) =>
    Effect.flatMap(save, ({ value, saved }) =>
      database ? Effect.as(database.afterSave(saved), value) : Effect.succeed(value),
    );

  // A database read waits for the connection anyway, so it does not queue behind writers here.
  const list = database
    ? database.load
    : lock.withPermits(1)(load.pipe(Effect.map((records) => [...records])));

  const loadFileForMove = Effect.gen(function* () {
    const unreadable = new RemoteAgentStoreError({
      detail: "Recover the unreadable linked-agent registry before moving a coordinator.",
    });
    if (yield* fileSystem.exists(`${filePath}.unreadable`).pipe(Effect.mapError(() => unreadable)))
      return yield* unreadable;
    const exists = yield* fileSystem.exists(filePath).pipe(Effect.mapError(() => unreadable));
    const raw = exists
      ? yield* fileSystem.readFile(filePath).pipe(Effect.mapError(() => unreadable))
      : null;
    const records = decode(raw && Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength));
    if (Option.isNone(records)) return yield* unreadable;
    return records.value;
  });
  const loadForMove = database ? database.loadForMove : loadFileForMove;
  const listForMove = lock.withPermits(1)(loadForMove);
  const checkRemoteClaim = (threadId: string, projectId: string) =>
    Effect.gen(function* () {
      if (yield* hasReturnedWorkerRoute(sql, threadId))
        return yield* new RemoteAgentStoreError({
          detail: "An existing worker still uses this machine for its return route.",
        });
      const occupied =
        yield* sql`SELECT 1 FROM project_move_history_claims WHERE kind='thread' AND identity=${threadId}
      AND owner<>${"remote:" + projectId}`;
      if (occupied.length)
        return yield* new RemoteAgentStoreError({
          detail: "An agent thread identity is reserved for a Project move.",
        });
    });
  const replaceForMove: RemoteAgentStoreShape["replaceForMove"] = (
    projectId,
    moveId,
    agents,
    verifyOnly,
    localThreads = [],
  ) =>
    lock
      .withPermits(1)(
        registryWrite(
          Effect.gen(function* () {
            const value = undefined;
            if ((yield* projectMoveFenceOwner(sql, projectId)) !== moveId)
              return yield* new RemoteAgentStoreError({
                detail: "The Project move fence is missing.",
              });
            const records = yield* loadForMove;
            const other = records.filter((record) => record.homeProjectId !== projectId);
            const localIds = new Set(localThreads);
            if (records.some((record) => localIds.has(record.threadId)))
              return yield* new RemoteAgentStoreError({
                detail: "A Project thread collides with a linked agent.",
              });
            const occupied = new Set(other.map((record) => record.threadId));
            for (const agent of agents) {
              yield* checkRemoteClaim(agent.threadId, projectId);
              if (agent.homeProjectId !== projectId || occupied.has(agent.threadId))
                return yield* new RemoteAgentStoreError({
                  detail: "A linked agent identity collides on this machine.",
                });
              occupied.add(agent.threadId);
            }
            const next = [...other, ...agents];
            // The database compares agent by agent when it saves.
            if (!verifyOnly && (database || !encode(records).bytes.equals(encode(next).bytes)))
              return {
                value,
                saved: { ...(yield* persist(next, true)), urgent: ["project-move"] },
              };
            return { value, saved: NOT_COPIED };
          }),
        ).pipe(
          Effect.mapError((cause) =>
            isRemoteAgentStoreError(cause) ? cause : fail("restore linked agents")(cause),
          ),
        ),
      )
      .pipe(copied);

  const get = (threadId: string) =>
    list.pipe(
      Effect.map((records) => Option.fromNullishOr(records.find((r) => r.threadId === threadId))),
    );

  const put = (record: RemoteAgentRecord) =>
    lock
      .withPermits(1)(
        registryWrite(
          Effect.gen(function* () {
            const records = yield* load;
            const previous = records.find((r) => r.threadId === record.threadId);
            if (previous && previous.homeProjectId !== record.homeProjectId)
              return yield* new RemoteAgentStoreError({
                detail: "The agent belongs to another Project.",
              });
            const saved = yield* withProjectWriter(
              sql,
              record.homeProjectId,
              sql.withTransaction(
                checkRemoteClaim(record.threadId, record.homeProjectId).pipe(
                  Effect.andThen(
                    persist([...records.filter((r) => r.threadId !== record.threadId), record]),
                  ),
                ),
              ),
              "file",
            ).pipe(Effect.mapError(fail("write agent")));
            return { value: undefined, saved };
          }),
        ),
      )
      .pipe(copied);

  const update = (threadId: string, change: (record: RemoteAgentRecord) => RemoteAgentRecord) =>
    lock
      .withPermits(1)(
        registryWrite(
          Effect.gen(function* () {
            const records = yield* load;
            const current = records.find((r) => r.threadId === threadId);
            if (current === undefined)
              return { value: Option.none<RemoteAgentRecord>(), saved: NOT_COPIED };
            const next = change(current);
            if (threadId !== next.threadId || current.homeProjectId !== next.homeProjectId)
              return yield* new RemoteAgentStoreError({
                detail: "An agent update must preserve its thread and home Project.",
              });
            const saved = yield* withProjectWriter(
              sql,
              current.homeProjectId,
              persist(records.map((r) => (r.threadId === threadId ? next : r))),
              "file",
            ).pipe(Effect.mapError(fail("update agent")));
            return { value: Option.some(next), saved };
          }),
        ),
      )
      .pipe(copied);

  const remove = (threadId: string) =>
    lock
      .withPermits(1)(
        registryWrite(
          Effect.gen(function* () {
            const records = yield* load;
            const current = records.find((r) => r.threadId === threadId);
            if (!current) return { value: undefined, saved: NOT_COPIED };
            const saved = yield* withProjectWriter(
              sql,
              current.homeProjectId,
              persist(records.filter((r) => r.threadId !== threadId)),
              "file",
            ).pipe(Effect.mapError(fail("remove agent")));
            return { value: undefined, saved };
          }),
        ),
      )
      .pipe(copied);

  return {
    list,
    // Writers take the registry semaphore before SQLite. Shell readers already
    // hold SQLite, so read the complete old or new file without that semaphore.
    // The database store needs no semaphore either: it reads on the caller's own connection.
    listForStatus: database
      ? database.load
      : read.pipe(
          Effect.flatMap((records) =>
            Option.isSome(records)
              ? Effect.succeed(records.value)
              : Effect.fail(
                  new RemoteAgentStoreError({ detail: "Could not read linked agent placements." }),
                ),
          ),
        ),
    listForMove,
    replaceForMove,
    get,
    put,
    update,
    remove,
    notebook: makeLinkedAgentNotebook({
      sql,
      registryWrite,
      copyFailing: database?.copyFailing ?? Effect.succeed(false),
      unreadableRows: database?.unreadableRows ?? Effect.succeed(new Set<string>()),
    }),
  } satisfies RemoteAgentStoreShape;
});

/**
 * `switchOn` moves the registry into the database at start. It is a constant in the code, not a
 * setting: only tests pass true until the release that switches every server over.
 */
export const remoteAgentStoreLayer = (options: StoreOptions) =>
  Layer.effect(RemoteAgentStore, make(options));

export const RemoteAgentStoreLive = remoteAgentStoreLayer({ switchOn: false });
