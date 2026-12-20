import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt } from "./baseSchemas.ts";

export const QuietActivity = Schema.Struct({
  id: Schema.String,
  at: IsoDateTime,
  source: Schema.String,
  action: Schema.String,
  result: Schema.optionalKey(Schema.String),
  messageId: Schema.optionalKey(Schema.String),
  turnId: Schema.optionalKey(Schema.String),
  threadId: Schema.optionalKey(Schema.String),
});
export type QuietActivity = typeof QuietActivity.Type;

export const QuietSummaryItem = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  environmentId: Schema.optionalKey(Schema.String),
  coordinatorThreadId: Schema.optionalKey(Schema.String),
  projectTitle: Schema.optionalKey(Schema.String),
  statusId: Schema.String,
  answerMessageId: Schema.optionalKey(Schema.String),
  text: Schema.String,
  kind: Schema.String,
  updatedAt: IsoDateTime,
  url: Schema.optionalKey(Schema.String),
});
export type QuietSummaryItem = typeof QuietSummaryItem.Type;

export const QuietDecision = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  environmentId: Schema.optionalKey(Schema.String),
  coordinatorThreadId: Schema.optionalKey(Schema.String),
  projectTitle: Schema.optionalKey(Schema.String),
  statusId: Schema.String,
  version: Schema.String,
  question: Schema.String,
  recommendation: Schema.String,
  answer: Schema.optionalKey(Schema.String),
  openedAt: IsoDateTime,
  why: Schema.optionalKey(Schema.String),
  deadline: Schema.optionalKey(IsoDateTime),
});
export type QuietDecision = typeof QuietDecision.Type;

export const QuietRevision = Schema.Struct({
  revision: NonNegativeInt,
  updatedAt: IsoDateTime,
  items: Schema.Array(QuietSummaryItem),
  decisions: Schema.Array(QuietDecision),
});
export type QuietRevision = typeof QuietRevision.Type;

export const QuietThreadState = Schema.Struct({
  ...QuietRevision.fields,
  activity: Schema.Array(QuietActivity),
  activeCount: NonNegativeInt,
  readRevision: NonNegativeInt,
  alertIds: Schema.Array(Schema.String),
  history: Schema.Array(QuietRevision),
});
export type QuietThreadState = typeof QuietThreadState.Type;

interface QuietMessage {
  readonly quiet?: boolean | undefined;
  readonly id: string;
  readonly role: string;
  readonly source?:
    | {
        readonly kind: string;
        readonly quietOrigin?: boolean | undefined;
        readonly scheduleId?: string | undefined;
      }
    | undefined;
  readonly turnId?: string | null | undefined;
}

/** The recorded request can be automated even when a person steers the
 * same turn later. In that case preserve the answer and its tools. */
export function quietMessageGroups<M extends QuietMessage>(thread: {
  readonly quietThread?: QuietThreadState | undefined;
  readonly messages: readonly M[];
}) {
  const automated = new Set<string>();
  const hidden: M[] = [];
  if (!thread.quietThread) return { visible: thread.messages, hidden, automated };
  const direct = new Set<string>();
  const receipt = (m: M) =>
    m.role === "user" && m.source?.kind === "agent" && m.source.quietOrigin && !m.source.scheduleId;
  for (const event of thread.quietThread.activity) {
    if (event.action === "Direct steer" && event.turnId) direct.add(event.turnId);
    if (event.action === "Agent turn" && event.turnId) automated.add(event.turnId);
  }
  for (const message of thread.messages) {
    if (!message.turnId) continue;
    if (message.quiet) automated.add(message.turnId);
    if (message.quiet === false) direct.add(message.turnId);
    if (message.role === "user" && !receipt(message)) direct.add(message.turnId);
  }
  for (const id of direct) automated.delete(id);
  const visible = thread.messages.filter((message) => {
    if (
      receipt(message) ||
      ((message.role === "assistant" || message.role === "reasoning") &&
        message.turnId &&
        automated.has(message.turnId))
    ) {
      hidden.push(message);
      return false;
    }
    return true;
  });
  return { visible: hidden.length ? visible : thread.messages, hidden, automated };
}

export function quietVisibleMessages<M extends QuietMessage>(thread: {
  readonly quietThread?: QuietThreadState | undefined;
  readonly messages: readonly M[];
}) {
  return quietMessageGroups(thread).visible;
}
