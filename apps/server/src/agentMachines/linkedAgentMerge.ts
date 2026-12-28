/**
 * Joins one agent after an older release changed `remote-agents.json`. Three versions meet: what
 * the last copy said, what the database says now, and what the older release left in the file.
 *
 * @module linkedAgentMerge
 */
import type {
  LinkedAgentDifference,
  RemoteAgentQueuedSend,
  RemoteAgentRecord,
} from "@cp/contracts";
import * as Struct from "effect/Struct";
import * as NodeUtil from "node:util";

import { isCopyHold, queueInCopy, type CopyKind } from "./linkedAgentCopy.ts";

/**
 * Fields an older release drops when it saves, because it does not know them. Missing in the file
 * they mean nothing. Add every new field of `RemoteAgentRecord` here, or it looks like an edit.
 */
const NEW_FIELDS = ["availableSince", "startUnconfirmedAt"];
const NEW_REQUEST_FIELDS = ["repeated"];
const NEW_SEND_FIELDS = ["failure"];

type Fields = Readonly<Record<string, unknown>>;
const same = NodeUtil.isDeepStrictEqual;
const fields = (value: unknown) => (value ?? {}) as Fields;

const withUnknown = <A>(file: A, copied: unknown, names: readonly string[]): A => {
  if (file === null || file === undefined || !copied) return file;
  const known = fields(copied);
  const lost = names.filter((name) => name in known && !(name in fields(file)));
  return lost.length === 0
    ? file
    : { ...file, ...Object.fromEntries(lost.map((name) => [name, known[name]])) };
};

/** What one of our copies had of an agent. */
interface Copy {
  readonly kind: CopyKind;
  /** The record it was made from, or nothing when that copy did not have this agent. */
  readonly record: RemoteAgentRecord | undefined;
}
/** The copies the older release may have started from. Two when a copy was being replaced. */
export type Copies = readonly Copy[];

/** The file's record without what our own copy put there, whether or not it was cleared since. */
const withoutOurHold = (file: RemoteAgentRecord, copied: RemoteAgentRecord | undefined) => {
  const restore = (record: Fields, names: readonly string[]) => {
    const next: Record<string, unknown> = { ...record };
    const known = fields(copied);
    for (const name of names)
      if (known[name] === undefined) delete next[name];
      else next[name] = known[name];
    return next;
  };
  const ours = (waitId: string | null | undefined) => isCopyHold(file.threadId, waitId);
  let next = fields(file);
  if (ours(file.waitId) && !file.handoff && file.preservedMoveWaitId !== file.waitId)
    next = restore(next, ["waitId", "unreachableSince"]);
  if (ours(file.notifiedWaitId)) next = restore(next, ["notifiedWaitId", "notifiedCoordinatorId"]);
  if (ours(file.lastResumedWaitId)) {
    next = restore(next, ["lastResumedWaitId", "availableSince"]);
    if (file.waitId == null) next = restore(next, ["waitId", "unreachableSince"]);
  }
  return next as unknown as RemoteAgentRecord;
};

const withNewFields = (file: RemoteAgentRecord, copied: RemoteAgentRecord): RemoteAgentRecord => {
  const record = withUnknown(file, copied, NEW_FIELDS);
  const sends = new Map(copied.queuedSends.map((send) => [send.messageId, send]));
  return {
    ...record,
    inFlight:
      record.inFlight?.messageId === copied.inFlight?.messageId
        ? withUnknown(record.inFlight, copied.inFlight, NEW_REQUEST_FIELDS)
        : record.inFlight,
    queuedSends: record.queuedSends.map((send) =>
      withUnknown(send, sends.get(send.messageId), NEW_SEND_FIELDS),
    ),
  };
};

/** Adds what the older release added, and drops only what it surely dropped itself. */
const joinLists = <A>(
  copies: readonly (readonly A[] | undefined)[],
  saved: readonly A[] | undefined,
  file: readonly A[] | undefined,
  id: (item: A) => string,
) => {
  if (!saved && !file) return undefined;
  const before = copies.map((list) => new Map(list?.map((i) => [id(i), i])));
  const after = new Map(file?.map((i) => [id(i), i]));
  const mine = new Set(saved?.map(id));
  return [
    ...(saved ?? []).flatMap((item) => {
      const now = after.get(id(item));
      const old = before.flatMap((list) => list.get(id(item)) ?? []);
      if (now === undefined) return before.length > 0 && old.length === before.length ? [] : [item];
      return [old.length > 0 && !old.some((o) => same(o, now)) ? now : item];
    }),
    // One missing here was removed after the last copy, unless the older release added it.
    ...(file ?? []).filter(
      (item) => !mine.has(id(item)) && !before.some((list) => list.has(id(item))),
    ),
  ];
};

const joinRecords = <A>(
  saved: Readonly<Record<string, A>> | undefined,
  file: Readonly<Record<string, A>> | undefined,
) => (saved || file ? { ...file, ...saved } : undefined);

const isResult = (threadId: string, send: RemoteAgentQueuedSend) =>
  send.messageId.startsWith(`cp-remote-send:${threadId}:result:`);

const placed = (record: RemoteAgentRecord) => [
  record.machineId,
  record.peerProjectId,
  record.peerCreatedAt ?? null,
];

/** Whether the older release gave this agent work, or took it somewhere else. */
const startedWork = (
  copied: readonly RemoteAgentRecord[],
  saved: RemoteAgentRecord,
  file: RemoteAgentRecord,
) => {
  const ours = [...copied, saved];
  const known = new Set(ours.map((r) => r.inFlight?.messageId));
  const receipts = new Set(ours.flatMap((r) => r.peerReceipts?.map((p) => p.messageId)));
  const changed = (read: (record: RemoteAgentRecord) => unknown) =>
    !ours.some((record) => same(read(file), read(record)));
  return (
    (file.inFlight !== null && !known.has(file.inFlight.messageId)) ||
    changed((record) => record.assignment?.requestId) ||
    changed((record) => record.deliveredDecision) ||
    changed((record) => record.recoveredRequestId) ||
    changed(placed) ||
    file.peerReceipts?.some((receipt) => !receipts.has(receipt.messageId)) === true ||
    (file.state !== "open" && file.state !== "pending" && changed((record) => record.state))
  );
};

export type Difference = Omit<LinkedAgentDifference, "at">;

const quote = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return `"${line.length > 160 ? `${line.slice(0, 160)}…` : line}"`;
};

export const difference = (
  record: RemoteAgentRecord,
  outcome: Difference["outcome"],
  /** What it is about, so the same difference is told once. */
  about: string,
  detail: string,
): Difference => ({
  id: `${record.threadId}:${outcome}:${about}`,
  outcome,
  detail,
  threadId: record.threadId,
  projectId: record.homeProjectId,
  title: record.title,
  machineLabel: record.machineLabel,
});

export interface MergedAgent {
  readonly record: RemoteAgentRecord;
  readonly differences: readonly Difference[];
}

export const mergeAgent = (options: {
  readonly copies: Copies;
  readonly saved: RemoteAgentRecord;
  readonly file: RemoteAgentRecord;
  /** Results the database received after the last copy. The file has one only if it came again. */
  readonly lateResults: ReadonlySet<string>;
  /** Names a hold that only a person can clear. */
  readonly holdId: string;
}): MergedAgent => {
  const { copies, saved, lateResults } = options;
  const copied = copies.flatMap(({ record }) => record ?? []);
  // Only a paused copy puts a hold on an agent.
  const held = copies.find(({ kind, record }) => kind === "paused" && record)?.record;
  const file = copied.reduce(withNewFields, withoutOurHold(options.file, held ?? copied[0]));
  const listed = copies.map(
    ({ kind, record }) =>
      new Map((record ? queueInCopy(record, kind) : []).map((send) => [send.messageId, send])),
  );
  const differences: Difference[] = [];
  const note = (outcome: Difference["outcome"], about: string, detail: string) =>
    differences.push(difference(saved, outcome, about, detail));

  // The older release ran last, so its value stands where both changed one.
  const names = new Set([...copied, saved, file].flatMap(Object.keys));
  const joined: Record<string, unknown> = {};
  for (const name of names) {
    const [mine, theirs] = [saved, file].map((record) => fields(record)[name]);
    const value = copied.some((old) => same(theirs, fields(old)[name])) ? mine : theirs;
    if (value !== undefined) joined[name] = value;
  }

  const busy = startedWork(copied, saved, file);
  const before = copied.length > 0 ? copied : [saved];
  const moved = !before.some((record) => same(placed(file), placed(record)));
  const newRequest =
    saved.inFlight !== null &&
    !copies.every(({ record }) => record?.inFlight?.messageId === saved.inFlight?.messageId);
  let inFlight = joined.inFlight as RemoteAgentRecord["inFlight"];
  if (newRequest && file.inFlight?.messageId !== saved.inFlight.messageId) {
    // One agent has one running request, and its answer is read from its latest turn.
    inFlight = busy ? file.inFlight : saved.inFlight;
    if (busy)
      note(
        "needs-check",
        saved.inFlight.messageId,
        "It was working on a request the older version did not know, and got other work there. Read its thread for that request's result.",
      );
    else
      note(
        "result-collected",
        saved.inFlight.messageId,
        "The older version may not have known its last request. Its result is collected now.",
      );
  }

  const receipts = new Set(file.resultReceipts);
  const sentThere = (send: RemoteAgentQueuedSend) =>
    isResult(saved.threadId, send)
      ? // The older release collected this result again, so it also passed it on.
        [...receipts].some(
          (id) =>
            lateResults.has(id) &&
            send.messageId === `cp-remote-send:${saved.threadId}:result:${encodeURIComponent(id)}`,
        )
      : (send.decision !== undefined && file.deliveredDecision === send.decision.answer) ||
        file.reconciledDecisions?.includes(send.messageId) === true;
  const inFile = new Map(file.queuedSends.map((send) => [send.messageId, send]));
  const unsent = new Set<string>();
  const queuedSends = saved.queuedSends.flatMap((send): RemoteAgentQueuedSend[] => {
    const old = listed.flatMap((copy) => copy.get(send.messageId) ?? []);
    const theirs = inFile.get(send.messageId);
    if (theirs) return [old.some((listed) => same(listed, theirs)) ? send : theirs];
    // The older release had this one and is done with it.
    if (old.length === copies.length || sentThere(send)) return [];
    if (old.length > 0) {
      // It had this one and is done with it, or it never saw it. Its receipt stays, so that
      // nothing sends the same words again by itself.
      note(
        "needs-check",
        send.messageId,
        isResult(saved.threadId, send)
          ? `A result from "${send.sender?.title ?? "a worker"}" waited for it, and the older version may have passed it on. Check whether it arrived.`
          : `A message waited for it, and the older version may have sent it. If it did not arrive and still matters, send it again in other words: ${quote(send.text)}`,
      );
      return [];
    }
    if (isResult(saved.threadId, send)) {
      note(
        "sent-now",
        send.messageId,
        `A result from "${send.sender?.title ?? "a worker"}" waited for it.`,
      );
      return [send];
    }
    if (!busy) {
      note("sent-now", send.messageId, `A message waited for it: ${quote(send.text)}`);
      return [send];
    }
    if (send.baselineTurnId === undefined) unsent.add(send.messageId);
    note(
      "needs-check",
      send.messageId,
      `A message ${send.baselineTurnId === undefined ? "was not sent" : "may not have arrived"}, and the agent has had other work since. Send it again if it still matters: ${quote(send.text)}`,
    );
    return [];
  });
  const mine = new Set(saved.queuedSends.map((send) => send.messageId));
  queuedSends.push(
    ...file.queuedSends.filter(
      (send) => !mine.has(send.messageId) && !listed.some((copy) => copy.has(send.messageId)),
    ),
  );

  const peerReceipts = joinLists(
    copies.map(({ record }) => record?.peerReceipts),
    saved.peerReceipts,
    file.peerReceipts,
    (receipt) => receipt.messageId,
    // Its sender has to be able to send it again.
  )?.filter((receipt) => !unsent.has(receipt.messageId));
  const resultReceipts = joinLists([], saved.resultReceipts, file.resultReceipts, (id) => id);
  const resultAssignments = joinRecords(saved.resultAssignments, file.resultAssignments);
  const resultPlacements = joinRecords(saved.resultPlacements, file.resultPlacements);
  const reconciledDecisions = joinLists(
    copies.map(({ record }) => record?.reconciledDecisions),
    saved.reconciledDecisions,
    file.reconciledDecisions,
    (id) => id,
  );
  const abandonedHolds = joinLists(
    copies.map(({ record }) => record?.abandonedHolds),
    saved.abandonedHolds,
    file.abandonedHolds,
    (hold) => `${hold.waitId}\n${hold.key}`,
  );

  // Both sent it somewhere else. Nobody can tell from here which machine has it.
  const unclear =
    moved &&
    !before.some((record) => same(placed(saved), placed(record))) &&
    !same(placed(saved), placed(file)) &&
    file.state === "open";
  if (unclear)
    note(
      "on-hold",
      options.holdId,
      `The older version moved it to ${file.machineLabel} while it was on ${saved.machineLabel}. Check both, then resume or dismiss it.`,
    );
  const record = {
    ...Struct.omit(joined as unknown as RemoteAgentRecord, [
      "peerReceipts",
      "resultReceipts",
      "resultAssignments",
      "resultPlacements",
      "reconciledDecisions",
      "abandonedHolds",
    ]),
    inFlight,
    queuedSends,
    ...(peerReceipts ? { peerReceipts } : {}),
    ...(resultReceipts ? { resultReceipts } : {}),
    ...(resultAssignments ? { resultAssignments } : {}),
    ...(resultPlacements ? { resultPlacements } : {}),
    ...(reconciledDecisions ? { reconciledDecisions } : {}),
    ...(abandonedHolds ? { abandonedHolds } : {}),
    ...(unclear ? { waitId: options.holdId } : {}),
  } satisfies RemoteAgentRecord;
  return { record, differences };
};

/** An agent only the older release knew. A hold from one of our copies says nothing here. */
export const adoptAgent = (file: RemoteAgentRecord) => withoutOurHold(file, undefined);
