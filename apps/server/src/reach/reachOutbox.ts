/**
 * Messages this server sent to linked machines whose outcome is not known yet.
 * A row exists from before the first attempt until the outcome is known, so a
 * message keeps its id, and still reaches an outcome, when this server restarts
 * or the calling turn ends. Rows live in `orchestration_command_receipts` under
 * their own aggregate kind, which servers without this module leave alone.
 * Fork-owned; see docs/internals/assistant-cross-server-reach.md.
 *
 * @module reachOutbox
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

const Detail = Schema.Struct({
  op: Schema.String,
  inputHash: Schema.String,
  machineId: Schema.String,
  machineLabel: Schema.String,
  threadId: Schema.String,
  /** The start of the message, so a late report can name it. */
  preview: Schema.String,
  /** A message, whose place before later ones from the same thread matters. */
  ordered: Schema.optionalKey(Schema.Literal(true)),
  /** Passed on for another machine, whose request waits for this outcome. */
  relay: Schema.optionalKey(Schema.Struct({ callerId: Schema.String, requestId: Schema.String })),
});
const DetailJson = Schema.fromJsonString(Detail);
const encodeDetail = Schema.encodeSync(DetailJson);
const decodeDetail = Schema.decodeUnknownOption(DetailJson);

export interface OpenSend extends Schema.Schema.Type<typeof Detail> {
  readonly requestId: string;
  readonly sentAt: string;
  /** Proven: nothing left this machine, or the other one never began it. */
  readonly unsent: boolean;
}

const PREFIX = "cp-reach-sent:";
/** The id under which a message is kept here, also as the `message_id` of its open send. */
export const reachSentId = (requestId: string) => PREFIX + requestId;
export const isReachSentId = (id: string) => id.startsWith(PREFIX);

/** Whether the outcome of this message is still looked up and reported. */
export const keepsReachSend = (sql: SqlClient.SqlClient, id: string) =>
  sql`SELECT 1 FROM orchestration_command_receipts
    WHERE command_id = ${id} AND aggregate_kind = 'reach-sent'`.pipe(
    Effect.map((rows) => rows.length > 0),
  );

export const makeReachOutbox = (sql: SqlClient.SqlClient) => {
  // Sends a call is still working on, with its turn. Everything else open is left to the bridge.
  const active = new Map<string, string | null>();
  // Read from the database once; this server is the only writer.
  let open: Map<string, OpenSend> | null = null;

  const load = Effect.gen(function* () {
    if (open !== null) return open;
    const rows = yield* sql<{ id: string; sentAt: string; status: string; detail: string | null }>`
      SELECT command_id AS id, accepted_at AS "sentAt", status, error AS detail
      FROM orchestration_command_receipts WHERE aggregate_kind = 'reach-sent'`;
    if (open !== null) return open;
    const found = new Map<string, OpenSend>();
    for (const row of rows) {
      const detail = decodeDetail(row.detail);
      const requestId = row.id.slice(PREFIX.length);
      if (Option.isSome(detail))
        found.set(requestId, {
          ...detail.value,
          requestId,
          sentAt: row.sentAt,
          unsent: row.status === "unsent",
        });
    }
    open = found;
    return found;
  });

  const add = (requestId: string, detail: typeof Detail.Type, turn: string | null) =>
    Effect.gen(function* () {
      const sends = yield* load;
      const sentAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error)
        VALUES (${PREFIX + requestId}, 'reach-sent', ${detail.machineId}, ${sentAt}, 0, 'sending',
          ${encodeDetail(detail)})`;
      active.set(requestId, turn);
      sends.set(requestId, { ...detail, requestId, sentAt, unsent: false });
    });

  const remove = (requestId: string) =>
    Effect.gen(function* () {
      (yield* load).delete(requestId);
      active.delete(requestId);
      yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id = ${PREFIX + requestId}`;
    }).pipe(
      Effect.catch((cause) => Effect.logWarning("reach send not cleared", { requestId, cause })),
    );

  /** The call is over without an outcome: the bridge finds it out. */
  const release = (requestId: string, unsent: boolean) =>
    Effect.gen(function* () {
      const send = open?.get(requestId);
      if (send !== undefined && unsent) {
        open?.set(requestId, { ...send, unsent: true });
        yield* sql`UPDATE orchestration_command_receipts SET status = 'unsent'
          WHERE command_id = ${PREFIX + requestId}`;
      }
    }).pipe(
      Effect.catch((cause) => Effect.logWarning("reach send not marked", { requestId, cause })),
      Effect.ensuring(Effect.sync(() => void active.delete(requestId))),
    );

  const unsettled = load.pipe(
    Effect.map((sends) => [...sends.values()].filter((send) => !active.has(send.requestId))),
    Effect.catch((cause) =>
      Effect.logWarning("reach sends not read", { cause }).pipe(
        Effect.as([] as ReadonlyArray<OpenSend>),
      ),
    ),
  );

  /**
   * Open messages from an earlier turn of the same thread to the same machine,
   * oldest first. `active`: its call has not let go of it yet.
   */
  const earlier = (requestId: string) => {
    const own = open?.get(requestId);
    if (own === undefined) return [];
    return [...open!.values()]
      .filter(
        (send) =>
          send.ordered &&
          !send.unsent &&
          send.requestId !== requestId &&
          send.threadId === own.threadId &&
          send.machineId === own.machineId &&
          !(active.has(send.requestId) && active.get(send.requestId) === active.get(requestId)),
      )
      .map((send) => ({ send, active: active.has(send.requestId) }));
  };

  return { add, remove, release, unsettled, earlier };
};
