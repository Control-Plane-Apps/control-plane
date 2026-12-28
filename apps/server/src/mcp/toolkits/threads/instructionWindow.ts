import type { EventId, MessageId, OrchestrationMessage, ThreadId, TurnId } from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import type { AgentMachinesShape } from "../../../agentMachines/AgentMachines.ts";
import {
  AGENT_STOP_PREFIX,
  agentPushId,
  agentSendId,
} from "../../../orchestration/agentProtocol.ts";
import { answerClaim } from "../../../orchestration/managedClarification.ts";
import { supersededId } from "../../../orchestration/resultHandover.ts";

/** Unfinished instructions a coordinator or manager may have with one of its agents. */
export const INSTRUCTION_LIMIT = 32;
/** New instructions, finished or not, it may send that agent per window. */
export const INSTRUCTION_RATE_LIMIT = 48;
export const INSTRUCTION_RATE_WINDOW_MS = 60 * 60 * 1000;

/** Receipt of a claim whose message a lookup proved to be over. The claim id follows. */
export const ENDED_CLAIM_PREFIX = "cp-instruction-ended:";
/** A claim of a manager whose thread lives on a linked machine. */
export const PLACED_CLAIM_KIND = "agent-instruction.managed";

// Every message sent under a claim carries the claim in its id, so what became
// of it can be looked up without a stored link. A message sent any other way
// has no such id and counts as unfinished until the next user message.
// Delivery rechecks an "instruction" against the coordinator that sent it. Answers and
// everything a manager sends use the other form, and keep the checks of ordinary sends.
const instructionCommand = "cp-managed-send:instruction-";
const answerCommand = "cp-managed-send:answer-";

/** Command id of a local send under `claim`. */
export const claimedCommandId = (claim: EventId, ordinary: boolean) =>
  (ordinary ? answerCommand : instructionCommand) + claim;
/** Message id of a local send that starts at once. A queued one is built from its command id. */
export const claimedMessageId = (target: ThreadId, claim: EventId) =>
  `agent-message:${target}:${claim}`;
/** Receipt id of a linked answer or manager send. `cp-remote-send:<target>:` precedes it. */
export const claimedAnswerReceipt = (claim: EventId) => `answer-${claim}`;

/** The turn `sender` runs now, and the last user message its turns took up. */
const userBoundary = (sql: SqlClient.SqlClient, sender: ThreadId, active: TurnId) => sql`
    current_turn AS (
      SELECT t.row_id FROM projection_thread_sessions s
      JOIN projection_turns t ON t.thread_id=s.thread_id AND t.turn_id=s.active_turn_id
      WHERE s.thread_id=${sender} AND s.active_turn_id=${active} AND t.state='running'
    ), boundary AS (
      SELECT m.message_id FROM projection_thread_messages m
      WHERE m.thread_id=${sender} AND m.role='user'
        AND (json_extract(m.source_json,'$.kind')='remote-user' OR
          (m.source_json IS NULL AND m.message_id NOT GLOB 'agent-*' AND
            (m.message_id NOT GLOB 'cp-*' OR m.message_id GLOB 'cp-status:*:answer'
              OR m.message_id GLOB 'cp-status:*:question:*'
              OR m.message_id GLOB 'cp-status:*:line:*')))
        AND m.message_id IN (
          SELECT t.pending_message_id FROM projection_turns t
          WHERE t.thread_id=${sender} AND t.turn_id IS NOT NULL
            AND t.row_id <= (SELECT row_id FROM current_turn)
          UNION
          SELECT json_extract(a.payload_json,'$.requestId')
          FROM projection_thread_activities a CROSS JOIN projection_turns t
            ON t.thread_id=a.thread_id AND t.turn_id=a.turn_id
          WHERE a.thread_id=${sender} AND a.kind='provider.user-steer.accepted'
            AND t.row_id <= (SELECT row_id FROM current_turn)
        )
      ORDER BY m.rowid DESC LIMIT 1
    )`;

/** The last user message a thread took up. Its machine tells this to a manager's home. */
export const lastUserMessage = (sql: SqlClient.SqlClient, sender: ThreadId, active: TurnId) =>
  sql<{ id: string | null }>`WITH ${userBoundary(sql, sender, active)}
    SELECT (SELECT message_id FROM boundary) AS id`;

/**
 * Whether this turn already sent `target` the text behind `key`, with either send tool.
 * A send that provably never left does not count. With an `own` claim only earlier ones
 * do, so of two sends at the same time exactly the first goes out.
 */
export const alreadySaid = (
  sql: SqlClient.SqlClient,
  sender: ThreadId,
  target: ThreadId,
  active: TurnId,
  key: string,
  /** The caller's own claim. */
  own: EventId | null,
) => sql`
  SELECT 1 FROM projection_thread_activities a
  WHERE a.thread_id=${sender} AND a.turn_id=${active}
    AND a.kind IN ('agent-instruction.claim','agent-instruction.sent','agent-reply.resume','agent-reply.clarification')
    AND json_extract(a.payload_json,'$.target')=${target}
    AND (${own} IS NULL OR a.rowid < (SELECT rowid FROM projection_thread_activities WHERE activity_id=${own}))
    AND ${key} IN (json_extract(a.payload_json,'$.key'),json_extract(a.payload_json,'$.step'))
    AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts r WHERE r.status='accepted'
      AND r.command_id IN ('cp-instruction-refused:' || a.activity_id,'cp-reply-refused:' || a.activity_id,
        'cp-clarification-refused:' || a.activity_id))
  LIMIT 1`;

interface PlacedClaims {
  readonly holder: ThreadId;
  readonly reset: string | null;
}

/** Whether a message as clients see it is one `userBoundary` counts as the user's own. */
const fromUser = ({ id, role, source }: Pick<OrchestrationMessage, "id" | "role" | "source">) =>
  role === "user" &&
  (source
    ? source.kind === "remote-user"
    : !id.startsWith("agent-") &&
      (!id.startsWith("cp-") || /^cp-status:.*:(answer$|question:|line:)/.test(id)));

const RESET_TURNS = 16;
const RESET_PAGES = 8;

/**
 * The user message a placed manager's limits count from. Its machine reports it. A new one
 * is used only once it is found among the user's messages in the manager's own thread,
 * after the one used last and not dated in the future. Until then the limits go on from
 * the last one that was.
 */
export const verifiedReset = Effect.fn("verifiedReset")(function* (
  sql: SqlClient.SqlClient,
  machines: Pick<AgentMachinesShape, "thread">,
  at: { readonly holder: ThreadId; readonly manager: ThreadId; readonly machineId: string },
  reported: string | null,
) {
  const [last] = yield* sql<{ reset: string | null }>`
    SELECT json_extract(payload_json,'$.reset') AS reset FROM projection_thread_activities
    WHERE thread_id=${at.holder} AND kind=${PLACED_CLAIM_KIND}
      AND json_extract(payload_json,'$.sender')=${at.manager}
    ORDER BY rowid DESC LIMIT 1`;
  // Without an earlier claim there is nothing a reset could free.
  if (!last || last.reset === reported) return reported;
  if (reported === null) return last.reset;
  const now = yield* DateTime.now;
  let cursor: string | undefined;
  // From the newest page back, so the one used last shows up before anything older than it.
  for (let page = 0; page < RESET_PAGES; page++) {
    const read = yield* Effect.result(
      machines.thread(at.machineId, at.manager, RESET_TURNS, cursor),
    );
    const detail = read._tag === "Success" ? Option.getOrNull(read.success) : null;
    if (!detail) return last.reset;
    const { messages } = detail.thread;
    const found = messages.findIndex(({ id }) => id === reported);
    const used = messages.findIndex(({ id }) => id === last.reset);
    const message = messages[found];
    if (message)
      return fromUser(message) &&
        found > used &&
        !DateTime.isGreaterThan(DateTime.makeUnsafe(message.createdAt), now)
        ? reported
        : last.reset;
    if (used >= 0) return last.reset;
    const next = detail.page?.hasMore ? detail.page.beforeCursor : undefined;
    if (!next || next === cursor) return last.reset;
    cursor = next;
  }
  return last.reset;
});

/** The claims of `sender` on `target`, the messages they cover, and which are finished. */
const claimTables = (
  sql: SqlClient.SqlClient,
  sender: ThreadId,
  target: ThreadId,
  active: TurnId,
  placed: PlacedClaims | undefined,
) => {
  const push = agentPushId(target, "");
  const remote = `cp-remote-send:${target}:`;
  return sql`${
    placed
      ? sql`current_turn AS (SELECT 1 AS row_id),
              boundary AS (SELECT ${placed.reset} AS message_id)`
      : userBoundary(sql, sender, active)
  }, claims AS MATERIALIZED (
        SELECT c.rowid AS position, c.activity_id AS id, c.created_at,
          json_extract(c.payload_json,'$.key') AS key,
          json_extract(c.payload_json,'$.parent') AS parent,
          json_extract(c.payload_json,'$.question') AS question,
          json_extract(c.payload_json,'$.message') AS message,
          json_extract(c.payload_json,'$.tracked') AS tracked,
          refused.command_id AS refused,
          refused.command_id IS NULL
            AND json_extract(c.payload_json,'$.reset') IS (SELECT message_id FROM boundary) AS live
        FROM projection_thread_activities c LEFT JOIN orchestration_command_receipts refused
          ON refused.command_id='cp-instruction-refused:' || c.activity_id AND refused.status='accepted'
        WHERE c.thread_id=${placed?.holder ?? sender}
          AND c.kind=${placed ? PLACED_CLAIM_KIND : "agent-instruction.claim"}
          AND (${placed ? sender : null} IS NULL OR json_extract(c.payload_json,'$.sender')=${sender})
          AND json_extract(c.payload_json,'$.target')=${target}
      ), sent AS MATERIALIZED (
        SELECT id AS claim, message FROM claims WHERE live AND message IS NOT NULL
        UNION ALL
        SELECT c.id, prefix.column1 || c.id
        FROM claims c CROSS JOIN (VALUES
          (${claimedMessageId(target, "" as EventId)}),
          (${agentSendId(target, `managed-v2:${instructionCommand}`)}),
          (${agentSendId(target, `managed-v2:${answerCommand}`)}),
          (${remote + "instruction-"}),
          (${remote + claimedAnswerReceipt("" as EventId)})
        ) prefix WHERE c.live AND c.message IS NULL
      ), requests AS MATERIALIZED (
        SELECT pending_message_id AS message, max(state IN ('pending','running')) AS open
        FROM projection_turns WHERE thread_id=${target} AND pending_message_id IS NOT NULL
        GROUP BY pending_message_id
      ), finished AS (
        SELECT claim FROM sent JOIN requests USING (message) WHERE NOT open
        UNION ALL
        SELECT claim FROM projection_thread_activities a CROSS JOIN sent
          ON sent.message=json_extract(a.payload_json,'$.messageId')
        WHERE a.thread_id=${target} AND a.kind='agent-send.dropped'
        UNION ALL
        SELECT claim FROM projection_thread_activities a CROSS JOIN sent
          ON sent.message=json_extract(a.payload_json,'$.requestId')
        WHERE a.thread_id=${target} AND a.kind='provider.turn.start.failed'
          AND json_extract(a.payload_json,'$.deliveryHeld') IS NULL
          AND json_extract(a.payload_json,'$.resultDelivery') IS NULL
        UNION ALL
        -- A linked result's id continues with its placement after a colon.
        SELECT claim FROM sent CROSS JOIN orchestration_command_receipts r
          ON r.command_id >= ${push} || sent.message AND r.command_id < ${push} || sent.message || ';'
        WHERE r.command_id NOT GLOB '*:lost' AND r.command_id NOT GLOB '*:unverified'
        UNION ALL
        -- A failed one was given up and may have arrived, so its claim still counts per hour.
        SELECT claim FROM sent CROSS JOIN (VALUES
          (${supersededId("")}), ('cp-queued-failed:'), ('cp-remote-dismissed:'), ('cp-queued-handoff-blocked:')
        ) ending CROSS JOIN orchestration_command_receipts r
          ON r.command_id = ending.column1 || sent.message
        WHERE +r.status='accepted'
        UNION ALL
        -- Stopped before a turn adopted it.
        SELECT claim FROM sent CROSS JOIN orchestration_command_receipts r
          ON r.command_id=${`${AGENT_STOP_PREFIX}${sender}:${target}:`} || sent.message
        WHERE +r.status='accepted'
          AND NOT EXISTS (SELECT 1 FROM requests WHERE requests.message=sent.message AND open)
        UNION ALL
        -- An answer to a running agent joins the turn that asked.
        SELECT claim FROM sent CROSS JOIN projection_thread_messages m ON m.message_id=sent.message
          CROSS JOIN projection_turns t ON t.thread_id=${target}
            AND t.turn_id=json_extract(m.source_json,'$.answerTurnId')
        WHERE t.state IN ('completed','error','interrupted')
        UNION ALL
        SELECT c.id FROM claims c CROSS JOIN projection_thread_activities a
          ON a.activity_id=${`cp-confirmed:${answerClaim(target, "" as MessageId)}`} || c.parent
          CROSS JOIN orchestration_command_receipts r
          ON r.command_id >= ${push} || json_extract(a.payload_json,'$.assignment')
            AND r.command_id < ${push} || json_extract(a.payload_json,'$.assignment') || ';'
        WHERE c.live AND json_extract(a.payload_json,'$.claim')=c.id
          AND r.command_id NOT GLOB '*:lost' AND r.command_id NOT GLOB '*:unverified'
        UNION ALL
        -- A lookup found it neither waiting nor running.
        SELECT c.id FROM claims c CROSS JOIN orchestration_command_receipts r
          ON r.command_id=${ENDED_CLAIM_PREFIX} || c.id
        WHERE c.live AND +r.status='accepted'
      )`;
};

/**
 * What a coordinator or manager already sent an agent since the last user message.
 *
 * A claim is finished only when a durable record says so: its result was
 * delivered, its own turn ended, or it was dropped or never started. Queued,
 * running, unverified, lost and unknown sends all lack one and stay unfinished.
 * That evidence is read only once the claims alone could reach the limit, so
 * `unfinished` is an upper bound below it.
 *
 * Returns no row when `active` is no longer the sender's running turn. A `placed`
 * manager runs on a linked machine, which reports its turn and last user message.
 * Its claims are kept in the `holder` thread here.
 */
export function instructionWindow(
  sql: SqlClient.SqlClient,
  sender: ThreadId,
  target: ThreadId,
  active: TurnId,
  key: string,
  /** Claims after this time count toward the rate limit. */
  since: string,
  placed?: PlacedClaims,
  /** Reports whether a claim already answers this question. */
  question: MessageId | null = null,
) {
  // Eligibility is built once per call. CROSS JOIN keeps accepted steers on the
  // outside so SQLite looks up each associated turn by (thread_id, turn_id).
  // The unary + keeps receipt lookups on their key instead of an index built on status.
  return sql<{
    reset: string | null;
    last: string | null;
    unfinished: number;
    recent: number;
    rateSlot: string | null;
    duplicate: number;
    answered: number;
  }>`
      WITH ${claimTables(sql, sender, target, active, placed)}
      SELECT (SELECT message_id FROM boundary) AS reset,
        (SELECT id FROM claims ORDER BY position DESC LIMIT 1) AS last,
        CASE WHEN count(*) FILTER (WHERE live) < ${INSTRUCTION_LIMIT} THEN count(*) FILTER (WHERE live)
          ELSE (SELECT count(*) FROM claims WHERE live AND id NOT IN (SELECT claim FROM finished))
        END AS unfinished,
        count(*) FILTER (WHERE live AND created_at > ${since}) AS recent,
        -- Once this one leaves the window, the rate limit has room again.
        (SELECT created_at FROM claims WHERE live
          ORDER BY created_at DESC LIMIT 1 OFFSET ${INSTRUCTION_RATE_LIMIT - 1}) AS "rateSlot",
        count(*) FILTER (WHERE refused IS NULL AND key=${key}) AS duplicate,
        count(*) FILTER (WHERE refused IS NULL AND question=${question}) AS answered
      FROM claims HAVING EXISTS (SELECT 1 FROM current_turn)`;
}

/**
 * Unfinished claims made before `before`, with every id their message can have. Leaves
 * out those of versions whose messages did not carry the claim.
 */
export const unfinishedClaims = (
  sql: SqlClient.SqlClient,
  sender: ThreadId,
  target: ThreadId,
  active: TurnId,
  before: string,
  placed?: PlacedClaims,
) => sql<{ claim: EventId; message: string }>`
  WITH ${claimTables(sql, sender, target, active, placed)}
  SELECT sent.claim, sent.message FROM sent JOIN claims ON claims.id=sent.claim
  WHERE claims.tracked AND claims.created_at < ${before} AND sent.claim NOT IN (SELECT claim FROM finished)
  ORDER BY claims.position`;
