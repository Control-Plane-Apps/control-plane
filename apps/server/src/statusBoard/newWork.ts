/**
 * Agents that start without a Status line: join one, get one, or need none.
 *
 * The coordinator usually links its own agents, so nothing happens for a while
 * after a start. Then a tag, a title or a shared pull request decides without a
 * model. What is left waits in the status model's next prompt, and its answer
 * comes back through `statusBoardActions`.
 *
 * @module newWork
 */
import {
  ThreadId,
  type ProjectId,
  type ProjectStatus,
  type RemoteAgentRecord,
} from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import {
  isClosedWork,
  isOpenLine,
  isSameWork,
  checkBoardActions,
  isShownLine,
  parseBoardActions,
  taggedLines,
  writeBoardChanges,
  type BoardChange,
  type BoardTrackCommand,
  type NewAgent,
  type NewAgentWork,
} from "./statusBoardActions.ts";

/** How long the coordinator has to link its own agent first. */
export const NEW_WORK_WAIT_MS = 45_000;
const LOOK_AGAIN_MS = 60_000;
const ASK_AGAIN_MS = 5 * 60_000;
const ASKS_MAX = 3;
/** Then the agent is left to the coordinator. */
const REFUSED_MAX = 3;
/** Older agents are left to the coordinator. */
export const NEW_WORK_MAX_AGE_MS = 30 * 60_000;
const HANDLED_MAX = 2_000;
const PULL_REQUESTS_MAX = 1_000;
const FIRST_MESSAGE_MAX = 1_200;

export interface NewWorkAgent extends NewAgentWork {
  readonly startedAt: string;
}

export interface NewWorkBoard {
  /** Every line, with shipped, dismissed and scheduled ones. */
  readonly rows: readonly ProjectStatus[];
  /** Pull request URLs of each line's agents, by line id. */
  readonly pullRequests: ReadonlyMap<string, readonly string[]>;
}

const heading = (title: string) =>
  title
    .toLowerCase()
    .replace(/^manager:\s*/, "")
    .replace(/\s+/g, " ")
    .trim();

export type NewWorkMatch =
  | { readonly kind: "line"; readonly id: string }
  /** Its line just closed or waits on the user. Nobody should guess another or repeat it. */
  | { readonly kind: "held" }
  | { readonly kind: "unknown" };

/** The line an agent's own words or pull request prove. Pure. */
export function matchNewWork(agent: NewWorkAgent, board: NewWorkBoard, now: number): NewWorkMatch {
  const { rows } = board;
  const tagged = taggedLines(agent.firstMessage);
  const byTag = rows.filter((row) => tagged.has(row.id));
  if (byTag.length === 1)
    return isOpenLine(byTag[0]!) ? { kind: "line", id: byTag[0]!.id } : { kind: "held" };
  const only = (matches: readonly ProjectStatus[]) =>
    matches.length === 1 && isOpenLine(matches[0]!) ? matches[0]!.id : undefined;
  const shown = rows.filter(isShownLine);
  const shares = (row: ProjectStatus) =>
    board.pullRequests.get(row.id)?.some((url) => agent.pullRequests.includes(url)) === true;
  const id =
    only(shown.filter((row) => heading(row.title) === heading(agent.title))) ??
    only(shown.filter(shares));
  if (id) return { kind: "line", id };
  const same = (row: ProjectStatus) =>
    shares(row) || isSameWork(heading(row.title), heading(agent.title));
  const closed = (row: ProjectStatus) =>
    isClosedWork(row, agent, {
      titles: [heading(agent.title)],
      pullRequests: board.pullRequests.get(row.id),
      now,
    });
  return !shown.some(same) && rows.some(closed) ? { kind: "held" } : { kind: "unknown" };
}

/** Agents already dealt with, kept across restarts. */
export interface HandledAgents {
  /** When this server first looked for new work. Agents from before then are not new. */
  readonly since: number;
  readonly has: (agent: string) => boolean;
  readonly add: (agents: readonly string[]) => Effect.Effect<void>;
}

const HandledFile = Schema.fromJsonString(
  Schema.Struct({ since: Schema.Finite, agents: Schema.Array(Schema.String) }),
);
const decodeHandled = Schema.decodeUnknownEffect(HandledFile);
const encodeHandled = Schema.encodeEffect(HandledFile);

/** One small file. A missing or damaged one starts over from now, so no old agent returns. */
export const handledAgentsFile = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  const saved = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeHandled),
    Effect.orElseSucceed(() => undefined),
  );
  const since = saved?.since ?? now;
  const handled = new Set(saved?.agents);
  const save = Effect.suspend(() => encodeHandled({ since, agents: [...handled] })).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.catch((error) => Effect.logWarning("could not save handled agents", { error })),
  );
  if (!saved) yield* save;
  return {
    since,
    has: (agent) => handled.has(agent),
    add: Effect.fnUntraced(function* (agents) {
      const fresh = agents.filter((agent) => !handled.has(agent));
      if (!fresh.length) return;
      for (const agent of fresh) handled.add(agent);
      for (const agent of handled) {
        if (handled.size <= HANDLED_MAX) break;
        handled.delete(agent);
      }
      yield* save;
    }),
  } satisfies HandledAgents;
});

interface Waiting {
  readonly projectId: ProjectId;
  /** As last read. */
  agent: NewWorkAgent;
  readonly startedAt: number;
  /** When to look at the board for it next. */
  dueAt: number;
  /** The exact matches ran and found nothing, so the model decides. */
  open: boolean;
  asks: number;
  refused: number;
  askedAt: number;
}

export const makeNewWork = <E, R>(ports: {
  /** The agent, or undefined once it is gone or was not started by another thread. */
  readonly describe: (
    projectId: ProjectId,
    agent: string,
  ) => Effect.Effect<NewWorkAgent | undefined, E, R>;
  readonly board: (projectId: ProjectId) => Effect.Effect<NewWorkBoard | undefined, E, R>;
  readonly dispatch: (command: BoardTrackCommand) => Effect.Effect<unknown, E, R>;
  /** Runs the status model for this Project soon. False when it cannot. */
  readonly ask: (projectId: ProjectId) => Effect.Effect<boolean, E, R>;
  readonly handled: HandledAgents;
}) => {
  const waiting = new Map<string, Waiting>();
  // Agents on linked machines report theirs through the progress sink only.
  const reported = new Map<string, Set<string>>();
  const finish = (agents: readonly string[]) =>
    Effect.suspend(() => {
      for (const agent of agents) waiting.delete(agent);
      return ports.handled.add(agents);
    });

  /** A pull request any agent links, on this machine or another. */
  const pullRequest = (agent: string, url: string) => {
    const urls = reported.get(agent) ?? new Set<string>();
    urls.add(url);
    reported.delete(agent);
    reported.set(agent, urls);
    if (reported.size > PULL_REQUESTS_MAX) reported.delete(reported.keys().next().value!);
  };
  const withReported = (known: NewWorkBoard): NewWorkBoard => ({
    rows: known.rows,
    pullRequests: new Map(
      known.rows.map((row) => [
        row.id,
        [
          ...(known.pullRequests.get(row.id) ?? []),
          ...(row.agents ?? []).flatMap((agent) => [...(reported.get(agent) ?? [])]),
        ],
      ]),
    ),
  });

  const withOwnReported = (agent: NewWorkAgent): NewWorkAgent => ({
    ...agent,
    pullRequests: [...agent.pullRequests, ...(reported.get(agent.agent) ?? [])],
  });

  const tooOld = (startedAt: number, now: number) =>
    !(startedAt >= ports.handled.since && now - startedAt < NEW_WORK_MAX_AGE_MS);

  /**
   * A top-level agent on no line, from an `unrouted` progress report or
   * `startedAgents`. Reporting the same one again is free.
   */
  const report = Effect.fnUntraced(function* (projectId: ProjectId, agent: string) {
    if (waiting.has(agent) || ports.handled.has(agent)) return;
    const found = yield* ports.describe(projectId, agent);
    if (!found || waiting.has(agent)) return;
    const startedAt = Date.parse(found.startedAt);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    if (tooOld(startedAt, now)) return;
    waiting.set(agent, {
      projectId,
      agent: found,
      startedAt,
      dueAt: Math.min(startedAt, now) + NEW_WORK_WAIT_MS,
      open: false,
      asks: 0,
      refused: 0,
      askedAt: 0,
    });
  });

  const write = Effect.fnUntraced(function* (
    projectId: ProjectId,
    changes: readonly BoardChange[],
  ) {
    const written = yield* writeBoardChanges({ projectId, changes, dispatch: ports.dispatch });
    for (const { track } of changes.filter((change) => !written.includes(change)))
      for (const agent of track.agents) {
        const entry = waiting.get(agent);
        if (entry) entry.refused++;
      }
    yield* finish([
      ...written.flatMap(({ track }) => track.agents),
      ...[...waiting].flatMap(([agent, { refused }]) => (refused >= REFUSED_MAX ? [agent] : [])),
    ]);
  });

  const sweep = Effect.fnUntraced(function* () {
    if (!waiting.size) return;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const expired = [...waiting].filter(([, entry]) => tooOld(entry.startedAt, now));
    if (expired.length) yield* finish(expired.map(([agent]) => agent));
    const due = [...waiting.values()].filter((entry) => entry.dueAt <= now);
    for (const [projectId, entries] of Map.groupBy(due, (entry) => entry.projectId)) {
      const known = yield* ports.board(projectId);
      if (!known) continue;
      const board = withReported(known);
      const listed = new Set<string>(board.rows.flatMap((row) => row.agents ?? []));
      const lines = new Map<string, ThreadId>();
      const already: string[] = [];
      for (const entry of entries) {
        if (listed.has(entry.agent.agent)) {
          already.push(entry.agent.agent);
          continue;
        }
        // Read it again: a pull request often appears after the start.
        const found = yield* ports.describe(projectId, entry.agent.agent);
        if (!found) {
          waiting.delete(entry.agent.agent);
          continue;
        }
        const agent = withOwnReported(found);
        entry.agent = agent;
        const match = matchNewWork(agent, board, now);
        entry.open = match.kind === "unknown";
        if (match.kind === "line") {
          // One agent per line at a time, so a refused one never holds back another.
          if (lines.has(match.id)) continue;
          lines.set(match.id, agent.agent);
        }
        entry.dueAt = now + LOOK_AGAIN_MS;
      }
      if (already.length) yield* finish(already);
      const changes = [...lines].map(([statusId, agent]): BoardChange => ({
        statusId,
        expectedRevision: board.rows.find((row) => row.id === statusId)!.updatedAt,
        track: { kind: "link", agents: [agent] },
      }));
      yield* write(projectId, changes);
      const unanswered = entries.filter(
        (entry) =>
          entry.open &&
          waiting.has(entry.agent.agent) &&
          entry.asks < ASKS_MAX &&
          now - entry.askedAt >= ASK_AGAIN_MS,
      );
      // An unavailable model costs no attempt. They wait for the next batch.
      if (unanswered.length && (yield* ports.ask(projectId)))
        for (const entry of unanswered) {
          entry.asks++;
          entry.askedAt = now;
        }
    }
  });

  const unplaced = (projectId: ProjectId) =>
    [...waiting.values()]
      .filter((entry) => entry.projectId === projectId && entry.open)
      .map((entry) => withOwnReported(entry.agent));

  /** For the status prompt: agents the model should place now. */
  const pending = (projectId: ProjectId): NewAgent[] =>
    unplaced(projectId).map(({ agent, title, firstMessage }) => ({ agent, title, firstMessage }));

  /** The model's raw `actions`, whatever they hold. Only agents `pending` lists can be placed. */
  const apply = Effect.fnUntraced(function* (projectId: ProjectId, actions: unknown) {
    const newAgents = unplaced(projectId);
    const parsed = newAgents.length ? parseBoardActions(actions) : [];
    if (!parsed.length) return;
    // Read again: the coordinator may have linked an agent while the model worked.
    const known = yield* ports.board(projectId);
    if (!known) return;
    const checked = checkBoardActions({
      ...withReported(known),
      actions: parsed,
      newAgents,
      now: DateTime.toEpochMillis(yield* DateTime.now),
    });
    yield* write(projectId, checked.changes);
    yield* finish(checked.ignored);
  });

  const run = sweep().pipe(
    Effect.catchCause((cause) => Effect.logDebug("new work sweep failed", { cause })),
    Effect.andThen(Effect.sleep("5 seconds")),
    Effect.forever,
  );
  return { report, pullRequest, sweep, pending, apply, run };
};

/**
 * Agents the coordinator started since a time, here and on linked machines.
 * Progress reports miss an agent that has said nothing yet, so call this at
 * startup, when a thread is created and when linked records change.
 */
export const startedAgents = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  records: readonly RemoteAgentRecord[],
  projectId: ProjectId,
  coordinatorThreadId: string,
  since: string,
) {
  const local = yield* sql<{ thread_id: string }>`
    SELECT thread_id FROM projection_threads
    WHERE project_id=${projectId} AND created_by_thread_id=${coordinatorThreadId}
      AND created_at >= ${since}
      AND deleted_at IS NULL AND archived_at IS NULL AND settled_at IS NULL`;
  return [
    ...new Set([
      ...local.map((thread) => thread.thread_id),
      ...records.flatMap((record) =>
        record.homeProjectId === projectId &&
        record.state === "open" &&
        record.creatorThreadId === coordinatorThreadId &&
        record.createdAt >= since
          ? [record.threadId as string]
          : [],
      ),
    ]),
  ];
});

/** Reads a new agent from this server's threads, or its placement on a linked machine. */
export const describeNewAgent = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  records: readonly RemoteAgentRecord[],
  projectId: ProjectId,
  agent: string,
) {
  const pullRequests = (yield* sql<{ url: string }>`
    SELECT url FROM projection_thread_pull_requests WHERE thread_id=${agent}`).map(
    ({ url }) => url,
  );
  const placed = records.find(
    (record) => record.threadId === agent && record.homeProjectId === projectId,
  );
  if (placed) {
    if (placed.state !== "open") return;
    return {
      agent: ThreadId.make(agent),
      title: placed.title,
      firstMessage: (placed.assignment?.originalAction ?? placed.assignment?.action ?? "").slice(
        0,
        FIRST_MESSAGE_MAX,
      ),
      startedAt: placed.createdAt,
      pullRequests,
    } satisfies NewWorkAgent;
  }
  const [thread] = yield* sql<{ title: string; created_at: string; message: string | null }>`
    SELECT t.title, t.created_at, (
      SELECT substr(m.text,1,${FIRST_MESSAGE_MAX}) FROM projection_thread_messages m
      WHERE m.thread_id=t.thread_id AND m.role='user' ORDER BY m.created_at LIMIT 1) AS message
    FROM projection_threads t
    WHERE t.thread_id=${agent} AND t.project_id=${projectId} AND t.created_by_thread_id IS NOT NULL
      AND t.deleted_at IS NULL AND t.archived_at IS NULL AND t.settled_at IS NULL`;
  if (!thread) return;
  return {
    agent: ThreadId.make(agent),
    title: thread.title,
    firstMessage: thread.message ?? "",
    startedAt: thread.created_at,
    pullRequests,
  } satisfies NewWorkAgent;
});

/** The pull requests this server knows for each line's agents. */
export const linePullRequests = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  rows: readonly ProjectStatus[],
) {
  const agents = [...new Set(rows.flatMap((row) => row.agents ?? []))];
  const found = agents.length
    ? yield* sql<{ thread_id: string; url: string }>`
        SELECT thread_id, url FROM projection_thread_pull_requests WHERE thread_id IN ${sql.in(agents)}`
    : [];
  const urls = Map.groupBy(found, (entry) => entry.thread_id);
  return new Map(
    rows.map((row) => [
      row.id as string,
      (row.agents ?? []).flatMap((agent) => urls.get(agent)?.map(({ url }) => url) ?? []),
    ]),
  );
});
