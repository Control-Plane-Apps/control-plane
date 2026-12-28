/**
 * What `remote-agents.json` says once the database is in charge. Older releases know only that
 * file and cannot be told to stop, so its content has to be safe for them at any moment.
 *
 * @module linkedAgentCopy
 */
import { RemoteAgentRecord } from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeUtil from "node:util";

/**
 * `complete` is the whole list, written after sending has stopped. `paused` is written while the
 * server runs: a crash leaves it behind, so it must not make an older release send anything twice.
 */
export type CopyKind = "complete" | "paused";

/**
 * Every copy ends with this. An older release ignores the field and drops it when it saves, so a
 * file that still has it is exactly what this server or one like it wrote.
 */
const MARK = /,"copy":\{"revision":(\d+),"kind":"(complete|paused)"\}\}$/;
const MARK_LENGTH = 80;

export const readCopyMark = (bytes: Buffer) => {
  const found = MARK.exec(bytes.subarray(-MARK_LENGTH).toString("latin1"));
  return found ? { revision: Number(found[1]), kind: found[2] as CopyKind } : null;
};

/**
 * A copy's own hold looks like an outage hold, which older releases clear by themselves once the
 * machine answers. Those end in the time in milliseconds, so a short number is always a copy's.
 */
export const isCopyHold = (threadId: string, waitId: string | null | undefined) =>
  waitId?.startsWith(`${threadId}:`) === true &&
  /^\d{1,9}$/.test(waitId.slice(threadId.length + 1));

const isHeldInCopy = (record: RemoteAgentRecord) =>
  // One still being started is checked by its first message, and one being stopped is stopped.
  // An older release can do neither for an agent on hold.
  record.state === "open" && record.waitId == null && !record.stoppingAt && !record.handoff;

/** The messages a copy lists. One that waits may have arrived just before a crash. */
export const queueInCopy = (record: RemoteAgentRecord, kind: CopyKind) =>
  kind === "complete"
    ? record.queuedSends
    : // An older release asks the manager's machine about a claimed decision before it repeats it.
      record.queuedSends.filter((send) => send.decisionClaimed);

export const pausedRecord = (record: RemoteAgentRecord, hold: number): RemoteAgentRecord => ({
  ...record,
  queuedSends: queueInCopy(record, "paused"),
  ...(isHeldInCopy(record) ? { waitId: `${record.threadId}:${hold}` } : {}),
});

const encodeRecord = Schema.encodeSync(Schema.fromJsonString(RemoteAgentRecord));
/** How much text is made before other work gets a turn. */
const PIECE = 256 * 1024;

/** The bytes of one copy, made in pieces so that a long list does not hold up the server. */
export const copyBytes = Effect.fnUntraced(function* (options: {
  readonly records: readonly RemoteAgentRecord[];
  readonly revision: number;
  readonly kind: CopyKind;
  readonly hold: number;
}) {
  const { records, revision, kind, hold } = options;
  const parts = [Buffer.from('{"version":1,"agents":[')];
  let since = 0;
  for (const [index, record] of records.entries()) {
    const text = encodeRecord(kind === "paused" ? pausedRecord(record, hold) : record);
    const part = Buffer.from(index === 0 ? text : `,${text}`);
    parts.push(part);
    since += part.length;
    if (since < PIECE) continue;
    since = 0;
    yield* Effect.yieldNow;
  }
  parts.push(Buffer.from(`],"copy":{"revision":${revision},"kind":"${kind}"}}`));
  return parts;
});

export type UrgentChange =
  | "new-agent"
  | "moved"
  | "owner"
  | "result"
  | "message"
  | "decision"
  | "stop";

/**
 * Why this change must be in the file before anything else happens, or null when it can wait for
 * the next minute. The rule: what an older release checks before it sends has to be there before
 * the message leaves. Every caller saves first and sends second, so the save can decide this.
 */
export const urgentChange = (
  before: RemoteAgentRecord | undefined,
  after: RemoteAgentRecord,
): UrgentChange | null => {
  if (after.createAttempted && !before?.createAttempted) return "new-agent";
  if (!before) return null;
  if (
    before.machineId !== after.machineId ||
    before.peerProjectId !== after.peerProjectId ||
    before.peerCreatedAt !== after.peerCreatedAt ||
    !NodeUtil.isDeepStrictEqual(before.handoff ?? null, after.handoff ?? null)
  )
    return "moved";
  if (
    before.creatorThreadId !== after.creatorThreadId ||
    (after.state === "lost" && before.state !== "lost")
  )
    return "owner";
  if (after.stoppingAt && !before.stoppingAt) return "stop";
  const claimed = after.queuedSends.find((send) => send.decisionClaimed);
  if (
    claimed &&
    !before.queuedSends.some((s) => s.decisionClaimed && s.messageId === claimed.messageId)
  )
    return "decision";
  if (hasNew(before.resultReceipts, after.resultReceipts, (id) => id)) return "result";
  if (hasNew(before.peerReceipts, after.peerReceipts, (receipt) => receipt.messageId))
    return "message";
  return null;
};

const hasNew = <A>(
  before: readonly A[] | undefined,
  after: readonly A[] | undefined,
  id: (item: A) => string,
) => {
  if (before === after || !after?.length) return false;
  const known = new Set(before?.map(id));
  return after.some((item) => !known.has(id(item)));
};
