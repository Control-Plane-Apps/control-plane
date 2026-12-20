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
  projectMark: Schema.optionalKey(Schema.String),
  statusId: Schema.String,
  answerMessageId: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  since: Schema.optionalKey(IsoDateTime),
  waitingOn: Schema.optionalKey(Schema.String),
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
  projectMark: Schema.optionalKey(Schema.String),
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

// The text field is also the entire display on older clients. Only recognize
// our exact display prefix after the structured kind has established the signal.
export function quietRevisionText(
  { kind, text }: Pick<QuietSummaryItem, "kind" | "text">,
  project?: string,
) {
  const prefix =
    kind === "risk" ? "Risk · " : kind === "hold" || kind === "release-hold" ? "Hold · " : "";
  const body = text.startsWith(prefix) ? text.slice(prefix.length) : text;
  return prefix + (project && !body.startsWith(project + ":") ? project + " · " : "") + body;
}

// Risk rows carry a warning glyph. Keep the explicit signal in spoken
// labels and notifications without trying to interpret the author's wording.
export function quietVisibleItemLabel(item: QuietSummaryItem, projectTitle = item.projectTitle) {
  const label = item.title
    ? [item.kind === "waiting" ? undefined : projectTitle, item.title, item.waitingOn]
        .filter(Boolean)
        .join(" · ")
    : item.text;
  if (item.kind === "risk")
    return label.startsWith("Risk · ") ? label.slice("Risk · ".length) : label;
  return quietRevisionText({ kind: item.kind, text: label });
}

export function quietItemLabel(item: QuietSummaryItem, projectTitle = item.projectTitle) {
  const label = quietVisibleItemLabel(item, projectTitle);
  return item.kind === "risk" ? "Risk · " + label : label;
}

const stopKinds = new Set([
  "blocked",
  "risk",
  "hold",
  "failed",
  "blocking",
  "safety",
  "release-hold",
  "delayed",
]);

export function quietHasStopHistory(state: QuietThreadState) {
  return state.history.some(
    (revision) =>
      revision.revision !== state.revision &&
      (revision.decisions.length > 0 ||
        revision.items.some((item) => item.kind === "your-move" || stopKinds.has(item.kind))),
  );
}

/** Keep the decision order intact for versioned numbered replies. Legacy holds
 * remain stops because the old wire format cannot distinguish their cause. */
export function quietStopList(state: QuietRevision, expanded = false) {
  const stops: QuietSummaryItem[] = [];
  const moves: QuietSummaryItem[] = [];
  const groups = new Map<string, QuietSummaryItem[]>();
  const updates: QuietSummaryItem[] = [];
  let waiting = 0;
  for (const item of state.items) {
    if (stopKinds.has(item.kind)) stops.push(item);
    else if (item.kind === "your-move") moves.push(item);
    else if (item.kind === "waiting") {
      const key = JSON.stringify([item.environmentId, item.projectId]);
      const group = groups.get(key) ?? [];
      group.push(item);
      groups.set(key, group);
      waiting++;
    } else updates.push(item);
  }
  const need = state.decisions.length + moves.length;
  const limit = expanded ? need : 5;
  const first = stops[0];
  const counts = need
    ? `${need} need${need === 1 ? "s" : ""} you${waiting ? " · " + waiting + " waiting" : ""}`
    : "";
  const line = first ? [quietVisibleItemLabel(first), counts].filter(Boolean).join(" · ") : counts;
  const ordered = [...groups].sort(
    ([keyA, a], [keyB, b]) =>
      b.length - a.length ||
      (a[0]?.projectTitle ?? "").localeCompare(b[0]?.projectTitle ?? "", "en", {
        sensitivity: "base",
      }) ||
      keyA.localeCompare(keyB, "en"),
  );

  return {
    line,
    stops,
    updates,
    groups: new Map(ordered),
    accessibleLine: first?.kind === "risk" ? "Risk · " + line : line,
    waiting,
    need,
    decisions: state.decisions.slice(0, limit),
    moves: moves.slice(0, Math.max(0, limit - state.decisions.length)),
    remaining: Math.max(0, need - 5),
  };
}

/** Only a currently available coordinator on the exact route owns a row.
 * Never fall back to a similarly named project or an activity thread. */
export function quietOwner<
  T extends {
    id: string;
    environmentId: string;
    assistant?:
      | {
          coordinatorThreadId?: string | null | undefined;
          archivedAt?: string | null | undefined;
          retiredAt?: string | null | undefined;
        }
      | null
      | undefined;
  },
>(item: QuietSummaryItem, projects: readonly T[]) {
  if (!item.environmentId || !item.coordinatorThreadId) return;
  return projects.find(
    (p) =>
      p.id === item.projectId &&
      p.environmentId === item.environmentId &&
      p.assistant?.coordinatorThreadId === item.coordinatorThreadId &&
      !p.assistant?.archivedAt &&
      !p.assistant?.retiredAt,
  );
}
