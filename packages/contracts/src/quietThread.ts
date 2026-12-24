import * as Hash from "effect/Hash";
import { normalizeQuoteReplyText, parseQuoteReply } from "./quoteReply.ts";
import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt } from "./baseSchemas.ts";

export const QuietActivity = Schema.Struct({
  id: Schema.String,
  at: IsoDateTime,
  source: Schema.String,
  action: Schema.String,
  boardStatusId: Schema.optionalKey(Schema.String),
  result: Schema.optionalKey(Schema.String),
  messageId: Schema.optionalKey(Schema.String),
  turnId: Schema.optionalKey(Schema.String),
  threadId: Schema.optionalKey(Schema.String),
});
export type QuietActivity = typeof QuietActivity.Type;

/** Only coordinator rows may include report output. Keep the complete result in the disclosure. */
export function quietActivityLabel(
  event: Pick<QuietActivity, "source" | "action" | "at">,
  result?: string,
) {
  const detail = event.action === "Reported" ? result?.trim().split("\n", 1)[0]?.trim() : undefined;
  const timestamp = Date.parse(event.at);
  const time = Number.isFinite(timestamp)
    ? new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(timestamp)
    : undefined;
  const description = detail && detail.length > 100 ? detail.slice(0, 99) + "…" : detail;
  return [event.source, description || event.action, time].filter(Boolean).join(" · ");
}

export const QuietSummaryItem = Schema.Struct({
  /** Exact source rows represented by each bullet, in publication order. */
  pulseSources: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        statusId: Schema.String,
      }),
    ),
  ),
  id: Schema.String,
  projectId: Schema.String,
  environmentId: Schema.optionalKey(Schema.String),
  coordinatorThreadId: Schema.optionalKey(Schema.String),
  projectTitle: Schema.optionalKey(Schema.String),
  projectMark: Schema.optionalKey(Schema.String),
  statusId: Schema.String,
  answerMessageId: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  workerCount: Schema.optionalKey(NonNegativeInt),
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
  secondAnswer: Schema.optionalKey(Schema.String),
  blocking: Schema.optionalKey(Schema.Boolean),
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

/** Scoped to one coordinator thread. One message can answer several versions. */
export const QuietAnswerReceipt = Schema.Struct({
  question: Schema.optionalKey(Schema.String),
  messageId: Schema.String,
  projectId: Schema.String,
  coordinatorThreadId: Schema.String,
  statusId: Schema.String,
  version: IsoDateTime,
  answeredAt: IsoDateTime,
  stage: Schema.Literals([
    "received",
    "queued",
    "delivered",
    "confirmed",
    "failed",
    "held",
    "replaced",
  ]),
  retryable: Schema.optionalKey(Schema.Boolean),
});
export type QuietAnswerReceipt = typeof QuietAnswerReceipt.Type;

/** One scoped work item toward the coordinator's next deploy or milestone.
 * Stage is open text so older clients still decode newer stages. */
export const QuietProgressItem = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  stage: Schema.String,
  next: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
});
export type QuietProgressItem = typeof QuietProgressItem.Type;

/** Derived from linked pull requests, agent phases and this host's version.
 * Replaced in place: it never creates a revision or an unread update. */
export const QuietProgress = Schema.Struct({
  kind: Schema.Literals(["deploy", "milestone"]),
  target: Schema.optionalKey(Schema.String),
  updatedAt: IsoDateTime,
  items: Schema.Array(QuietProgressItem),
  release: Schema.optionalKey(QuietProgressItem),
});
export type QuietProgress = typeof QuietProgress.Type;

export const QuietThreadState = Schema.Struct({
  progress: Schema.optionalKey(QuietProgress),
  receiptRevision: Schema.optionalKey(NonNegativeInt),
  answerReceipts: Schema.optionalKey(Schema.Array(QuietAnswerReceipt)),
  ...QuietRevision.fields,
  activity: Schema.Array(QuietActivity),
  activeCount: NonNegativeInt,
  readRevision: NonNegativeInt,
  alertIds: Schema.Array(Schema.String),
  history: Schema.Array(QuietRevision),
});
export type QuietThreadState = typeof QuietThreadState.Type;

// Older coordinator snapshots promoted the end of a provider turn to an
// assignment outcome. Only discard generated agent rows. Explicit Status
// outcomes, user text and open decisions keep their original identities.
export function quietAssignmentRevision<T extends QuietRevision>(revision: T): T {
  const items = revision.items.filter((item) => {
    if (!item.id.startsWith("agent:")) return true;
    if (item.kind === "done") return false;
    if (
      (item.kind === "quiet-delay" || item.id === "agent:pulse") &&
      item.text.endsWith(" has no confirmed progress in five minutes. The reason is unknown")
    )
      return false;
    if (item.kind !== "reported" && item.id !== "agent:pulse") return true;
    return !/\bfinished(?:[.!]|$)|\breported, \d+ workers? still running|^Received \d+ updates?\.?$|· Awaiting a progress update\.?$/i.test(
      item.text,
    );
  });
  return items.length === revision.items.length ? revision : { ...revision, items };
}

export function quietAssignmentState(state: QuietThreadState) {
  const current = quietAssignmentRevision(state);
  const history = state.history.map(quietAssignmentRevision);
  if (current === state && history.every((r, i) => r === state.history[i])) return state;
  return { ...current, history };
}

// Read marks and delivery progress can arrive on separate streams without
// advancing the work revision. Never carry receipts across a route change.
export function latestQuietState(shell?: QuietThreadState, detail?: QuietThreadState) {
  if (!detail || !shell) return shell ?? detail;
  if (shell.revision !== detail.revision) return shell.revision > detail.revision ? shell : detail;
  const current = shell.readRevision > detail.readRevision ? shell : detail;
  const other = current === shell ? detail : shell;
  if ((other.receiptRevision ?? 0) <= (current.receiptRevision ?? 0)) return current;
  return {
    ...current,
    receiptRevision: other.receiptRevision!,
    answerReceipts: other.answerReceipts ?? [],
  };
}

// Routine work lives on the project board. Preserve actionable and safety rows.
export function isThreadAlert(item: QuietSummaryItem) {
  return (
    !item.id.startsWith("agent:") &&
    ![
      "quiet-delay",
      "delayed",
      "progress",
      "reported",
      "in-progress",
      "queued",
      "done",
      "completed",
      "resolved",
      "verified",
    ].includes(item.kind)
  );
}

export function coordinatorAlerts(state: QuietThreadState): QuietThreadState {
  const { progress: _progress, ...rest } = state;
  const items = state.items.filter((item) => item.kind === "failed" && !!item.answerMessageId);
  // An unchanged question keeps its place when a later board update arrives.
  const first =
    !items.length && state.decisions.length
      ? state.history.reduce(
          (earliest, r) =>
            r.revision < earliest.revision &&
            r.decisions.length === state.decisions.length &&
            r.decisions.every(
              (d, i) =>
                d.id === state.decisions[i]?.id && d.version === state.decisions[i]?.version,
            )
              ? r
              : earliest,
          state as QuietRevision,
        )
      : state;
  return {
    ...rest,
    // This is a conversation projection only. Keep live reply failures and
    // decisions, without replaying board revisions or their timestamps.
    items,
    updatedAt: first.updatedAt,
    history: [],
  };
}

// Only evidence belonging to a loaded message travels with its detail page.
export const QuietEvidence = Schema.Struct({
  activity: Schema.optionalKey(QuietActivity),
  answers: Schema.optionalKey(Schema.Array(QuietAnswerReceipt)),
});
export type QuietEvidence = typeof QuietEvidence.Type;

interface QuietMessage {
  readonly quietEvidence?: QuietEvidence;
  readonly attachments?: readonly unknown[] | undefined;
  readonly quiet?: boolean | undefined;
  readonly id: string;
  readonly role: string;
  readonly text?: string | undefined;
  readonly streaming?: boolean | undefined;
  readonly source?:
    | {
        readonly kind: string;
        readonly quietOrigin?: boolean | undefined;
        readonly scheduleId?: string | undefined;
      }
    | undefined;
  readonly turnId?: string | null | undefined;
}

export function quietPageState(
  state: QuietThreadState,
  messages: readonly QuietMessage[],
): QuietThreadState {
  const latest = messages.findLast((m) => m.role === "user" && m.source?.kind !== "agent");
  const retryId = latest?.turnId == null ? latest?.id : undefined;
  if (
    !messages.some((m) => m.quietEvidence) &&
    !state.answerReceipts?.some((r) => r.retryable && r.messageId !== retryId)
  )
    return state;
  const events = new Map(state.activity.map((event) => [event.id, event]));
  const key = (r: QuietAnswerReceipt) => JSON.stringify([r.messageId, r.statusId, r.version]);
  const answers = new Map<string, QuietAnswerReceipt>();
  for (const r of state.answerReceipts ?? []) {
    answers.set(key(r), r.retryable && r.messageId !== retryId ? { ...r, retryable: false } : r);
  }
  for (const message of messages) {
    const evidence = message.quietEvidence;
    const event = evidence?.activity;
    if (
      event &&
      !events.has(event.id) &&
      (event.messageId === message.id || (event.turnId && event.turnId === message.turnId))
    ) {
      events.set(event.id, event);
    }
    for (const answer of evidence?.answers ?? []) {
      if (answer.messageId === message.id && !answers.has(key(answer)))
        // Archived evidence can explain a failure, but cannot authorize a replay.
        answers.set(key(answer), answer.retryable ? { ...answer, retryable: false } : answer);
    }
  }
  return {
    ...state,
    activity: [...events.values()].sort((a, b) => a.at.localeCompare(b.at)),
    answerReceipts: [...answers.values()].sort((a, b) => a.answeredAt.localeCompare(b.answeredAt)),
  };
}

/** The whole reply a coordinator gives when a background event changes nothing for the user.
 * While it streams, a prefix counts too, so it never flashes up before it is recognized. */
function isNoChangeReply(message: QuietMessage) {
  if (message.role !== "assistant" || message.attachments?.length) return false;
  const text = message.text?.trim();
  if (!text) return false;
  return message.streaming
    ? "No change.".startsWith(text)
    : text === "No change." || text === "No change";
}

/** The recorded request can be automated even when a person steers the
 * same turn later. In that case preserve the answer and its tools. */
export function quietMessageGroups<M extends QuietMessage>(thread: {
  readonly quietThread?: QuietThreadState | undefined;
  readonly messages: readonly M[];
  coordinator?: boolean;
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
    if (message.quiet === false || (thread.coordinator && message.attachments?.length))
      direct.add(message.turnId);
    if (message.role === "user" && !receipt(message)) direct.add(message.turnId);
  }
  for (const id of direct) automated.delete(id);
  // False once a person or a schedule has written since the last agent report.
  let answersAgent = true;
  // A message sent into a running turn has no turn ID, and its steer record can be
  // missing. The first turn to write after it answers it, whatever reports came between.
  let unanswered = false;
  let answeringTurn: string | null | undefined;
  const visible = thread.messages.filter((message) => {
    if (message.role === "user") {
      answersAgent = !!receipt(message);
      if (message.source?.kind !== "agent" || message.source.scheduleId) unanswered = true;
    } else if (unanswered && message.role === "assistant" && message.text?.trim()) {
      unanswered = false;
      answeringTurn = message.turnId;
    }
    if (thread.coordinator) {
      // A worker's result can start the turn that answers the user. Never hide a
      // coordinator's reply because of what started its turn, unless the whole
      // reply says that nothing changed.
      if (
        (answersAgent &&
          message.turnId &&
          message.turnId !== answeringTurn &&
          automated.has(message.turnId) &&
          isNoChangeReply(message)) ||
        message.role === "reasoning" ||
        (message.role === "user" && message.source?.kind === "agent" && !message.source.scheduleId)
      ) {
        hidden.push(message);
        return false;
      }
      return true;
    }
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
  if (item.kind === "risk" || item.kind === "safety") return label.replace(/^Risk · /, "");
  if (item.kind === "hold" || item.kind === "release-hold") return label.replace(/^Hold · /, "");
  return label;
}

export function quietItemLabel(item: QuietSummaryItem, projectTitle = item.projectTitle) {
  const label = quietVisibleItemLabel(item, projectTitle);
  return quietRevisionText({ kind: item.kind === "safety" ? "risk" : item.kind, text: label });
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
  "disconnected",
]);

// Only the status board supplies a scoped title. Older item text, checkpoints
// and handoff receipts can contain worker output. Never use them as copy.
export function quietAssistantState(state: QuietThreadState): QuietThreadState {
  function projectItems(items: QuietRevision["items"]): QuietSummaryItem[] {
    const result: QuietSummaryItem[] = [];
    for (const item of items) {
      const { id, environmentId, projectId, coordinatorThreadId, statusId, updatedAt, kind } = item;
      if (!stopKinds.has(kind) && kind !== "waiting" && kind !== "your-move") continue;
      const scoped =
        environmentId &&
        coordinatorThreadId &&
        id === JSON.stringify([environmentId, projectId, coordinatorThreadId, statusId]);
      const title =
        (scoped && item.title?.trim()) ||
        (kind === "risk" || kind === "safety"
          ? "Safety concern"
          : kind === "hold" || kind === "release-hold"
            ? "On hold"
            : kind === "your-move"
              ? "Action needed"
              : id.startsWith("handoff:")
                ? "Delivery interrupted"
                : kind[0]!.toUpperCase() + kind.slice(1));
      result.push({
        id,
        projectId,
        statusId,
        updatedAt,
        kind,
        title,
        text: title,
        ...(environmentId && coordinatorThreadId ? { environmentId, coordinatorThreadId } : {}),
        ...(item.projectTitle ? { projectTitle: item.projectTitle } : {}),
        ...(item.projectMark ? { projectMark: item.projectMark } : {}),
        ...(item.since ? { since: item.since } : {}),
        ...(scoped && kind === "waiting" && item.waitingOn ? { waitingOn: item.waitingOn } : {}),
      });
    }
    return result;
  }
  return {
    ...state,
    items: projectItems(state.items),
    activity: [],
    history: state.history
      .map(({ revision, updatedAt, decisions, items }) => ({
        revision,
        updatedAt,
        decisions,
        items: projectItems(items),
      }))
      .filter((r) => r.decisions.length || r.items.length),
  };
}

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
    if (item.id.startsWith("handoff:")) continue;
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
    accessibleLine: first ? [quietItemLabel(first), counts].filter(Boolean).join(" · ") : line,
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

export function quietVersions(state: QuietThreadState) {
  return [
    ...state.history
      .filter((r) => r.revision < state.revision)
      .sort((a, b) => a.revision - b.revision)
      .slice(-10),
    state,
  ].map(quietAssignmentRevision);
}

export function quietLine(
  state: QuietThreadState,
  assistant = false,
  now = Date.parse(state.updatedAt),
) {
  const unread = state.revision > state.readRevision;
  const items = quietAssignmentRevision(state).items.filter(
    (i) => !i.id.startsWith("handoff:") || i.kind === "failed",
  );
  const project = (item: QuietDecision | QuietSummaryItem) =>
    assistant ? (item.projectTitle ?? "Project") + " · " : "";
  const result = (
    text: string,
    icon: "risk" | "question" | "failure" | "delay" | "running" | "waiting" | "update" | "hold",
    needs = false,
    alarm = false,
    item?: QuietSummaryItem,
    decision?: QuietDecision,
  ) => ({
    text,
    visibleText:
      icon === "risk"
        ? text.replace(/^Risk · /, "")
        : icon === "hold"
          ? text.replace(/^Hold · /, "")
          : text,
    icon,
    alarm,
    unread,
    ink: needs || unread,
    item,
    decision,
  });
  const itemText = (i: QuietSummaryItem) =>
    quietRevisionText(
      { ...i, text: i.title || i.text },
      assistant ? (i.projectTitle ?? "Project") : undefined,
    );
  const stop = items.find((i) => ["risk", "safety", "hold", "release-hold"].includes(i.kind));
  if (stop) {
    const risk = stop.kind === "risk" || stop.kind === "safety";
    return result(
      itemText(risk ? { ...stop, kind: "risk" } : stop),
      risk ? "risk" : "hold",
      risk,
      risk,
      stop,
    );
  }
  const urgent = state.decisions.find(
    (d) => d.blocking || (d.deadline && Date.parse(d.deadline) <= now + 30000),
  );
  if (urgent)
    return result(project(urgent) + urgent.question, "question", true, true, undefined, urgent);
  const failed = items.find((i) => i.kind === "failed");
  if (failed) return result(itemText(failed), "failure", true, true, failed);
  const lost = items.find((i) =>
    ["delayed", "disconnected", "blocked", "blocking"].includes(i.kind),
  );
  if (lost) return result(itemText(lost), "delay", true, false, lost);
  if (assistant) {
    const list = quietStopList(state);
    return list.need
      ? result(list.line, "question", true, false, undefined, state.decisions[0])
      : null;
  }
  const choice = state.decisions[0];
  if (choice) return result(choice.question, "question", true, false, undefined, choice);
  const move = items.find((i) => ["your-move", "review"].includes(i.kind));
  if (move) return result(itemText(move), "question", true, false, move);
  const updates = items
    .filter((i) => !["waiting", "queued"].includes(i.kind))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const update = updates[0];
  if (unread && update) return result(itemText(update), "update", false, false, update);
  if (
    unread &&
    !items.length &&
    state.history
      .at(-1)
      ?.items.some((i) => !i.id.startsWith("handoff:") && !i.id.startsWith("agent:"))
  )
    return result("Resolved", "update");
  if (state.activeCount)
    return result(
      "Coordinating " + state.activeCount + (state.activeCount === 1 ? " agent" : " agents"),
      "running",
    );
  const waiting = items.find((i) => ["waiting", "queued"].includes(i.kind));
  return waiting ? result(itemText(waiting), "waiting", false, false, waiting) : null;
}

export function quietFold(events: readonly QuietActivity[]) {
  const reports = events.filter((e) => e.action === "Reported");
  const agents = new Set(
    (reports.length ? reports : events.filter((e) => e.action === "Agent turn")).map(
      (e) => e.threadId ?? e.source,
    ),
  );
  if (!agents.size) return "Coordinated work";
  const count = agents.size;
  const duration = Math.max(0, Date.parse(events.at(-1)!.at) - Date.parse(events[0]!.at));
  const minutes = Math.round(duration / 60000);
  const elapsed = [
    minutes >= 60 ? Math.floor(minutes / 60) + "h" : "",
    minutes % 60 ? (minutes % 60) + "m" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    "Coordinated " +
    count +
    (count === 1 ? " agent" : " agents") +
    (elapsed ? " for " + elapsed : "")
  );
}

// A direct message closes the preceding interval. Agent requests never do.
export function quietIntervals<T extends { createdAt: string }>(
  messages: readonly (QuietMessage & { createdAt: string })[],
  rows: readonly T[],
  running?: (row: T) => boolean,
  allVisible = false,
) {
  const sends = allVisible
    ? messages
    : messages.filter((m) => m.role === "user" && m.source?.kind !== "agent");
  const before = new Map<string, T[]>();
  const tail: T[] = [];
  let index = 0;
  for (const row of rows) {
    while (index < sends.length && sends[index]!.createdAt <= row.createdAt) index++;
    const send = sends[index];
    if (!send || running?.(row)) {
      tail.push(row);
      continue;
    }
    const group = before.get(send.id) ?? [];
    group.push(row);
    before.set(send.id, group);
  }
  return { before, tail, lastSend: sends.at(-1)?.createdAt };
}

export function quietSummary(snapshot: QuietRevision, line: ReturnType<typeof quietLine>) {
  const items = quietAssignmentRevision(snapshot).items.filter((i) => !i.id.startsWith("handoff:"));
  const lead = line?.item;
  return {
    ...snapshot,
    items: lead && items.includes(lead) ? [lead, ...items.filter((i) => i !== lead)] : items,
  };
}

export function quietDraftChanged(
  state: QuietThreadState | undefined,
  revision: number | undefined,
) {
  if (!state || revision === undefined || revision === state.revision) return false;
  const seen = state.history.find((row) => row.revision === revision);
  if (!seen) return state.decisions.length > 0;
  return (
    seen.decisions.length !== state.decisions.length ||
    seen.decisions.some(
      (d, i) => d.id !== state.decisions[i]?.id || d.version !== state.decisions[i]?.version,
    )
  );
}

export function quietUrgencyAt(decisions: readonly QuietDecision[] | undefined, now: number) {
  let next = Infinity;
  for (const d of decisions ?? []) {
    if (!d.deadline || d.blocking) continue;
    const at = Date.parse(d.deadline) - 30000;
    if (at > now && at < next) next = at;
  }
  return next;
}

export function quietAutoDecision(
  state: QuietThreadState | undefined,
  assistant: boolean,
  now: number,
  lastDirectAt?: string,
) {
  if (
    !state ||
    state.items.some((i) => ["hold", "release-hold", "risk", "safety"].includes(i.kind))
  )
    return;
  const pending = state.decisions.filter(
    (d) => !lastDirectAt || Date.parse(d.openedAt) > Date.parse(lastDirectAt),
  );
  return (
    pending.find((d) => d.blocking || (d.deadline && Date.parse(d.deadline) <= now + 30000)) ??
    (assistant ? undefined : pending[0])
  );
}

export function foldedAnswers(state: QuietThreadState): QuietActivity[] {
  const seen = new Set<string>();
  return (state.answerReceipts ?? []).flatMap((r) => {
    if (
      seen.has(r.messageId) ||
      !["received", "queued", "delivered", "confirmed"].includes(r.stage)
    )
      return [];
    seen.add(r.messageId);
    return [
      {
        id: "answer:" + r.messageId,
        at: r.answeredAt,
        source: "Coordinator",
        action: "Answer received",
        result: quietReceiptLabel(state.answerReceipts, r.messageId)?.text ?? "",
      },
    ];
  });
}

export function quietReceiptLabel(
  receipts: readonly QuietAnswerReceipt[] | undefined,
  messageId: string,
) {
  const entries = receipts?.filter((r) => r.messageId === messageId);
  if (!entries?.length) return;
  const labels = {
    received: "Received",
    queued: "Queued for the coordinator",
    delivered: "Delivered",
    confirmed: "Confirmed",
    failed: "Not delivered",
    held: "Delivery held",
    replaced: "Replaced by your newer answer",
  };
  const stages = [...new Set(entries.map((r) => r.stage))];
  const text = stages
    .map((stage) => {
      const count = entries.filter((r) => r.stage === stage).length;
      if (entries.length === 1) return labels[stage];
      if (stage === "delivered" || stage === "confirmed")
        return count + " " + (count === 1 ? "answer" : "answers") + " " + stage;
      return count + " " + labels[stage].toLowerCase();
    })
    .join(" · ");
  return {
    text,
    failed: stages.includes("failed"),
    retryable: entries.every((r) => r.stage === "failed" && r.retryable),
  };
}

const progressStages: Record<string, string> = {
  unknown: "Unknown",
  waiting: "Waiting for a machine",
  "in-progress": "In progress",
  "needs-input": "Needs input",
  failed: "Failed",
  reported: "Reported, not verified",
  draft: "Draft PR",
  "pr-open": "PR open",
  "in-review": "In review",
  "changes-requested": "Changes requested",
  "checks-failing": "Checks failing",
  approved: "Approved",
  merged: "Merged",
  installed: "Installed",
};

/** Unknown stages read as unknown, never as progress. */
export function quietProgressStage(stage: string) {
  return progressStages[stage] ?? "Unknown";
}

export function quietProgressLine(progress: QuietProgress) {
  const total = progress.items.length;
  const merged = progress.items.filter((i) => i.stage === "merged").length;
  const prs = progress.items.some((i) => i.url);
  const head =
    progress.kind === "deploy"
      ? "Next deploy" + (progress.target ? " " + progress.target : "")
      : "Next milestone";
  const active = progress.items.filter((i) => i.stage === "in-progress").length;
  const count = prs
    ? `${merged} of ${total} ${total === 1 ? "item" : "items"} merged`
    : `${total} ${total === 1 ? "item" : "items"}` + (active ? `, ${active} in progress` : "");
  const release = progress.release?.stage === "installed" ? " · " + progress.release.title : "";
  return head + ": " + count + release;
}

export function pulseReplyId(revision: number, updatedAt: string, threadId: string) {
  const publication = `agent:pulse:${revision}:${updatedAt}`;
  const scoped = `${publication}:${encodeURIComponent(threadId)}`;
  // quoteReplyText drops identifiers longer than 200 characters. The thread
  // still owns the history against which the quoted publication is checked.
  return scoped.length <= 200 ? scoped : `${publication}:#${Hash.string(threadId)}`;
}

// Match the selected publication, never whichever update is newest when the
// outbox drains. A quote is not an answer to a decision in the same revision.
export function clarificationDestinationMatches(
  text: string,
  threadId: string,
  state?: QuietThreadState,
) {
  const reply = parseQuoteReply(text);
  if (!reply?.messageId.startsWith("agent:pulse:")) return true;
  if (!state) return false;
  return [state, ...state.history].some((snapshot) =>
    snapshot.items.some(
      (item) =>
        item.id === "agent:pulse" &&
        reply.messageId === pulseReplyId(snapshot.revision, item.updatedAt, threadId) &&
        reply.text === normalizeQuoteReplyText(item.text),
    ),
  );
}
