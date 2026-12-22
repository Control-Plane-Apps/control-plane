/**
 * What the status model answers about new agents, checked before it is written.
 *
 * The model may link an agent to a line, give it a new one or ignore it, and
 * only for agents the server listed. It never moves a line: the coordinator and
 * the user do that.
 *
 * @module statusBoardActions
 */
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  PROJECT_STATUS_SUMMARY_MAX,
  PROJECT_STATUS_TITLE_MAX,
  isStatusProgress,
  statusKindOf,
  type ProjectId,
  type ProjectStatus,
  type ProjectStatusTrack,
  type ThreadId,
} from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

/** A top-level agent no line lists yet. */
export interface NewAgent {
  readonly agent: ThreadId;
  readonly title: string;
  readonly firstMessage: string;
}

export interface NewAgentWork extends NewAgent {
  /** Pull request URLs. */
  readonly pullRequests: readonly string[];
}

/** The part of `project.status.track` used here. A new line starts outside Next deploy. */
export type BoardTrack = Extract<ProjectStatusTrack, { readonly kind: "link" | "add" }>;

export interface BoardTrackCommand {
  readonly type: "project.status.track";
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly statusId: string;
  readonly createdAt: string;
  readonly expectedRevision: string | null;
  readonly track: BoardTrack;
}

export interface BoardChange {
  readonly statusId: string;
  readonly expectedRevision: string | null;
  readonly track: BoardTrack;
}

export interface CheckedActions {
  readonly changes: readonly BoardChange[];
  /** New agents that need no line. */
  readonly ignored: readonly ThreadId[];
  readonly skipped: readonly { readonly action: BoardAction; readonly why: string }[];
}

export const newWorkInstructions = [
  'newAgents lists agents without a board line. Add "actions":[...] beside "changes" and give each exactly one action:',
  '{"action":"link","agent","id"} when its work belongs to an existing line, {"action":"add","agent","title","summary","reason"} for separate new work, or {"action":"ignore","agent"}.',
  "Reviews, checks, tests and verification join the line they check, or are ignored. They never get a line.",
].join(" ");

// --- Reading the reply ------------------------------------------------------

export type BoardAction =
  | {
      readonly action: "add";
      readonly agent: string;
      readonly title: string;
      readonly summary: string;
      readonly reason: string;
    }
  | { readonly action: "link"; readonly agent: string; readonly id: string }
  | { readonly action: "ignore"; readonly agent: string };

const ACTIONS_MAX = 20;
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key.toLowerCase(), entry]))
    : undefined;
const string = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** Reads the model's `actions`. One it cannot read never costs the others. */
export function parseBoardActions(raw: unknown): BoardAction[] {
  const list = Array.isArray(raw) ? raw : [record(raw)?.actions ?? raw].flat();
  return list.slice(0, ACTIONS_MAX).flatMap((item): BoardAction[] => {
    let entry = record(item);
    if (!entry) return [];
    let kind = string(entry.action ?? entry.type ?? entry.kind).toLowerCase();
    // Small models also write {"link":{...}}.
    const [key, inner] = Object.entries(entry)[0] ?? [];
    if (!kind && key && record(inner)) {
      kind = key;
      entry = record(inner)!;
    }
    const agent = string(entry.agent);
    if (!agent) return [];
    if (kind === "ignore") return [{ action: kind, agent }];
    if (kind === "add")
      return [
        {
          action: kind,
          agent,
          title: string(entry.title),
          summary: string(entry.summary),
          reason: string(entry.reason),
        },
      ];
    const id = string(entry.id)
      .toLowerCase()
      .replace(/^\[?status:([^\]@]+).*$/, "$1");
    return kind === "link" && id ? [{ action: kind, agent, id }] : [];
  });
}

// --- Titles -----------------------------------------------------------------

const FILLER = new Set(
  "a an the our my your this that these those one thing things stuff work line row item card task feature project workstream please also just all both of for on in to and with new whole entire it".split(
    " ",
  ),
);
function words(text: string) {
  return new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
      .filter((word) => !FILLER.has(word))
      .map((word) => (word.length > 3 ? word.replace(/(?<=[^s])s$/, "") : word)),
  );
}
const within = (inner: ReadonlySet<string>, outer: ReadonlySet<string>) =>
  [...inner].every((word) => outer.has(word));

function editDistance(a: string, b: string) {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++)
      current.push(
        Math.min(
          previous[j]! + 1,
          current[j - 1]! + 1,
          previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
        ),
      );
    previous = current;
  }
  return previous[b.length]!;
}

/** Whether two titles read as the same piece of work. */
export function isSameWork(left: string, right: string): boolean {
  const a = words(left);
  const b = words(right);
  if (!a.size || !b.size) return left.trim().toLowerCase() === right.trim().toLowerCase();
  const shared = [...a].filter((word) => b.has(word)).length;
  const smaller = Math.min(a.size, b.size);
  if (shared === smaller && (smaller > 1 || Math.max(a.size, b.size) <= 2)) return true;
  if (shared / (a.size + b.size - shared) >= 0.6) return true;
  const [x, y] = [[...a].sort().join(" "), [...b].sort().join(" ")];
  return 1 - editDistance(x, y) / Math.max(x.length, y.length) >= 0.85;
}

// --- Lines -------------------------------------------------------------------

const isDone = (row: ProjectStatus) => row.state === "done" || statusKindOf(row) === "done";
/** On the board: not finished, dismissed or a schedule's own. */
export const isShownLine = (row: ProjectStatus) =>
  !isDone(row) && row.dismissedAt === undefined && row.scheduleId === undefined;
const waitsOnUser = (row: ProjectStatus) => {
  const kind = statusKindOf(row);
  return (
    kind === "your-move" ||
    (kind === "decide" && !row.decision?.answeredAt) ||
    (row.decision !== undefined && !row.decision.answeredAt) ||
    row.questions?.some((question) => !question.answeredAt) === true
  );
};

/** The lines a message's status tags name. */
export const taggedLines = (message: string) =>
  new Set(
    [...message.matchAll(/\[status:([a-z0-9-]{1,40})(?:@\d{1,16})?\]/g)].map((match) => match[1]!),
  );

/** How long a similar title alone still means the work that just left the board. */
export const CLOSED_TITLE_MS = 7 * 24 * 60 * 60_000;

/**
 * Whether a line that shipped, closed or was dismissed is this agent's work. No
 * agent joins or reopens such a line, and it gets no copy. A tag or a shared
 * pull request always proves it. A title does only for a while, since new work
 * may well carry an old name.
 */
export function isClosedWork(
  row: ProjectStatus,
  agent: NewAgentWork,
  input: {
    /** The agent's title, and any other name for the work. */
    readonly titles: readonly string[];
    /** Pull request URLs of the line's agents. */
    readonly pullRequests: readonly string[] | undefined;
    readonly now: number;
  },
): boolean {
  if (row.dismissedAt === undefined) return false;
  return (
    taggedLines(agent.firstMessage).has(row.id) ||
    input.pullRequests?.some((url) => agent.pullRequests.includes(url)) === true ||
    (input.now - Date.parse(row.dismissedAt) <= CLOSED_TITLE_MS &&
      input.titles.some((title) => isSameWork(row.title, title)))
  );
}

/** A line the app may link agents to. */
export const isOpenLine = (row: ProjectStatus) => isShownLine(row) && !waitsOnUser(row);

const CHECK_LEAD = new Set(
  "code independent second final full quick smoke regression double re a the of".split(" "),
);
const CHECK =
  /^(?:reviews?|reviewing|checks?|checking|verify|verifying|verification|tests?|testing|audit|auditing|qa|confirm|confirming|validate|validating|inspect|inspecting|rerun|recheck|run|baseline|doublecheck)$/;
/** Reviews and checks belong to the line they check, never a line of their own. */
export function isSmallCheck(title: string) {
  const parts =
    title
      .slice(0, 200)
      .toLowerCase()
      .replace(/^\s*manager:/, "")
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  const first = parts.find((word) => !CHECK_LEAD.has(word));
  return (
    (first !== undefined && CHECK.test(first)) ||
    /^(?:reviews?|verification|checks?|recheck|baseline)$/.test(parts.at(-1) ?? "")
  );
}

const MILESTONE =
  /\b(?:shipped|merged|released|deployed|published|installed|finished|completed?|done|passed|tested|in the build)\b/i;
const sentencesIn = new Intl.Segmenter("en", { granularity: "sentence" });
function plain(text: string, max: number) {
  return (
    text.length > 0 &&
    text.length <= max &&
    !/[\r\n\u2013\u2014`*{}[\]]/.test(text) &&
    !MILESTONE.test(text) &&
    isStatusProgress(text) &&
    [...sentencesIn.segment(text)].length <= 2
  );
}

function titleFrom(proposed: string, source: string) {
  const known = words(source);
  const wanted = words(proposed);
  if (
    proposed &&
    proposed.length <= PROJECT_STATUS_TITLE_MAX &&
    !/[\r\n]/.test(proposed) &&
    isStatusProgress(proposed) &&
    wanted.size > 0 &&
    within(wanted, known)
  )
    return proposed;
}

function objectTitle(object: string) {
  const text = object.replace(/^(?:a|an|the|our|some) /, "").trim();
  if (!words(text).size || text.length > PROJECT_STATUS_TITLE_MAX || !isStatusProgress(text))
    return;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function newId(title: string, taken: ReadonlySet<string>) {
  const base =
    title
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 34)
      .replace(/-+$/, "") || "line";
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

const ADDS_MAX = 3;

/** Checks the model's actions against the board and the agents the server listed. Pure. */
export function checkBoardActions(input: {
  readonly actions: readonly BoardAction[];
  /** Every line, with shipped, dismissed and scheduled ones. */
  readonly rows: readonly ProjectStatus[];
  readonly newAgents: readonly NewAgentWork[];
  /** Pull request URLs of each line's agents, by line id. */
  readonly pullRequests: ReadonlyMap<string, readonly string[]>;
  readonly now: number;
}): CheckedActions {
  const { rows } = input;
  const agents = new Map<string, NewAgentWork>(
    input.newAgents.map((agent) => [agent.agent, agent]),
  );
  const placed = new Set<string>(rows.flatMap((row) => row.agents ?? []));
  const changes = new Map<string, BoardChange>();
  const ignored = new Set<ThreadId>();
  const skipped: { action: BoardAction; why: string }[] = [];
  let added = 0;

  const link = (statusId: string, agent: NewAgent): string | undefined => {
    const pending = changes.get(statusId);
    if (pending) {
      const { track } = pending;
      changes.set(statusId, {
        ...pending,
        track: { ...track, agents: [...track.agents, agent.agent] },
      });
      return;
    }
    const row = rows.find((entry) => entry.id === statusId);
    if (!row) return "No such line.";
    if (!isOpenLine(row)) return "The line is finished, scheduled or waits on the user.";
    changes.set(statusId, {
      statusId,
      expectedRevision: row.updatedAt,
      track: { kind: "link", agents: [agent.agent] },
    });
  };

  const add = (
    action: Extract<BoardAction, { action: "add" }>,
    agent: NewAgentWork,
  ): string | undefined => {
    const own = agent.title.replace(/^\s*manager:\s*/i, "");
    const title = titleFrom(action.title, `${own} ${agent.firstMessage}`) ?? objectTitle(own);
    if (!title) return "The line needs a short title.";
    // A new name for the same work must not get past this either.
    const same = (known: string) => isSameWork(known, title) || isSameWork(known, own);
    const twins = [
      ...rows
        .filter((row) =>
          row.dismissedAt === undefined
            ? same(row.title)
            : isClosedWork(row, agent, {
                titles: [title, own],
                pullRequests: input.pullRequests.get(row.id),
                now: input.now,
              }),
        )
        .map((row) => ({ id: row.id as string, shown: isShownLine(row) })),
      ...[...changes.values()].flatMap(({ statusId, track }) =>
        track.kind === "add" && same(track.title) ? [{ id: statusId, shown: true }] : [],
      ),
    ];
    if (twins.length) {
      // Work that just closed never comes back this way. The coordinator can add a line for it.
      const shown = twins.filter((twin) => twin.shown);
      return shown.length === 1 ? link(shown[0]!.id, agent) : "A line for this already exists.";
    }
    if (isSmallCheck(agent.title)) {
      ignored.add(agent.agent);
      return "Checks never get their own line.";
    }
    if (added === ADDS_MAX) return "That is enough new lines for one reply.";
    added++;
    const id = newId(title, new Set([...rows.map((row) => row.id), ...changes.keys()]));
    changes.set(id, {
      statusId: id,
      expectedRevision: null,
      track: {
        kind: "add",
        title,
        summary: plain(action.summary, PROJECT_STATUS_SUMMARY_MAX)
          ? action.summary
          : "An agent has started on this.",
        agents: [agent.agent],
        reason: plain(action.reason, 240) ? action.reason : "A new agent started this work.",
      },
    });
  };

  for (const action of input.actions) {
    const agent = agents.get(action.agent);
    let why: string | undefined;
    if (!agent) why = "No such new agent.";
    else if (placed.has(agent.agent) || ignored.has(agent.agent))
      why = "That agent is already settled.";
    else if (action.action === "ignore") ignored.add(agent.agent);
    else {
      why = action.action === "add" ? add(action, agent) : link(action.id, agent);
      if (!why) placed.add(agent.agent);
    }
    if (why) skipped.push({ action, why });
  }
  return { changes: [...changes.values()], ignored: [...ignored], skipped };
}

// --- Writing ----------------------------------------------------------------

/** Writes checked changes one by one, so a refused one never costs the rest. */
export const writeBoardChanges = Effect.fnUntraced(function* <E, R>(input: {
  readonly projectId: ProjectId;
  readonly changes: readonly BoardChange[];
  readonly dispatch: (command: BoardTrackCommand) => Effect.Effect<unknown, E, R>;
}) {
  const written: BoardChange[] = [];
  for (const change of input.changes) {
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const { track, expectedRevision, statusId } = change;
    // The engine keeps refusing an id it refused once. A changed line may be tried
    // again, and so may a new agent whose machine could not be verified yet.
    const key = [input.projectId, statusId, expectedRevision ?? createdAt, ...track.agents];
    const saved = yield* input
      .dispatch({
        type: "project.status.track",
        commandId: CommandId.make(
          `status-model:board:${NodeCrypto.createHash("sha256").update(key.join("\n")).digest("hex").slice(0, 32)}`,
        ),
        projectId: input.projectId,
        statusId,
        createdAt,
        expectedRevision,
        track,
      })
      .pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logDebug("status board change refused", { statusId, error }).pipe(
            Effect.as(false),
          ),
        ),
      );
    if (saved) written.push(change);
  }
  return written;
});
