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
  statusId: Schema.String,
  text: Schema.String,
  kind: Schema.String,
  updatedAt: IsoDateTime,
  url: Schema.optionalKey(Schema.String),
});
export type QuietSummaryItem = typeof QuietSummaryItem.Type;

export const QuietDecision = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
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

/** Agent receipts have user role. Never infer provenance from their text or a nearby turn. */
export function quietVisibleMessages<M extends QuietMessage>(thread: {
  readonly quietThread?: QuietThreadState | undefined;
  readonly messages: readonly M[];
}): readonly M[] {
  if (!thread.quietThread) return thread.messages;
  const turns = new Set<string>();
  for (const item of thread.quietThread.activity) {
    if (item.turnId && item.action === "Agent turn") turns.add(item.turnId);
  }
  return thread.messages.filter((message) => {
    if (message.role === "user") {
      return !(
        message.source?.kind === "agent" &&
        message.source.quietOrigin &&
        !message.source.scheduleId
      );
    }
    return !(
      (message.role === "assistant" || message.role === "reasoning") &&
      (message.quiet || (message.turnId && turns.has(message.turnId)))
    );
  });
}
