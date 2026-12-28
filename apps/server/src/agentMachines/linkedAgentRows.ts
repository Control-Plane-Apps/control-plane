/**
 * How one linked agent is kept in the database: its record as JSON, with the results a
 * manager received in rows of their own. A manager can hold thousands of them, and a new
 * one should not rewrite the rest.
 *
 * @module linkedAgentRows
 */
import { RemoteAgentRecord } from "@cp/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const encodeRecord = Schema.encodeSync(RemoteAgentRecord);
const decodeRecord = Schema.decodeUnknownOption(RemoteAgentRecord);
const Json = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownOption(Json);
const encodeJson = Schema.encodeSync(Json);

/** One received result: its id, and the JSON of its assignment and source placement. */
export type ResultRow = readonly [id: string, assignment: string | null, placement: string | null];

export interface RecordRows {
  readonly record: string;
  readonly results: readonly ResultRow[];
}

const Results = Schema.fromJsonString(
  Schema.Array(
    Schema.Tuple([
      Schema.Int,
      Schema.String,
      Schema.NullOr(Schema.String),
      Schema.NullOr(Schema.String),
    ]),
  ),
);
const decodeResults = Schema.decodeUnknownOption(Results);

/** Shared records are read-only: a caller must not change what the store believes is saved. */
export const freeze = <A>(value: A): A => {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
};

/** Whether `keys` names some of `ids`, in the same order. Rows keep only one order. */
const followsOrder = (keys: readonly string[], ids: readonly string[]) => {
  let next = 0;
  for (const id of ids) if (keys[next] === id) next++;
  return next === keys.length;
};

const split = (record: RemoteAgentRecord): RecordRows => {
  const encoded = encodeRecord(record);
  const { resultReceipts, resultAssignments, resultPlacements, ...rest } = encoded;
  const ids = resultReceipts ?? [];
  const assignments = new Map(Object.entries(resultAssignments ?? {}));
  const placements = new Map(Object.entries(resultPlacements ?? {}));
  // Rows cannot hold every shape a record allows. Anything unusual stays inside the JSON.
  const fits =
    ids.length > 0 &&
    new Set(ids).size === ids.length &&
    ids.every((id) => id.isWellFormed() && !id.includes("\0")) &&
    followsOrder([...assignments.keys()], ids) &&
    followsOrder([...placements.keys()], ids);
  if (!fits) return { record: encodeJson(encoded), results: [] };
  return {
    record: encodeJson({
      ...rest,
      // Empty is not the same as missing, and no row would say so.
      ...(resultAssignments && assignments.size === 0 ? { resultAssignments } : {}),
      ...(resultPlacements && placements.size === 0 ? { resultPlacements } : {}),
    }),
    results: ids.map((id) => {
      const assignment = assignments.get(id);
      const placement = placements.get(id);
      return [
        id,
        assignment === undefined ? null : encodeJson(assignment),
        placement === undefined ? null : encodeJson(placement),
      ] as const;
    }),
  };
};

/** SQLite keeps text as UTF-8, so an id with half a character would not be found again. */
export const canKeep = (record: RemoteAgentRecord) => record.threadId.isWellFormed();

const known = new WeakMap<RemoteAgentRecord, RecordRows>();

/** What to save for a record. Remembered for the store's own records, which never change. */
export const toRows = (record: RemoteAgentRecord): RecordRows => {
  const saved = known.get(record);
  if (saved) return saved;
  const rows = split(record);
  if (Object.isFrozen(record)) known.set(record, rows);
  return rows;
};

/** The saved record, or none when this version cannot read it. `results` is `[position, ...ResultRow][]`. */
export const fromRows = (record: string, results: string): Option.Option<RemoteAgentRecord> => {
  const rows = decodeResults(results);
  const json = decodeJson(record);
  if (Option.isNone(rows) || Option.isNone(json)) return Option.none();
  if (rows.value.length === 0) return Option.map(decodeRecord(json.value), freeze);
  if (typeof json.value !== "object" || json.value === null) return Option.none();
  const sorted = rows.value.toSorted((left, right) => left[0] - right[0]);
  const column = (index: 2 | 3) => {
    const entries: [string, unknown][] = [];
    for (const row of sorted) {
      const text = row[index];
      if (text === null) continue;
      const value = decodeJson(text);
      if (Option.isNone(value)) return null;
      entries.push([row[1], value.value]);
    }
    return Object.fromEntries(entries);
  };
  const resultAssignments = column(2);
  const resultPlacements = column(3);
  if (!resultAssignments || !resultPlacements) return Option.none();
  return Option.map(
    decodeRecord({
      ...json.value,
      resultReceipts: sorted.map((row) => row[1]),
      ...(Object.keys(resultAssignments).length > 0 ? { resultAssignments } : {}),
      ...(Object.keys(resultPlacements).length > 0 ? { resultPlacements } : {}),
    }),
    freeze,
  );
};
