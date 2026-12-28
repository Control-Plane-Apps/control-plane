/**
 * Messages between agents that will never run. Each one is recorded as
 * `agent-send.dropped` under its own start id, so it cannot start later, and
 * its sender reads one report about all of them.
 */
import { CommandId, EventId, MessageId, ThreadId } from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { peerAnswerBody, peerMessageBody } from "./agentPeers.ts";
import {
  agentDeliveryStartId,
  agentPushId,
  agentSendId,
  answerPrefix,
  LATE_ANSWER_REPORT,
} from "./agentProtocol.ts";
import type { AgentDelivery, LateAnswer } from "./agentPushes.ts";
import { instructionRefusal, managerTurnUndone } from "./coordinatorInstruction.ts";
import { holdEndedAt, outdatedReason, type ServerStart } from "./instructionAge.ts";
import type { OrchestrationEngineShape } from "./Services/OrchestrationEngine.ts";

/** The message as its sender wrote it. */
export const writtenBody = (text: string) =>
  text.startsWith(answerPrefix)
    ? text.slice(answerPrefix.length)
    : /^Answer from agent "/.test(text)
      ? peerAnswerBody(text)
      : peerMessageBody(text);

const quote = (body: string, limit: number) =>
  body.length > limit
    ? `${body.slice(0, limit)}... [${(body.length - limit).toLocaleString("en-US")} more characters]`
    : body;

const MESSAGE_CHARS = 2_000;
/** As much of a message as its sender needs to decide about it. */
export const quoteMessage = (body: string) => quote(body, MESSAGE_CHARS);
const RESULT_CHARS = 4_000;
const TOTAL_CHARS = 60_000;

export interface UndeliveredItem {
  readonly queuedAt: string;
  readonly text: string;
  readonly reason: string;
  /** An attempt may have arrived. */
  readonly uncertain?: boolean | undefined;
  /** A result of this agent, whose full text its own thread keeps. */
  readonly resultOf?: string | undefined;
}

/**
 * What one sender reads about its undelivered messages and those that still go.
 * It quotes enough of each to decide whether to send it again.
 */
export const undeliveredReport = (
  agent: { readonly title: string; readonly threadId: string },
  items: readonly UndeliveredItem[],
  waiting: readonly string[],
) => {
  const share = Math.floor(TOTAL_CHARS / items.length);
  const list = (part: readonly UndeliveredItem[]) =>
    part.map((item) => {
      const body = writtenBody(item.text);
      const limit = Math.min(share, item.resultOf ? RESULT_CHARS : MESSAGE_CHARS);
      const rest =
        item.resultOf && body.length > limit
          ? `\n  This result is shortened. Read all of it with cp_agent_read on ${item.resultOf}.`
          : "";
      return `- Queued ${item.queuedAt}. ${item.reason}\n  Message: ${quote(body, limit)}${rest}`;
    });
  const unrun = items.filter((item) => !item.uncertain);
  const uncertain = items.filter((item) => item.uncertain);
  const count = (n: number) => (n === 1 ? "A queued message" : `${n} queued messages`);
  const to = `to agent "${agent.title}" (threadId ${agent.threadId})`;
  return [
    ...(unrun.length
      ? [
          `${count(unrun.length)} ${to} could not be delivered.\n`,
          unrun.length === 1
            ? "This message did not run. Send it again only if it still applies:"
            : `None of these ${unrun.length} messages ran. Decide for each one whether it still applies, and send only those again:`,
          ...list(unrun),
        ]
      : []),
    ...(uncertain.length
      ? [
          `${unrun.length ? "\n" : ""}Unknown delivery: ${count(uncertain.length).toLowerCase()} ${to} may have arrived. Check with cp_agent_read before you send one again:`,
          ...list(uncertain),
        ]
      : []),
    ...(waiting.length
      ? [
          "\nStill in line and delivered in order. Do not send these again:",
          ...waiting.map((text) => `- ${quote(writtenBody(text), 200)}`),
        ]
      : ["\nNothing else from you is waiting for this agent."]),
  ].join("\n");
};

/** The coordinator's claim behind an instruction queued on this server. */
export const queuedClaim = (delivery: Pick<AgentDelivery, "threadId" | "messageId">) => {
  const prefix = agentSendId(delivery.threadId, "managed-v2:cp-managed-send:instruction-");
  return delivery.messageId.startsWith(prefix) ? delivery.messageId.slice(prefix.length) : null;
};

/** The claim behind an answer, or behind anything a manager on this server queued here. */
export const queuedManagerClaim = (delivery: Pick<AgentDelivery, "threadId" | "messageId">) => {
  const prefix = agentSendId(delivery.threadId, "managed-v2:cp-managed-send:answer-");
  return delivery.messageId.startsWith(prefix) ? delivery.messageId.slice(prefix.length) : null;
};

const Plan = Schema.fromJsonString(
  Schema.Struct({
    target: ThreadId,
    noticeId: MessageId,
    text: Schema.String,
    messageIds: Schema.Array(MessageId),
  }),
);
const decodePlan = Schema.decodeUnknownOption(Plan);

/**
 * The last event before a version that reports Stops first ran on this database.
 * Reports on earlier Stops would start turns about old work. Kept for good: cleanup
 * only removes receipts of threads.
 */
export const stopsReportedAfter = Effect.fn("stopsReportedAfter")(function* (
  sql: SqlClient.SqlClient,
) {
  const at = DateTime.formatIso(yield* DateTime.now);
  yield* sql`INSERT INTO orchestration_command_receipts
      (command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status)
    SELECT 'cp-stop-reports:since','server','stop-reports',${at},
      (SELECT COALESCE(MAX(sequence),0) FROM orchestration_events),'accepted'
    WHERE NOT EXISTS (SELECT 1 FROM orchestration_command_receipts WHERE command_id='cp-stop-reports:since')
    ON CONFLICT(command_id) DO NOTHING`;
  const [row] = yield* sql<{ sequence: number }>`
    SELECT result_sequence AS sequence FROM orchestration_command_receipts
    WHERE command_id='cp-stop-reports:since'`;
  return row?.sequence ?? 0;
});

interface Recipient {
  readonly threadId: ThreadId;
  readonly title: string;
}

export const makeUndeliveredSends = (
  sql: SqlClient.SqlClient,
  engine: OrchestrationEngineShape,
  server: ServerStart,
) => {
  const activity = Effect.fnUntraced(function* (input: {
    readonly id: string;
    readonly threadId: ThreadId;
    readonly kind: string;
    readonly summary: string;
    readonly payload: Record<string, unknown>;
  }) {
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* engine.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make(input.id),
      threadId: input.threadId,
      activity: {
        id: EventId.make(input.id),
        tone: "info",
        kind: input.kind,
        summary: input.summary,
        payload: input.payload,
        turnId: null,
        createdAt,
      },
      createdAt,
    });
  });

  /** The report first, then the records, so a restart in between repeats neither. */
  const report = Effect.fnUntraced(function* (
    agent: Recipient,
    plan: Omit<typeof Plan.Type, "target"> & { readonly target: ThreadId | undefined },
    summary: string,
    detail = "Its sender was told that it did not run.",
  ) {
    // With no one left to tell, the records alone keep the messages from running.
    if (plan.target !== undefined)
      yield* engine.dispatch({
        type: "thread.message.user.append",
        commandId: CommandId.make(plan.noticeId),
        threadId: plan.target,
        message: {
          messageId: plan.noticeId,
          text: plan.text,
          attachments: [],
          source: {
            kind: "agent",
            threadId: agent.threadId,
            threadTitle: agent.title,
            replyPath: [agent.threadId],
          },
        },
        createdAt: DateTime.formatIso(yield* DateTime.now),
      });
    // The head last: while it is queued, the next pass finds this plan again.
    for (const messageId of plan.messageIds.toReversed())
      yield* activity({
        id: agentDeliveryStartId(messageId),
        threadId: agent.threadId,
        kind: "agent-send.dropped",
        summary,
        payload: { messageId, detail },
      });
  });

  const REFUSED = "Queued message dropped: it can no longer be delivered";
  const planId = (head: AgentDelivery) => `cp-queued-plan:${head.messageId}`;

  /** Ends a queued instruction that was already reported. Returns the messages it covers. */
  const resume = Effect.fn("undeliveredSends.resume")(function* (head: AgentDelivery) {
    if (queuedClaim(head) === null && queuedManagerClaim(head) === null) return [];
    const [row] = yield* sql<{ payload: string; title: string }>`
      SELECT a.payload_json AS payload, t.title FROM projection_thread_activities a
      JOIN projection_threads t ON t.thread_id=a.thread_id
      WHERE a.activity_id=${planId(head)} AND a.thread_id=${head.threadId}`;
    const plan = row ? Option.getOrNull(decodePlan(row.payload)) : null;
    if (!row || !plan) return [];
    yield* report({ threadId: head.threadId, title: row.title }, plan, REFUSED);
    return plan.messageIds;
  });

  /**
   * Drops a refused head that can never start, with whatever behind it can no
   * longer be delivered either. Returns the dropped messages, none when the
   * refusal can still clear. Runs once per refused start, never per poll.
   */
  const dropRefused = Effect.fn("undeliveredSends.dropRefused")(function* (
    head: AgentDelivery,
    behind: readonly AgentDelivery[],
    coordinatorId: ThreadId | undefined,
  ) {
    const refusalOf = (delivery: AgentDelivery) => {
      if (delivery.source?.kind !== "agent") return Effect.succeed(null);
      const from = delivery.source.threadId ?? "";
      const own = queuedManagerClaim(delivery);
      if (own !== null) return managerTurnUndone(sql, own, from);
      const claim = queuedClaim(delivery);
      return claim === null
        ? Effect.succeed(null)
        : instructionRefusal(sql, claim, from, delivery.threadId, true);
    };
    const refusal = yield* refusalOf(head);
    if (!refusal?.final || head.source?.kind !== "agent") return [];
    const [agent] = yield* sql<{ title: string; able: string | null }>`
      SELECT t.title, (SELECT COALESCE(turn.completed_at,turn.requested_at) FROM projection_turns turn
        WHERE turn.thread_id=t.thread_id AND turn.turn_id IS NOT NULL
        ORDER BY turn.row_id DESC LIMIT 1) AS able
      FROM projection_threads t WHERE t.thread_id=${head.threadId}`;
    const queued = new Map(
      (yield* sql<{ id: string; at: string }>`
        SELECT message_id AS id, created_at AS at FROM projection_thread_messages
        WHERE ${sql.in(
          "message_id",
          [head, ...behind].map((item) => item.messageId),
        )}`).map((row) => [row.id, row.at]),
    );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const queuedAt = (item: AgentDelivery) =>
      queued.get(item.messageId) ?? DateTime.formatIso(DateTime.makeUnsafe(now));
    const since = queuedAt(head);
    const agentHeld = yield* holdEndedAt(sql, head.threadId, since);
    const sender = head.source.threadId;
    const failed: Array<{ item: AgentDelivery; reason: string }> = [
      { item: head, reason: refusal.detail },
    ];
    for (const item of behind) {
      const from = item.source?.kind === "agent" ? item.source.threadId : null;
      const own = queuedManagerClaim(item) !== null;
      if (item.started || (!own && queuedClaim(item) === null) || from !== sender) continue;
      const next = yield* refusalOf(item);
      const reason = next?.final
        ? next.detail
        : next === null && !own && !item.text.startsWith(answerPrefix)
          ? outdatedReason({
              now,
              queuedAt: queuedAt(item),
              able: [
                agent?.able ? Date.parse(agent.able) || 0 : 0,
                agentHeld,
                yield* holdEndedAt(sql, sender ?? "", since),
              ],
              server,
            })
          : null;
      if (reason) failed.push({ item, reason });
    }
    const [open] = yield* sql`SELECT 1 FROM projection_threads
      WHERE thread_id=${sender ?? ""} AND deleted_at IS NULL AND archived_at IS NULL`;
    const target = open ? sender : coordinatorId;
    if (!target || !agent) return [];
    const gone = new Set(failed.map(({ item }) => item.messageId));
    const plan = {
      target: ThreadId.make(target),
      noticeId: MessageId.make(`${agentPushId(head.threadId, head.messageId)}:undelivered`),
      text: undeliveredReport(
        { title: agent.title, threadId: head.threadId },
        failed.map(({ item, reason }) => ({ queuedAt: queuedAt(item), text: item.text, reason })),
        behind
          .filter(
            (item) =>
              !gone.has(item.messageId) &&
              item.source?.kind === "agent" &&
              item.source.threadId === sender,
          )
          .map((item) => item.text),
      ),
      messageIds: failed.map(({ item }) => item.messageId),
    };
    yield* activity({
      id: planId(head),
      threadId: head.threadId,
      kind: "agent-send.undeliverable",
      summary: "Queued messages can no longer be delivered",
      payload: plan,
    });
    return yield* resume(head);
  });

  /** Reports what a Stop ended, one report per Stop and sender. */
  const dropStopped = Effect.fn("undeliveredSends.dropStopped")(function* (
    agent: Recipient,
    stop: number,
    target: ThreadId | undefined,
    requests: ReadonlyArray<{
      readonly messageId: MessageId;
      readonly text: string;
      readonly queuedAt: string;
    }>,
  ) {
    yield* report(
      agent,
      {
        target,
        noticeId: MessageId.make(
          `${agentPushId(agent.threadId, `stopped-${stop}`)}:undelivered:${target}`,
        ),
        text: undeliveredReport(
          agent,
          requests.map((request) => ({
            ...request,
            reason: "The agent was stopped before it took this message.",
          })),
          [],
        ),
        messageIds: requests.map((request) => request.messageId),
      },
      "Queued message dropped: the agent was stopped",
    );
  });

  /** Tells the asker that the answer came after the result it got. */
  const reportLateAnswer = ({ requestId, text, target, ...agent }: LateAnswer) =>
    report(
      agent,
      {
        target,
        noticeId: MessageId.make(agentPushId(agent.threadId, requestId) + LATE_ANSWER_REPORT),
        text: `About your request to agent "${agent.title}" (threadId ${agent.threadId}): ${quote(writtenBody(text), 200)}\n\nThe agent answered your request in a later turn, after this result. Read its thread for that answer.`,
        messageIds: [],
      },
      "",
    );

  /** Ends what a Stop from before this version left behind. It is old work, so no one is told. */
  const endQuietly = (agent: Recipient, messageId: MessageId) =>
    report(
      agent,
      { target: undefined, noticeId: messageId, text: "", messageIds: [messageId] },
      "Queued message ended: the agent was stopped",
      "The Stop came before an update of Control Plane, so its sender was not told.",
    );

  return { resume, dropRefused, dropStopped, reportLateAnswer, endQuietly };
};
