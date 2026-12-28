import * as NodeCrypto from "node:crypto";

import { CommandId, EventId, MessageId, type ThreadId, type TurnId } from "@cp/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { agentNoticeId } from "../../../orchestration/agentProtocol.ts";
import type { OrchestrationEngineShape } from "../../../orchestration/Services/OrchestrationEngine.ts";
import type { InstructionLookup } from "./instructionLookup.ts";
import {
  ENDED_CLAIM_PREFIX,
  INSTRUCTION_LIMIT,
  INSTRUCTION_RATE_LIMIT,
  INSTRUCTION_RATE_WINDOW_MS,
  instructionWindow,
  PLACED_CLAIM_KIND,
  unfinishedClaims,
} from "./instructionWindow.ts";

/**
 * The refusal of a repeat. It never says that nothing was sent: the sender may be retrying
 * because it did not hear back about the first attempt.
 */
export const ALREADY_CLAIMED =
  "The same message was already claimed in this turn, so this attempt was not sent. The first one may have arrived.";

/** No claim was taken, so nothing may be sent. `detail` is written for the sender. */
export class InstructionRefused extends Schema.TaggedError<InstructionRefused>()(
  "InstructionRefused",
  { detail: Schema.String },
) {}

export interface InstructionRequest {
  readonly sender: ThreadId;
  readonly target: ThreadId;
  /** The sender's running turn. The same text is one instruction within it. */
  readonly active: TurnId;
  /** The message that started that turn. */
  readonly parent: MessageId | null;
  readonly text: string;
  /** Set when a manager sends to a worker it created. Its coordinator hears about a limit. */
  readonly manager?: {
    readonly title: string;
    readonly targetTitle: string;
    readonly coordinator: ThreadId;
  };
  /**
   * Set when that manager's thread lives on a linked machine. The claim is then kept
   * in the coordinator's thread, with the id of the message it covers.
   */
  readonly placed?: { readonly reset: string | null; readonly message: string };
  /**
   * The target's open question that this answers. Its first answer needs no free slot,
   * because the target cannot go on without it. It counts like any other instruction.
   */
  readonly question?: MessageId | undefined;
}

const encodeKey = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
export const instructionDigest = (parts: readonly unknown[]) =>
  encodeKey(parts).pipe(
    Effect.map((key) => NodeCrypto.createHash("sha256").update(key).digest("hex")),
    Effect.orDie,
  );

type Limit = "hourly" | "unfinished";

// A send this young can still be on its way, so nothing is said about it yet.
const LOOKUP_AFTER_MS = 2 * 60 * 1000;

/**
 * Closes the claims whose message neither waits nor runs where the agent works, such as a
 * lost one or one with an unverified result. Returns how many, or why nobody can tell.
 */
const closeEnded = Effect.fn("closeEndedInstructions")(function* (
  sql: SqlClient.SqlClient,
  engine: OrchestrationEngineShape,
  { sender, target, active, placed }: InstructionRequest,
  holder: ThreadId,
  lookup: InstructionLookup,
) {
  const now = yield* DateTime.now;
  const rows = yield* unfinishedClaims(
    sql,
    sender,
    target,
    active,
    DateTime.formatIso(DateTime.subtract(now, { milliseconds: LOOKUP_AFTER_MS })),
    placed && { holder, reset: placed.reset },
  );
  if (!rows.length) return 0;
  const found = yield* lookup(target, new Set(rows.map(({ message }) => message)));
  if ("unknown" in found) return found.unknown;
  const open = new Set(rows.filter((row) => found.open.has(row.message)).map((row) => row.claim));
  const ended = new Set(rows.map((row) => row.claim).filter((claim) => !open.has(claim)));
  const createdAt = DateTime.formatIso(now);
  for (const claim of ended) {
    const id = ENDED_CLAIM_PREFIX + claim;
    yield* engine.dispatch({
      type: "thread.activity.append",
      threadId: holder,
      commandId: CommandId.make(id),
      createdAt,
      activity: {
        id: EventId.make(id),
        kind: "agent-instruction.ended",
        tone: "info",
        summary: "Instruction no longer waits or runs",
        payload: { claim },
        turnId: null,
        createdAt,
      },
    });
  }
  return ended.size;
});

// Claim ids are UUIDs.
const CLAIM_ID_LENGTH = 36;

// One notice at a time, so two refusals never both find that none was sent.
const noticeLock = Semaphore.makeUnsafe(1);

/**
 * Tells the coordinator that one of its managers is held back, once per episode.
 *
 * The notice's id names the last claim before the refusal, so refusals of the same
 * episode share it, also after a restart. An episode in which single instructions
 * still get through lasts at least a rate window, unless the user reset it. A notice
 * that could not be stored is tried again under a new id at the next refusal.
 *
 * Returns whether the coordinator has the notice for this episode.
 */
const noticeLimit = (
  sql: SqlClient.SqlClient,
  engine: OrchestrationEngineShape,
  { sender, target }: InstructionRequest,
  manager: NonNullable<InstructionRequest["manager"]>,
  hit: { limit: Limit; last: string; reset: string | null; reason: string },
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const prefix = agentNoticeId(
      manager.coordinator,
      sender,
      `instruction-limit:${hit.limit}:${target}:`,
    );
    const [previous] = yield* sql<{ last: string; at: string; reset: string | null }>`
      SELECT a.activity_id AS last, r.accepted_at AS at, json_extract(a.payload_json,'$.reset') AS reset
      FROM orchestration_command_receipts r JOIN projection_thread_activities a
        ON a.activity_id=substr(r.command_id,length(${prefix})+1,${CLAIM_ID_LENGTH})
      WHERE r.command_id >= ${prefix} AND r.command_id < ${prefix} || '~' AND +r.status='accepted'
      ORDER BY r.result_sequence DESC LIMIT 1`;
    const recent = DateTime.formatIso(
      DateTime.subtract(now, { milliseconds: INSTRUCTION_RATE_WINDOW_MS }),
    );
    if (
      previous &&
      previous.reset === hit.reset &&
      (previous.last === hit.last || previous.at > recent)
    )
      return true;
    const episode = prefix + hit.last;
    // A refused command stays refused under its id.
    const [failed] = yield* sql<{ count: number }>`
      SELECT count(*) AS count FROM orchestration_command_receipts
      WHERE command_id >= ${episode} AND command_id < ${episode} || '~' AND +status='rejected'`;
    const id = failed?.count ? `${episode}:${failed.count}` : episode;
    const createdAt = DateTime.formatIso(now);
    yield* engine.dispatch({
      type: "thread.message.user.append",
      threadId: manager.coordinator,
      commandId: CommandId.make(id),
      createdAt,
      message: {
        messageId: MessageId.make(id),
        text: `Automatic notice from Control Plane, not a message from the user. The manager "${manager.title}" (threadId ${sender}) could not send its next instruction to "${manager.targetTitle}" (threadId ${target}). ${hit.reason} Nothing was sent. Check whether the two only keep answering each other. If so, stop them. If the work is real, it can go on by itself as described above. You get this notice once, not for every refused send.`,
        attachments: [],
        source: {
          kind: "agent",
          threadId: sender,
          threadTitle: manager.title,
          replyPath: [sender],
        },
      },
    });
    return true;
  }).pipe(
    noticeLock.withPermit,
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("coordinator was not told about an instruction limit", {
            sender,
            target,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(false)),
    ),
  );

/**
 * Reserves one instruction from `sender` to `target`. Only the caller that gets the
 * claim may send, once. A repeat of the same text in the same turn is refused, as is
 * more than the limits allow. Release the claim only on proof that nothing was sent.
 *
 * Bounds the unfinished instructions, and how fast new ones follow, across reports and
 * restarts. Only a message from the user to the sender resets both.
 */
export const claimInstruction = Effect.fn("claimInstruction")(function* (
  sql: SqlClient.SqlClient,
  engine: OrchestrationEngineShape,
  request: InstructionRequest,
  /** Asked once, only when the unfinished limit would refuse this send. */
  lookup?: InstructionLookup,
) {
  const { sender, target, active, parent, manager, placed, question = null } = request;
  const refuse = (reason: string) =>
    new InstructionRefused({ detail: reason + " Nothing was sent." });
  const owner = manager ? "its manager" : "the coordinator";
  const user = manager ? "the manager" : "the coordinator";
  const holder = placed && manager ? manager.coordinator : sender;
  const limited = Effect.fnUntraced(function* (
    limit: Limit,
    window: { last: string | null; reset: string | null },
    reason: string,
  ) {
    if (!manager || !window.last) return yield* refuse(reason);
    const told = yield* noticeLimit(sql, engine, request, manager, {
      limit,
      last: window.last,
      reset: window.reset,
      reason,
    });
    return yield* refuse(
      `${reason} ${
        told
          ? "The coordinator has been told."
          : "The coordinator could not be told. The next refused send tries that again."
      }`,
    );
  });
  const key = yield* instructionDigest([sender, target, active, request.text.trim()]);
  // Concurrent distinct sends can observe the same next slot, and a rewind takes claims
  // away but leaves their slots taken. After a confirmed collision, never after an
  // uncertain dispatch, re-read and go on behind the claim that holds the slot. Each
  // round passes one more claim, so this ends at a free slot or at a limit.
  let taken: { readonly by: EventId; readonly reset: string | null } | undefined;
  let checked: number | string | undefined;
  while (true) {
    const now = yield* DateTime.now;
    const [window] = yield* instructionWindow(
      sql,
      sender,
      target,
      active,
      key,
      DateTime.formatIso(DateTime.subtract(now, { milliseconds: INSTRUCTION_RATE_WINDOW_MS })),
      placed && { holder, reset: placed.reset },
      question,
    );
    if (!window) return yield* refuse(`The turn of ${user} is no longer active.`);
    if (window.duplicate) return yield* new InstructionRefused({ detail: ALREADY_CLAIMED });
    const exempt = question !== null && !window.answered;
    if (window.unfinished >= INSTRUCTION_LIMIT && !exempt && lookup && checked === undefined) {
      checked = yield* closeEnded(sql, engine, request, holder, lookup);
      if (checked !== 0 && typeof checked === "number") continue;
    }
    const full = window.unfinished >= INSTRUCTION_LIMIT;
    const note = typeof checked === "string" ? checked + " " : "";
    if (window.recent >= INSTRUCTION_RATE_LIMIT && window.rateSlot) {
      const opens = DateTime.formatIso(
        DateTime.add(DateTime.makeUnsafe(window.rateSlot), {
          milliseconds: INSTRUCTION_RATE_WINDOW_MS,
        }),
      );
      return yield* limited(
        "hourly",
        window,
        `Hourly limit: ${owner} sent ${window.recent} instructions to this agent in the last 60 minutes, finished or not, and the limit is ${INSTRUCTION_RATE_LIMIT}. ${
          full
            ? `The agent also has ${window.unfinished} unfinished instructions, and that limit is ${INSTRUCTION_LIMIT}. ${note}The next send is allowed at ${opens} at the earliest, and only after one of them finishes. A new user message to ${user} resets both limits.`
            : `The next send is allowed at ${opens}. A new user message to ${user} resets this limit.`
        }`,
      );
    }
    if (full && !exempt)
      return yield* limited(
        "unfinished",
        window,
        `This agent already has ${window.unfinished} unfinished instructions from ${owner}, and the limit is ${INSTRUCTION_LIMIT}. ${note}A slot opens when one of them finishes. A new user message to ${user} resets this limit.`,
      );
    // Contenders for the same slot share a command receipt. Only the winner
    // may deliver, even if the process exits before the receiver acknowledges.
    const id = EventId.make(NodeCrypto.randomUUID());
    const createdAt = DateTime.formatIso(now);
    // Each slot follows the claim before it. Unlike a count, that stays unique
    // after retention removes old claims.
    const last = taken?.reset === window.reset ? taken.by : window.last;
    const slot =
      "cp-instruction:" + (yield* instructionDigest([sender, target, window.reset, last]));
    const receipt = yield* engine.dispatch({
      type: "thread.activity.append",
      threadId: holder,
      commandId: CommandId.make(slot),
      activity: {
        id,
        kind: placed ? PLACED_CLAIM_KIND : "agent-instruction.claim",
        tone: "info",
        summary: manager ? "Reserved a manager instruction" : "Reserved a coordinator instruction",
        payload: {
          target,
          parent,
          reset: window.reset,
          key,
          tracked: true,
          ...(question ? { question } : {}),
          ...(manager ? { manager: true } : {}),
          ...(placed ? { sender, message: placed.message } : {}),
        },
        turnId: placed ? null : active,
        createdAt,
      },
      createdAt,
    });
    const event = Option.getOrUndefined(
      yield* engine.readEvents(receipt.sequence - 1, 1).pipe(Stream.runHead),
    );
    if (event?.type !== "thread.activity-appended" || event.commandId !== slot)
      return yield* refuse("Cannot verify the delivery slot.");
    if (event.payload.activity.id === id) return { key: id, turnId: active };
    taken = { by: event.payload.activity.id, reset: window.reset };
  }
});

/** Frees a claim whose message provably never left. `holder` is the thread that keeps it. */
export const releaseInstruction = Effect.fn("releaseInstruction")(function* (
  engine: OrchestrationEngineShape,
  holder: ThreadId,
  claim: EventId,
  turnId: TurnId | null,
) {
  const id = "cp-instruction-refused:" + claim;
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  yield* engine.dispatch({
    type: "thread.activity.append",
    threadId: holder,
    commandId: CommandId.make(id),
    createdAt,
    activity: {
      id: EventId.make(id),
      kind: "agent-instruction.refused",
      tone: "info",
      summary: "Instruction refused before delivery",
      payload: { claim },
      turnId,
      createdAt,
    },
  });
});
