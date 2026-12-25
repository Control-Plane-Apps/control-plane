/**
 * The callee's record of every message it was asked to deliver, so one request
 * id runs once however often the caller asks, across restarts of either side.
 * Rows live in `orchestration_command_receipts` under their own aggregate kind,
 * which servers without this module leave alone.
 * Fork-owned; see docs/internals/assistant-cross-server-reach.md.
 *
 * @module reachReceipts
 */
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  type OutcomeInput,
  type OutcomeResult,
  reachRepeat,
  type ReachRequest,
  ReachResponse,
} from "./reachProtocol.ts";
import { reachInputHash } from "./reachSent.ts";

/**
 * Longer than a caller takes "unknown" for proof that a request never arrived
 * (`REACH_SEND_GIVE_UP_MS`). A receipt is kept this long twice, so that one jump
 * of this machine's clock cannot delete a recent one.
 */
export const REACH_RECEIPT_KEEP_MS = 3 * 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 60 * 60 * 1000;

const Row = Schema.fromJsonString(
  Schema.Struct({
    op: Schema.String,
    inputHash: Schema.String,
    response: Schema.optionalKey(ReachResponse),
  }),
);
type Row = typeof Row.Type;
const encodeRow = Schema.encodeSync(Row);
const decodeRow = Schema.decodeUnknownOption(Row);

const failed = (error: string): ReachResponse => ({ ok: false, error });
const uncertain = (error: string): ReachResponse => ({ ok: false, error, uncertain: true });
const REUSED = failed("This request was already used for something else.");
const WITHDRAWN: ReachResponse = {
  ok: false,
  error: "The sender withdrew this request, so nothing was done.",
  unsent: true,
};
const INTERRUPTED = uncertain(
  "The machine restarted while it handled this, so it is unknown whether it finished. Check before you repeat it.",
);
const PASSED_ON: ReachResponse = {
  ok: false,
  error: "This was passed on to another machine, and it is not known yet whether it arrived.",
  uncertain: true,
  open: true,
};
const NOT_RECORDED: ReachResponse = {
  ok: false,
  error: "The machine could not record the request, so nothing was sent or done.",
  unsent: true,
  retry: true,
};

const idOf = (callerId: string, requestId: string) => `cp-reach:${callerId}:${requestId}`;

const readReceipt = (sql: SqlClient.SqlClient, id: string) =>
  sql<{ status: string; error: string | null }>`
    SELECT status, error FROM orchestration_command_receipts WHERE command_id = ${id}`.pipe(
    Effect.map((rows) =>
      rows[0] === undefined
        ? undefined
        : {
            closed: rows[0].status === "closed",
            open: rows[0].status === "open",
            row: Option.getOrNull(decodeRow(rows[0].error)),
          },
    ),
  );

/** Records what finally became of a request this machine had passed on. A known answer stays. */
export const settleOpenReceipt = (
  sql: SqlClient.SqlClient,
  request: { readonly callerId: string; readonly requestId: string },
  response: ReachResponse,
) =>
  Effect.gen(function* () {
    const id = idOf(request.callerId, request.requestId);
    const row = (yield* readReceipt(sql, id))?.row;
    if (row)
      yield* sql`UPDATE orchestration_command_receipts
        SET status = 'done', error = ${encodeRow({ ...row, response })}
        WHERE command_id = ${id} AND status IN ('running', 'open')`;
  });

/** `passedOn`: whether this machine still finds out what became of a request it passed on. */
export const makeReachReceipts = (
  sql: SqlClient.SqlClient,
  passedOn: (callerId: string, requestId: string) => Effect.Effect<boolean> = () =>
    Effect.succeed(false),
) => {
  const running = new Map<
    string,
    {
      readonly op: string;
      readonly inputHash: string;
      readonly done: Deferred.Deferred<ReachResponse>;
    }
  >();
  const prunedAt = new Map<string, number>();

  /** Takes the id, or answers false when it is taken. */
  const claim = (id: string, callerId: string, status: "running" | "closed", row: Row) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const taken = yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error)
        VALUES (${id}, 'reach', ${callerId}, ${DateTime.formatIso(now)}, 0, ${status}, ${encodeRow(row)})
        ON CONFLICT (command_id) DO NOTHING RETURNING 1 AS claimed`;
      const nowMs = DateTime.toEpochMillis(now);
      if (nowMs - (prunedAt.get(callerId) ?? 0) >= PRUNE_EVERY_MS) {
        prunedAt.set(callerId, nowMs);
        const old = DateTime.formatIso(DateTime.makeUnsafe(nowMs - REACH_RECEIPT_KEEP_MS));
        yield* sql`DELETE FROM orchestration_command_receipts
          WHERE aggregate_kind = 'reach' AND aggregate_id = ${callerId}
            AND accepted_at < ${old} AND result_sequence = 1`;
        // Seen as old for the first time: counted again from now.
        yield* sql`UPDATE orchestration_command_receipts
          SET result_sequence = 1, accepted_at = ${DateTime.formatIso(now)}
          WHERE aggregate_kind = 'reach' AND aggregate_id = ${callerId} AND accepted_at < ${old}`;
      }
      return taken.length > 0;
    });

  const read = (id: string) => readReceipt(sql, id);

  // The outcome of a request that was passed on may be known before this is written.
  const record = (id: string, row: Row, response: ReachResponse) =>
    sql`UPDATE orchestration_command_receipts
        SET status = ${!response.ok && response.open ? "open" : "done"},
          error = ${encodeRow({ ...row, response })}
        WHERE command_id = ${id} AND status IN ('running', 'open')`.pipe(
      Effect.catch((cause) => Effect.logWarning("reach outcome not recorded", { id, cause })),
    );

  /**
   * Runs a request once and gives every repeat the same answer. It keeps running
   * when the caller hangs up, so a dropped connection never cuts it in half.
   */
  const once = (request: ReachRequest, execute: Effect.Effect<ReachResponse>) =>
    Effect.gen(function* () {
      const callerId = request.caller.environmentId;
      const id = idOf(callerId, request.requestId);
      const row: Row = { op: request.op, inputHash: reachInputHash(request.input) };
      const same = (other: Row | null) =>
        other !== null && other.op === row.op && other.inputHash === row.inputHash;
      const current = running.get(id);
      if (current !== undefined)
        return same(current) ? yield* Deferred.await(current.done) : REUSED;
      const done = Deferred.makeUnsafe<ReachResponse>();
      running.set(id, { ...row, done });
      const answer = Effect.gen(function* () {
        if (!(yield* claim(id, callerId, "running", row))) {
          const known = yield* read(id);
          if (known === undefined || !same(known.row)) return REUSED;
          if (known.closed) return WITHDRAWN;
          if (known.row?.response !== undefined) return known.row.response;
          // An earlier run of this server took it and stopped before it finished.
          if (yield* passedOn(callerId, request.requestId)) return PASSED_ON;
          if (reachRepeat(request.op, request.input) !== "message") return INTERRUPTED;
          const again = yield* execute;
          // The first run may have delivered it, so a refusal now proves nothing.
          const response =
            again.ok || again.open
              ? again
              : uncertain(
                  `The machine restarted while it handled this, so an earlier attempt may have been delivered. Check before you send it again. Trying it again was refused: ${again.error}`,
                );
          yield* record(id, row, response);
          return response;
        }
        const response = yield* execute;
        yield* record(id, row, response);
        return response;
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("reach request not recorded", { id, cause }).pipe(
            Effect.as(NOT_RECORDED),
          ),
        ),
      );
      yield* Effect.forkDetach(
        answer.pipe(
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              running.delete(id);
              return Deferred.succeed(done, exit._tag === "Success" ? exit.value : INTERRUPTED);
            }),
          ),
        ),
      );
      return yield* Deferred.await(done);
    });

  /** What became of a caller's request; `close` keeps one that never arrived from running later. */
  const outcome = (callerId: string, input: OutcomeInput) =>
    Effect.gen(function* () {
      const id = idOf(callerId, input.requestId);
      const row: Row = { op: input.op, inputHash: input.inputHash };
      if (running.has(id)) return { state: "running" } satisfies OutcomeResult;
      if (input.close === true && (yield* claim(id, callerId, "closed", row)))
        return { state: "unknown" } satisfies OutcomeResult;
      const known = yield* read(id);
      if (known === undefined) return { state: "unknown" } satisfies OutcomeResult;
      if (known.row === null || known.row.op !== row.op || known.row.inputHash !== row.inputHash)
        return { state: "mismatch" } satisfies OutcomeResult;
      if (known.closed) return { state: "unknown" } satisfies OutcomeResult;
      if (known.open) return { state: "open" } satisfies OutcomeResult;
      if (known.row.response !== undefined)
        return { state: "done", response: known.row.response } satisfies OutcomeResult;
      if (running.has(id)) return { state: "running" } satisfies OutcomeResult;
      return {
        state: (yield* passedOn(callerId, input.requestId)) ? "open" : "interrupted",
      } satisfies OutcomeResult;
    });

  return { once, outcome };
};
