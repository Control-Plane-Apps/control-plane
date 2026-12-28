/**
 * Agent sends whose tool call has not ended. A claim keeps only a hash of the text, and
 * the message exists nowhere else until a queue or its recipient has it, so a server that
 * is killed in between would lose it without a word.
 *
 * Each send has a row from before its claim until its call ends. What a start finds here
 * is therefore exactly what the last exit cut off, and is settled once: a message that may
 * have left goes back to the queue, which looks it up on its machine before anything else,
 * and one that never left is reported to its sender, unless the sender says it again first.
 * One that another release ran after is never sent, only reported as uncertain.
 */
import {
  CommandId,
  EventId,
  RemoteAgentQueuedSend,
  type ThreadId,
  type TurnId,
} from "@cp/contracts";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";

import type {
  RemoteAgentRecord,
  RemoteAgentStoreShape,
} from "../../../agentMachines/RemoteAgentStore.ts";
import type { CutSend } from "../../../agentMachines/RemoteAgents.ts";
import { AGENT_DELIVERY_START_PREFIX, agentPushId } from "../../../orchestration/agentProtocol.ts";
import {
  beginResumes,
  keepsMessage,
  pruneCutSends,
  removeSend,
  REPEAT_WINDOW_MS,
  type SendRow,
  sendRows,
  withCutSendLock,
} from "../../../orchestration/cutSends.ts";
import { isUnconfirmedAnswer } from "../../../reach/reachProtocol.ts";
import type { ReachShape } from "../../../reach/Reach.ts";
import { isReachSentId, keepsReachSend, reachSentId } from "../../../reach/reachOutbox.ts";
import { failedSendId, supersededId } from "../../../orchestration/resultHandover.ts";
import type { OrchestrationEngineShape } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ALREADY_CLAIMED, instructionDigest, releaseInstruction } from "./instructionClaim.ts";

const QueueEntry = Schema.fromJsonString(RemoteAgentQueuedSend);
const encodeEntry = Schema.encodeSync(QueueEntry);
const decodeEntry = Schema.decodeUnknownOption(QueueEntry);

/** After this long a start no longer sends a message: what it asked for may not apply. */
const MAX_WAIT_MS = 24 * 60 * 60_000;

/** How long after a cancel a shutdown may still turn out to be its cause. */
const CANCEL_GRACE = "2 seconds";

export interface OpenSend {
  /** Its row, for the send that takes its place. Absent without one. */
  readonly sendId?: string;
  /** Call it right before the message can be saved or sent under `messageId`. */
  readonly leaving: (
    messageId: string,
    entry?: RemoteAgentQueuedSend,
  ) => Effect.Effect<void, SqlError>;
  /** Its machine provably refused it, so a start must not hand it over again. */
  readonly refused: Effect.Effect<void>;
  /** Marks a send that goes on after its call, which then has to run `end` itself. */
  readonly detach: () => void;
  /** Whether the next start has to report this end, because nobody may read it any more. */
  readonly staysOpen: (exit: Exit.Exit<unknown, unknown>) => boolean;
  /** Closes the send unless it stays open. One that went out answers for failed ones before it. */
  readonly end: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>;
  /** While true, a send whose caller is gone stays open for the next start. */
  readonly shuttingDown: () => boolean;
  /** The same words of a send that a crash cut off still go out, so this one must not. */
  readonly waits?: boolean;
}

export interface CutSendLookup<E> {
  readonly get: (target: ThreadId) => Effect.Effect<Option.Option<RemoteAgentRecord>, E>;
  readonly settleCut: (
    target: ThreadId,
    messageId: string,
    unqueued: boolean,
  ) => Effect.Effect<CutSend, E>;
}

/** Knows the messages that went to a linked machine, such as the home of a placed agent. */
export type CutReachLookup = Pick<ReachShape, "unsettledSends" | "resolveSend" | "forgetSend">;

export const untrackedSend: OpenSend = {
  leaving: () => Effect.void,
  refused: Effect.void,
  detach: () => {},
  staysOpen: () => false,
  end: () => Effect.void,
  shuttingDown: () => false,
};

/**
 * Sends of this process that failed while it was stopping, with their digest. A repeat in
 * the same turn that goes out takes their place. A row alone does not show whether its
 * call has ended.
 */
const failedAtShutdown = new Map<string, string>();

/** The first attempt has the claim, so its own row or its answer tells what became of it. */
const refusedAsRepeat = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return error instanceof Error && error.message.startsWith(ALREADY_CLAIMED);
};

/** Frees what the send claimed, so its sender may say or answer the same again. */
const releaseClaims = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  engine: OrchestrationEngineShape,
  row: SendRow,
) {
  const now = yield* DateTime.now;
  if (!row.turnId) return;
  const claims = yield* sql<{
    id: EventId;
    kind: string;
    question: string | null;
    assignment: string | null;
  }>`SELECT a.activity_id AS id, a.kind, m.message_id AS question,
      json_extract(m.source_json,'$.clarificationOf') AS assignment
    FROM projection_thread_activities a
    LEFT JOIN projection_thread_messages m
      ON m.message_id=json_extract(a.payload_json,'$.question')
    WHERE a.thread_id=${row.senderId} AND a.turn_id=${row.turnId}
      AND a.created_at>=${row.createdAt}
      AND a.kind IN ('agent-instruction.claim','agent-instruction.sent','agent-reply.revision',
        'agent-reply.resume','agent-reply.clarification')
      AND json_extract(a.payload_json,'$.target')=${row.targetId}
      AND coalesce(json_extract(a.payload_json,'$.key'),json_extract(a.payload_json,'$.step'),
        ${row.digest})=${row.digest}`;
  for (const claim of claims) {
    if (claim.kind === "agent-instruction.claim") {
      yield* releaseInstruction(engine, row.senderId, claim.id, row.turnId);
      continue;
    }
    const clarification = claim.kind === "agent-reply.clarification";
    const id = `${clarification ? "cp-clarification-refused:" : "cp-reply-refused:"}${claim.id}`;
    const createdAt = DateTime.formatIso(now);
    yield* engine.dispatch({
      type: "thread.activity.append",
      threadId: row.senderId,
      commandId: CommandId.make(id),
      createdAt,
      activity: {
        id: EventId.make(id),
        kind: clarification ? "agent-reply.clarification-refused" : "agent-reply.refused",
        tone: "info",
        summary: "Answer not sent before a restart",
        payload: clarification
          ? { target: row.targetId, question: claim.question, assignment: claim.assignment }
          : { claim: claim.id },
        turnId: row.turnId,
        createdAt,
      },
    });
  }
});

/** What became of a cut send, for a sender that says the same again. */
const settleRepeat = Effect.fnUntraced(function* <E, F>(
  sql: SqlClient.SqlClient,
  engine: OrchestrationEngineShape,
  remote: CutSendLookup<E>,
  reach: CutReachLookup,
  refuse: (detail: string) => F,
  row: SendRow,
  now: number,
  holdsRepeats: boolean,
) {
  const arrived = refuse(
    `These words were already delivered to "${row.label}" before Control Plane restarted. Nothing was sent now. ${
      holdsRepeats
        ? "Until it has started on them, the same words are not sent again. Use different words, and only if you want it done twice."
        : "Send them again only if you want it done twice."
    }`,
  );
  const uncertain = refuse(
    `Control Plane restarted while it sent these words to "${row.label}". They may have arrived, and its machine cannot confirm it now. Nothing was sent now. Check with cp_agent_read. You get the result, or one report.`,
  );
  const { messageId } = row;
  if (messageId === null) return "free" as const;
  if (isReachSentId(messageId)) {
    if (row.entry !== null) return yield* Effect.fail(uncertain);
    const { unsettledSends, resolveSend, forgetSend } = reach;
    const sent = (yield* unsettledSends ?? Effect.succeed([])).find(
      ({ requestId }) => reachSentId(requestId) === messageId,
    );
    // Its outcome was reported, or a repeat took its place.
    if (!sent || !resolveSend || !forgetSend)
      return (yield* keepsReachSend(sql, messageId))
        ? yield* Effect.fail(uncertain)
        : ("free" as const);
    const outcome = yield* resolveSend(sent);
    if (outcome === null || outcome === "silent") return yield* Effect.fail(uncertain);
    if (outcome.kind === "not-delivered") {
      yield* releaseClaims(sql, engine, row);
      return { forget: forgetSend(sent.requestId) };
    }
    if (outcome.kind !== "delivered" || isUnconfirmedAnswer(outcome.result))
      return yield* Effect.fail(uncertain);
    yield* removeSend(sql, row.sendId);
    yield* forgetSend(sent.requestId);
    return yield* Effect.fail(arrived);
  }
  const found = Option.isSome(yield* remote.get(row.targetId))
    ? yield* remote.settleCut(row.targetId, messageId, row.entry !== null)
    : // Only a send to an agent here that is not stored is both owed a report and local.
      row.entry !== null
      ? "absent"
      : "gone";
  if (found === "waits") return "waits" as const;
  if (found === "unknown") return yield* Effect.fail(uncertain);
  if (found === "absent") {
    yield* releaseClaims(sql, engine, row);
    return "free" as const;
  }
  yield* removeSend(sql, row.sendId);
  if (found === "arrived") return yield* Effect.fail(arrived);
  if (row.cutAt === null || now - Date.parse(row.cutAt) > REPEAT_WINDOW_MS) return "free" as const;
  // Its sender knows the outcome once it was told of a failure or began to read the result.
  const [known] = yield* sql`SELECT 1 WHERE EXISTS (SELECT 1 FROM orchestration_command_receipts
      WHERE command_id IN (${failedSendId(messageId)},${supersededId(messageId)}) AND status='accepted')
    OR EXISTS (SELECT 1 FROM projection_thread_activities WHERE thread_id=${row.targetId}
      AND kind IN ('agent-send.dropped','provider.turn.start.failed')
      AND ${messageId} IN (json_extract(payload_json,'$.messageId'),
        json_extract(payload_json,'$.requestId')))
    OR EXISTS (SELECT 1 FROM projection_thread_messages m
      JOIN orchestration_command_receipts started
        ON started.command_id=${AGENT_DELIVERY_START_PREFIX} || m.message_id AND started.status='accepted'
      WHERE m.thread_id=${row.senderId} AND m.created_at>=${row.createdAt}
        AND instr(m.message_id,${agentPushId(row.targetId, messageId)})=1)`;
  return known ? ("free" as const) : yield* Effect.fail(arrived);
});

/**
 * Opens the row of one send for as long as the scope lives. If a crash cut off the same
 * words to the same agent, that send is settled first: it still goes out itself (`waits`),
 * it is refused because it arrived or may have, or this one takes its place.
 */
export const openSend = Effect.fn("openSend")(function* <E, F>(
  sql: SqlClient.SqlClient,
  engine: OrchestrationEngineShape,
  remote: CutSendLookup<E>,
  reach: CutReachLookup,
  refuse: (detail: string) => F,
  /** The server's own, from `ServerShutdown`. */
  shutdown: { readonly begun: boolean },
  send: {
    readonly sender: ThreadId;
    readonly turnId: TurnId | null;
    readonly target: ThreadId;
    readonly label: string;
    readonly text: string;
    /** `cp_agent_message` also refuses the same words while the first ones wait there. */
    readonly holdsRepeats?: boolean;
    /** `target` is what the sender wrote: its home is still asked who that is. */
    readonly unresolved?: boolean;
    /** The row of the same send while its home was asked. This one takes its place at once. */
    readonly asked?: OpenSend;
  },
) {
  const text = send.text.trim();
  const now = yield* DateTime.now;
  const sendId = yield* (yield* Crypto.Crypto).randomUUIDv4.pipe(Effect.orDie);
  let detached = false;
  const digestIn = (turnId: TurnId | null) =>
    instructionDigest([send.sender, send.target, turnId, text]);
  const digest = yield* digestIn(send.turnId);
  const staysOpen: OpenSend["staysOpen"] = (exit) =>
    Exit.isFailure(exit) && shutdown.begun && !refusedAsRepeat(exit.cause);
  const end: OpenSend["end"] = (exit) =>
    Effect.gen(function* () {
      if (staysOpen(exit)) {
        if (send.turnId !== null) failedAtShutdown.set(sendId, digest);
        return;
      }
      yield* removeSend(sql, sendId);
      if (Exit.isFailure(exit) || send.unresolved) return;
      for (const [failed, words] of failedAtShutdown) {
        if (words !== digest) continue;
        yield* removeSend(sql, failed);
        failedAtShutdown.delete(failed);
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("finished send not closed", { cause: String(cause) }),
      ),
    );
  const cut = Effect.gen(function* () {
    const same: SendRow[] = [];
    for (const row of yield* sendRows(sql))
      if (
        row.cutAt !== null &&
        row.senderId === send.sender &&
        row.targetId === send.target &&
        row.digest === (yield* digestIn(row.turnId))
      )
        same.push(row);
    return same;
  });
  const waits = yield* (yield* cut).reduceRight(
    (settling, row) => withCutSendLock(row.sendId, settling),
    Effect.gen(function* () {
      const replaced: Array<Effect.Effect<void, SqlError>> = [];
      for (const row of yield* cut) {
        // Nothing goes out yet, so what may have arrived is left to the send itself.
        if (send.unresolved && row.messageId !== null) continue;
        const settled = yield* settleRepeat(
          sql,
          engine,
          remote,
          reach,
          refuse,
          row,
          DateTime.toEpochMillis(now),
          send.holdsRepeats === true,
        );
        if (settled === "waits") return true;
        if (settled !== "free") replaced.push(settled.forget);
        replaced.push(removeSend(sql, row.sendId));
      }
      const asked = send.asked?.sendId;
      yield* Effect.acquireRelease(
        sql`INSERT INTO open_sends (send_id,sender_id,turn_id,target_id,target_label,text,
            digest,created_at,last_sequence)
          VALUES (${sendId},${send.sender},${send.turnId},${send.target},${send.label},${text},
            ${digest},${DateTime.formatIso(now)},
            (SELECT COALESCE(MAX(sequence),0) FROM orchestration_events))`.pipe(
          Effect.andThen(asked ? removeSend(sql, asked) : Effect.void),
          sql.withTransaction,
        ),
        (_, exit) =>
          Effect.suspend(() => {
            if (detached) return Effect.void;
            // The turn that would read a failure ends with a server that is stopping.
            if (Exit.isSuccess(exit) || shutdown.begun || !Cause.hasInterrupts(exit.cause))
              return end(exit);
            // A stop signal can end the agent, and with it this call, before it gets here.
            return Effect.sleep(CANCEL_GRACE).pipe(
              Effect.andThen(end(exit)),
              Effect.forkDetach,
              Effect.asVoid,
            );
          }),
      );
      // Only now: until here a crash still leaves the first attempt to report.
      for (const forget of replaced) yield* forget;
      return false;
    }),
  );
  if (waits) return { ...untrackedSend, waits } satisfies OpenSend as OpenSend;
  return {
    sendId,
    leaving: (messageId, entry) =>
      sql`UPDATE open_sends SET message_id=${messageId},
        queue_entry=${entry ? encodeEntry(entry) : null} WHERE send_id=${sendId}`.pipe(
        Effect.asVoid,
      ),
    refused: sql`UPDATE open_sends SET message_id=NULL, queue_entry=NULL
      WHERE send_id=${sendId}`.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("refused send not marked", { cause: String(cause) }),
      ),
      Effect.asVoid,
    ),
    detach: () => {
      detached = true;
    },
    staysOpen,
    end,
    shuttingDown: () => shutdown.begun,
  } satisfies OpenSend as OpenSend;
});

/**
 * Settles what the last exit cut off. Runs before anything polls, starts or sends, and
 * asks no other machine itself. It writes no report: the first pass of the completion
 * reactor does, once the sender is no longer in a turn.
 */
export const recoverOpenSends = Effect.fn("recoverOpenSends")(function* (
  sql: SqlClient.SqlClient,
  engine: OrchestrationEngineShape,
  store: Pick<RemoteAgentStoreShape, "get" | "update">,
) {
  yield* beginResumes(sql);
  const now = yield* DateTime.now;
  const [log] = yield* sql<{ head: number }>`
    SELECT COALESCE(MAX(sequence),0) AS head FROM orchestration_events`;

  const settle = Effect.fnUntraced(function* (row: SendRow) {
    // Another release ran since. It knows nothing of this row, so a repeat went out unseen.
    const outlived = row.lastSequence < (log?.head ?? 0);
    if (row.cutAt !== null) {
      if (outlived && row.messageId === null)
        yield* sql`UPDATE open_sends SET message_id=${row.sendId}, queue_entry=''
          WHERE send_id=${row.sendId}`;
      return;
    }
    const { messageId } = row;
    const cut = (what: "kept" | "unsent" | "unknown") =>
      sql`UPDATE open_sends SET cut_at=${DateTime.formatIso(now)},
          message_id=${what === "unsent" ? null : (messageId ?? row.sendId)},
          queue_entry=${what === "unknown" ? "" : null},
          text=${what === "kept" ? null : row.text}
        WHERE send_id=${row.sendId}`.pipe(Effect.asVoid);
    const unsent = releaseClaims(sql, engine, row).pipe(Effect.andThen(cut("unsent")));
    if (messageId === null) return yield* outlived ? cut("unknown") : unsent;
    if (isReachSentId(messageId)) {
      // The bridge looks it up on the other machine and reports it, or a repeat does before.
      if (!outlived)
        return yield* cut((yield* keepsReachSend(sql, messageId)) ? "kept" : "unknown");
      yield* cut("unknown");
      // One report is enough, and nothing has read these yet.
      yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id=${messageId}`;
      return;
    }
    const record = Option.getOrUndefined(yield* store.get(row.targetId));
    if (record === undefined) {
      const [stored] = yield* sql`SELECT 1 FROM projection_thread_messages
        WHERE message_id=${messageId}`;
      if (stored) return yield* cut("kept");
      // One transaction stores a message on this server, so nothing of it exists.
      const [here] = yield* sql`SELECT 1 FROM projection_threads WHERE thread_id=${row.targetId}`;
      return yield* here && !outlived ? unsent : cut("unknown");
    }
    // Its machine refused it, but the sender may not have read that any more.
    if (record.peerReceipts?.some((r) => r.messageId === messageId && r.refusal !== undefined))
      return yield* outlived ? cut("unknown") : unsent;
    if (keepsMessage(record, messageId)) return yield* cut("kept");
    if (outlived || DateTime.toEpochMillis(now) - Date.parse(row.createdAt) > MAX_WAIT_MS)
      return yield* cut("unknown");
    const entry = Option.getOrUndefined(decodeEntry(row.entry));
    const saved =
      entry &&
      Option.getOrUndefined(
        yield* store.update(row.targetId, (current) =>
          current.stoppingAt ||
          current.handoff ||
          current.inFlight ||
          (current.state !== "open" && !entry.wakes)
            ? current
            : {
                ...current,
                // Its sender woke a settled agent with this message.
                state: "open",
                endedAt: null,
                queuedSends: [entry, ...current.queuedSends],
              },
        ),
      );
    return yield* cut(saved && keepsMessage(saved, messageId) ? "kept" : "unknown");
  });

  for (const row of yield* sendRows(sql))
    yield* settle(row).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("cut off send not settled", { cause: String(cause) }),
      ),
    );
  // The same words twice in one turn are one message, so one of them is enough: one whose
  // outcome still comes, then one that may have arrived, then one that never left.
  yield* sql`DELETE FROM open_sends WHERE rowid IN (
    SELECT less.rowid FROM open_sends less JOIN open_sends more ON more.digest=less.digest
    WHERE less.cut_at IS NOT NULL AND more.cut_at IS NOT NULL AND less.turn_id IS NOT NULL
      AND ((more.message_id IS NOT NULL)+(more.text IS NULL), more.rowid)
        > ((less.message_id IS NOT NULL)+(less.text IS NULL), less.rowid))`;
  yield* pruneCutSends(sql, store);
});
