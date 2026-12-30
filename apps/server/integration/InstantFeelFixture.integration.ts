// @effect-diagnostics nodeBuiltinImport:off - writes fixture files directly, outside any server.
// @effect-diagnostics preferSchemaOverJson:off - encodes synthetic rows in bulk.
/**
 * The made-up state directory of a busy coordinator machine: the `coordinator` database shape
 * plus what a running server needs around it. Agents belong to their managers and coordinators,
 * whose Status boards name them. Some threads have pull requests, and `remote-agents.json` lists
 * agents on linked machines.
 *
 * The same seed always gives the same rows. Bump INSTANT_FEEL_VERSION whenever they change.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { RemoteAgentRecord } from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  AGENT_FIRST_MESSAGE_PREFIX,
  MANAGER_PHASE_PREFIX,
} from "../src/orchestration/agentProtocol.ts";
import {
  FIXTURE_NOW_MS,
  FIXTURE_SHAPES,
  generateFixture,
  makeRandom,
  receiptActivity,
  receiptEvidence,
  readFixtureManifest,
  type FixtureManifest,
  type FixtureSize,
  type Random,
} from "./LargeDatabaseFixture.integration.ts";

const INSTANT_FEEL_VERSION = 6;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Pull requests read from the host every minute, and those that no longer change. */
const OPEN_PULL_REQUESTS = 40;
const MERGED_PULL_REQUESTS = 160;
/** About 10 MB of linked agents. Each poll saves every running one twice, about 75 a minute. */
const LINKED_AGENTS = 290;
const RUNNING_LINKED_AGENTS = 6;
const LINKED_AGENT_BYTES = 34_000;
/** Three Projects in four have a Status board. The rest have a coordinator that keeps none. */
const PROJECTS_PER_MISSING_BOARD = 4;
/** Rows on each board. A server rebuilds the assignments of every board that names agents. */
const OPEN_STATUS_ROWS = 12;
const DONE_STATUS_ROWS = 18;
const PHASES_PER_MANAGER = 6;
const LINKED_PHASES = 40;
/** The queued row that names a settled worker whose assignment nobody verified. */
const UNVERIFIED_ROW = 3;

export interface LinkedMachine {
  readonly id: string;
  readonly label: string;
}

export interface InstantFeelManifest {
  readonly version: number;
  readonly seed: number;
  readonly size: FixtureSize;
  /** The clock a server on this data must start at, so that retention sees recent rows. */
  readonly nowMs: number;
  readonly longThreadId: string;
  readonly projects: ReadonlyArray<{
    readonly id: string;
    readonly coordinatorThreadId: string;
    readonly repository: string;
  }>;
  /** Ordinary threads a client opens, shortest history first. */
  readonly openThreadIds: ReadonlyArray<string>;
  readonly machines: ReadonlyArray<LinkedMachine>;
  /**
   * Status rows stored as queued that a full Project read must return as waiting. Only the read
   * of the Project's assignments finds out why, so any other answer means it did not run.
   */
  readonly assignmentRows: ReadonlyArray<{ readonly projectId: string; readonly rowId: string }>;
  readonly counts: Readonly<Record<string, number>>;
}

export interface InstantFeelFixture {
  readonly database: string;
  readonly registry: string;
  readonly manifest: InstantFeelManifest;
}

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const paths = (directory: string, size: FixtureSize, seed: number) => {
  const base = NodePath.join(directory, `instant-feel-${size}-seed-${seed}`);
  return {
    database: `${base}.sqlite`,
    registry: `${base}.remote-agents.json`,
    manifest: `${base}.json`,
  };
};

const words = (random: Random, length: number) => {
  const syllables = [
    "ba ",
    "do",
    "ki ",
    "lu",
    "me",
    "no ",
    "pra",
    "ri ",
    "sta",
    "ve ",
    "xo",
    "zu ",
  ];
  let text = "";
  while (text.length < length) text += syllables[random.int(0, 11)];
  return text.slice(0, length).trim() || "text";
};

interface ThreadRow {
  readonly id: string;
  readonly projectId: string;
  readonly isSettled: number;
  readonly isArchived: number;
}

function writeOwnership(db: NodeSqlite.DatabaseSync, base: FixtureManifest, random: Random) {
  const projects = base.projectIds.map((id, index) => {
    const row = db
      .prepare(
        "SELECT json_extract(assistant_json, '$.coordinatorThreadId') AS id FROM projection_projects WHERE project_id = ?",
      )
      .get(id)!;
    db.prepare("UPDATE projection_projects SET title = ? WHERE project_id = ?").run(
      `Synthetic project ${index + 1}`,
      id,
    );
    return {
      id,
      coordinatorThreadId: String(row.id),
      repository: `synthetic/project-${index + 1}`,
    };
  });
  // The Cursor driver runs a program the settings name, so the benchmark can supply its own.
  db.prepare(`UPDATE projection_threads SET model_selection_json = ?,
    latest_user_message_at = updated_at,
    settled_override = CASE WHEN settled_at IS NULL THEN NULL ELSE 'settled' END`).run(
    JSON.stringify({ instanceId: "cursor", model: "default" }),
  );
  const own = db.prepare(`UPDATE projection_threads
    SET created_by_thread_id = ?, title = ?, pinned_at = ? WHERE thread_id = ?`);
  // A worker belongs to whoever gave it its first assignment.
  const assigners = new Map(
    db
      .prepare(`SELECT thread_id AS id, json_extract(source_json, '$.threadId') AS owner
        FROM projection_thread_messages WHERE message_id GLOB '${AGENT_FIRST_MESSAGE_PREFIX}*'`)
      .all()
      .map((row) => [String(row.id), String(row.owner)]),
  );
  const managers = new Set(base.managerIds);
  const coordinators = new Map(
    projects.map((project) => [project.id, project.coordinatorThreadId]),
  );
  const threads = db
    .prepare(`SELECT thread_id AS id, project_id AS projectId, settled_at IS NOT NULL AS isSettled,
      archived_at IS NOT NULL AS isArchived
      FROM projection_threads WHERE deleted_at IS NULL ORDER BY thread_id`)
    .all() as unknown as ReadonlyArray<ThreadRow>;
  for (const thread of threads) {
    const coordinator = coordinators.get(thread.projectId)!;
    if (thread.id === coordinator) {
      own.run(null, "Synthetic coordinator", null, thread.id);
      continue;
    }
    own.run(
      assigners.get(thread.id) ?? coordinator,
      `Synthetic ${words(random, 30)}`,
      managers.has(thread.id) ? iso(FIXTURE_NOW_MS - DAY) : null,
      thread.id,
    );
  }
  return { projects, threads };
}

type StatusKind = "in-progress" | "queued" | "waiting" | "your-move" | "done";
const OPEN_STATUS_KINDS: ReadonlyArray<StatusKind> = [
  "in-progress",
  "in-progress",
  "in-progress",
  "queued",
  "waiting",
  "your-move",
];
const STATUS_STATES = {
  "in-progress": "working",
  queued: "queued",
  waiting: "working",
  "your-move": "needs-you",
  done: "done",
} as const satisfies Record<StatusKind, string>;

/** Fills the Status boards. Rows name the Project's local and linked agents, live ones first. */
function writeStatusBoards(
  db: NodeSqlite.DatabaseSync,
  projects: InstantFeelManifest["projects"],
  threads: ReadonlyArray<ThreadRow>,
  linkedAgents: ReadonlyArray<RemoteAgentRecord>,
  unverifiedIds: ReadonlySet<string>,
  random: Random,
) {
  const assignmentRows: Array<InstantFeelManifest["assignmentRows"][number]> = [];
  const save = db.prepare(`UPDATE projection_projects
    SET assistant_json = json_set(assistant_json, '$.statuses', json(?)) WHERE project_id = ?`);
  const latest = db.prepare(`INSERT INTO projection_status_latest
    (project_id, status_id, sequence, at_ms, actor, text) VALUES (?, ?, ?, ?, 'coordinator', ?)`);
  const history = db.prepare(`INSERT INTO projection_status_updates
    (project_id, status_id, sequence, at_ms, actor, text) VALUES (?, ?, ?, ?, 'coordinator', ?)`);
  let sequence = 0;
  for (const [projectIndex, { id, coordinatorThreadId }] of projects.entries()) {
    if (projectIndex % PROJECTS_PER_MISSING_BOARD === PROJECTS_PER_MISSING_BOARD - 1) continue;
    // Running ones come first in the list.
    const linked = linkedAgents.filter((agent) => agent.homeProjectId === id);
    const agents = threads
      .filter((thread) => thread.projectId === id && thread.id !== coordinatorThreadId)
      .sort((a, b) => a.isSettled + a.isArchived - (b.isSettled + b.isArchived))
      .map((thread) => thread.id);
    const unverified = agents.find((agent) => unverifiedIds.has(agent));
    if (unverified !== undefined) {
      assignmentRows.push({ projectId: id, rowId: `synthetic-${UNVERIFIED_ROW + 1}` });
    }
    const namedIn = (index: number) => {
      if (index === UNVERIFIED_ROW && unverified !== undefined) return [unverified];
      const local = [index * 2, index * 2 + 1].flatMap((at) => agents[at % agents.length] ?? []);
      const placed = index % 2 === 0 ? linked[(index / 2) % linked.length] : undefined;
      return [...new Set([...local, ...(placed === undefined ? [] : [placed.threadId])])];
    };
    const rows = Array.from({ length: OPEN_STATUS_ROWS + DONE_STATUS_ROWS }, (_, index) => {
      const kind =
        index < OPEN_STATUS_ROWS ? OPEN_STATUS_KINDS[index % OPEN_STATUS_KINDS.length]! : "done";
      const rowId = `synthetic-${index + 1}`;
      const updatedMs =
        FIXTURE_NOW_MS - (kind === "done" ? random.int(1, 72) * HOUR : random.int(1, 9) * 60_000);
      const updates = random.int(1, 6);
      let text = "";
      for (let update = updates - 1; update >= 0; update -= 1) {
        sequence += 1;
        text = words(random, 160);
        history.run(id, rowId, sequence, updatedMs - update * 20 * 60_000, text);
      }
      latest.run(id, rowId, sequence, updatedMs, text);
      return {
        id: rowId,
        title: words(random, 50),
        kind,
        state: STATUS_STATES[kind],
        summary: text,
        detail: words(random, 200),
        // Several rows share an agent once a Project has fewer agents than rows.
        agents: namedIn(index),
        updatedAt: iso(updatedMs),
        ...(kind === "waiting" ? { waitingOn: "A synthetic review" } : {}),
        ...(kind === "your-move" ? { action: "Try the synthetic change" } : {}),
        ...(kind === "done" ? { doneAt: iso(updatedMs) } : {}),
        // The server clears finished rows after a day. A machine that was running has done that.
        ...(kind === "done" && FIXTURE_NOW_MS - updatedMs >= DAY - HOUR
          ? { dismissedAt: iso(Math.min(updatedMs + DAY, FIXTURE_NOW_MS)) }
          : {}),
      };
    });
    save.run(JSON.stringify(rows), id);
  }
  return assignmentRows;
}

/** Approved handoffs that ran and were verified. Open work is covered by the assignments. */
function writeHandoffs(
  db: NodeSqlite.DatabaseSync,
  base: FixtureManifest,
  projects: InstantFeelManifest["projects"],
  linkedAgents: ReadonlyArray<RemoteAgentRecord>,
) {
  const workersOf = db.prepare(`SELECT threads.thread_id AS id, threads.project_id AS projectId,
      json_extract(projects.assistant_json, '$.coordinatorThreadId') AS coordinatorId,
      turns.turn_id AS turnId, turns.completed_at AS completedAt
    FROM projection_threads AS threads
    JOIN projection_projects AS projects ON projects.project_id = threads.project_id
    JOIN projection_turns AS turns ON turns.thread_id = threads.thread_id
      AND turns.turn_id = threads.latest_turn_id
    WHERE threads.created_by_thread_id = ? ORDER BY threads.thread_id LIMIT ?`);
  const insert = db.prepare(`INSERT INTO manager_phases
    (request_id, project_id, manager_id, coordinator_id, assignment_id, phase_id, decision_id,
     destination_id, action, results_json, approved_sequence, next_worker_id, accepted,
     adopted_at, adopted_turn_id, linked_grant, linked_route, linked_sent, linked_completed,
     receipt_state, receipt_evidence, receipt_revision)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Synthetic handoff', '[]', ?, ?, 1, ?, ?, ?, ?, ?, ?,
     'verified', 'Synthetic evidence', 1)`);
  const insertReceipt = db.prepare(`INSERT INTO manager_phase_receipts
    (request_id, scope_version, revision, state, reporter_id, evidence, recorded_at)
    VALUES (?, 1, ?, ?, ?, 'Synthetic evidence', ?)`);
  let count = 0;
  for (const [index, managerId] of base.managerIds.entries()) {
    const assignmentId = `synthetic-assignment-${index + 1}`;
    for (const worker of workersOf.all(managerId, PHASES_PER_MANAGER)) {
      count += 1;
      const { id, projectId, coordinatorId, turnId, completedAt } = worker;
      const phaseId = `phase-${count}`;
      const requestId = `${MANAGER_PHASE_PREFIX}${JSON.stringify([projectId, assignmentId, phaseId])}`;
      insert.run(
        requestId,
        projectId!,
        managerId,
        coordinatorId!,
        assignmentId,
        phaseId,
        `synthetic-decision-${count}`,
        id!,
        count,
        id!,
        completedAt!,
        turnId!,
        null,
        null,
        0,
        null,
      );
      insertReceipt.run(requestId, 0, "accepted", id!, completedAt!);
      insertReceipt.run(requestId, 1, "verified", managerId, completedAt!);
    }
  }
  const managers = new Set(base.managerIds);
  const coordinators = new Map(
    projects.map((project) => [project.id, project.coordinatorThreadId]),
  );
  const finished = linkedAgents.filter(
    (agent) => agent.endedAt !== null && managers.has(agent.creatorThreadId),
  );
  for (const agent of finished.slice(0, LINKED_PHASES)) {
    count += 1;
    const { threadId, homeProjectId, creatorThreadId, machineId, peerProjectId, createdAt } = agent;
    const assignmentId = `synthetic-linked-assignment-${count}`;
    const requestId = `${MANAGER_PHASE_PREFIX}${JSON.stringify([homeProjectId, assignmentId, "phase"])}`;
    insert.run(
      requestId,
      homeProjectId,
      creatorThreadId,
      coordinators.get(homeProjectId)!,
      assignmentId,
      "phase",
      `synthetic-decision-${count}`,
      machineId,
      count,
      threadId,
      null,
      null,
      JSON.stringify({ title: agent.title, alternateDestinationIds: [] }),
      JSON.stringify({ machineId, peerProjectId, createdAt }),
      1,
      agent.endedAt,
    );
    insertReceipt.run(requestId, 0, "accepted", threadId, createdAt);
    insertReceipt.run(requestId, 1, "verified", creatorThreadId, agent.endedAt!);
  }
  return count;
}

/** The receipts of agents on linked machines, kept in the thread that assigned the work. */
function writeLinkedReceipts(
  db: NodeSqlite.DatabaseSync,
  agents: ReadonlyArray<RemoteAgentRecord>,
  random: Random,
) {
  const insert = db.prepare(`INSERT INTO projection_thread_activities
    (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at)
    VALUES (?, ?, NULL, ?, ?, 'Synthetic activity', ?, ?)`);
  for (const agent of agents) {
    const { requestId, since } = agent.assignment!;
    for (const [revision, state] of (
      ["accepted", agent.state === "open" ? "working" : "verified"] as const
    ).entries()) {
      const activity = receiptActivity({
        managerId: agent.creatorThreadId,
        target: agent.threadId,
        assignmentId: requestId,
        requestId,
        scopeVersion: 1,
        revision,
        state,
        evidence: receiptEvidence(random),
      });
      insert.run(
        activity.id,
        agent.creatorThreadId,
        activity.tone,
        activity.kind,
        JSON.stringify(activity.payload),
        revision === 0 ? since : (agent.endedAt ?? iso(FIXTURE_NOW_MS - 3 * 60_000)),
      );
    }
  }
}

function writePullRequests(
  db: NodeSqlite.DatabaseSync,
  projects: InstantFeelManifest["projects"],
  threads: ReadonlyArray<ThreadRow>,
  random: Random,
) {
  const insert = db.prepare(`INSERT INTO projection_thread_pull_requests
    (thread_id, host, repository, number, url, source, linked_at, snapshot_json, stack_json)
    VALUES (?, 'github.com', ?, ?, ?, 'manual', ?, ?, NULL)`);
  const repositories = new Map(projects.map((project) => [project.id, project.repository]));
  const visible = threads.filter((thread) => !thread.isArchived);
  const live = visible.filter((thread) => !thread.isSettled);
  for (let number = 1; number <= OPEN_PULL_REQUESTS + MERGED_PULL_REQUESTS; number += 1) {
    const isOpen = number <= OPEN_PULL_REQUESTS;
    const pool = isOpen ? live : visible;
    const thread = pool[random.int(0, pool.length - 1)]!;
    const repository = repositories.get(thread.projectId)!;
    const updatedAt = iso(FIXTURE_NOW_MS - random.int(1, 90) * HOUR);
    insert.run(
      thread.id,
      repository,
      number,
      `https://github.com/${repository}/pull/${number}`,
      updatedAt,
      JSON.stringify({
        state: isOpen ? "open" : "merged",
        title: `Synthetic change ${number}`,
        headBranch: `change-${number}`,
        baseBranch: "main",
        isDraft: false,
        updatedAt,
        syncedAt: iso(FIXTURE_NOW_MS - 60_000),
        closedAt: isOpen ? null : updatedAt,
        mergedAt: isOpen ? null : updatedAt,
      }),
    );
  }
}

const MACHINES: ReadonlyArray<LinkedMachine> = [
  { id: "synthetic-machine-1", label: "Synthetic machine 1" },
  { id: "synthetic-machine-2", label: "Synthetic machine 2" },
  { id: "synthetic-machine-3", label: "Synthetic machine 3" },
];

/** One agent on a linked machine. Most of a real record is the messages it has received. */
function linkedAgent(
  projects: InstantFeelManifest["projects"],
  managers: ReadonlyMap<string, ReadonlyArray<string>>,
  index: number,
  random: Random,
): RemoteAgentRecord {
  const isRunning = index < RUNNING_LINKED_AGENTS;
  const machine = MACHINES[index % MACHINES.length]!;
  const project =
    projects[
      isRunning ? index % Math.min(6, projects.length) : random.int(0, projects.length - 1)
    ]!;
  const createdMs =
    FIXTURE_NOW_MS - (isRunning ? random.int(1, 6) * HOUR : random.int(12, 140) * HOUR);
  const createdAt = iso(createdMs);
  const endedAt = isRunning ? null : iso(createdMs + random.int(1, 10) * HOUR);
  const threadId = random.uuid();
  const owners = [project.coordinatorThreadId, ...(managers.get(project.id) ?? [])];
  const creatorThreadId = owners[random.int(0, owners.length - 1)]!;
  const requestId = `${AGENT_FIRST_MESSAGE_PREFIX}${creatorThreadId}:${random.uuid()}`;
  const receipts = [];
  for (let bytes = 0; bytes < LINKED_AGENT_BYTES;) {
    const text = words(random, random.size(1_400));
    receipts.push({ messageId: `cp-peer:${random.uuid()}`, senderThreadId: random.uuid(), text });
    bytes += text.length + 140;
  }
  return {
    threadId,
    machineId: machine.id,
    machineLabel: machine.label,
    peerProjectId: `peer-${project.id}`,
    homeProjectId: project.id,
    title: `Synthetic linked agent ${index + 1}`,
    creatorThreadId,
    firstMessageId: requestId,
    firstMessageAccepted: true,
    assignment: {
      version: 1,
      requestId,
      action: words(random, 600),
      since: createdAt,
      ...(isRunning ? {} : { outcome: "completed" }),
    },
    runtimeMode: "full-access",
    createdAt,
    state: isRunning ? "open" : "settled",
    endedAt,
    inFlight: isRunning
      ? {
          messageId: requestId,
          replyTo: creatorThreadId,
          sentAt: createdAt,
          baselineTurnId: null,
          suppressed: false,
        }
      : null,
    queuedSends: [],
    lastPhase: isRunning ? "running" : "completed",
    lastActivityAt: endedAt ?? iso(FIXTURE_NOW_MS - 60_000),
    peerReceipts: receipts,
  };
}

/** The rows of `manifest.assignmentRows` that a server's full Project read got wrong. */
export function rowsWithoutAssignments(
  manifest: Pick<InstantFeelManifest, "assignmentRows">,
  projects: ReadonlyArray<{
    readonly id: string;
    readonly assistant?:
      | {
          readonly statuses?:
            | ReadonlyArray<{ readonly id: string; readonly kind?: string | undefined }>
            | undefined;
        }
      | null
      | undefined;
  }>,
) {
  return manifest.assignmentRows.filter(({ projectId, rowId }) => {
    const project = projects.find(({ id }) => id === projectId);
    return project?.assistant?.statuses?.find(({ id }) => id === rowId)?.kind !== "waiting";
  });
}

const readJson = <A>(file: string): A | null =>
  NodeFS.existsSync(file) ? (JSON.parse(NodeFS.readFileSync(file, "utf8")) as A) : null;

/**
 * Rewrites a file from start to end. SQLite's scattered writes leave some filesystems with a
 * hundred thousand small pieces, which makes copies take minutes and cold reads look too slow.
 */
function writeInOnePass(file: string) {
  const whole = `${file}.whole`;
  const from = NodeFS.openSync(file, "r");
  const to = NodeFS.openSync(whole, "w", 0o600);
  const chunk = Buffer.allocUnsafe(8 * 1024 * 1024);
  for (let size = 1; size > 0;) {
    size = NodeFS.readSync(from, chunk);
    NodeFS.writeFileSync(to, chunk.subarray(0, size));
  }
  NodeFS.fsyncSync(to);
  NodeFS.closeSync(from);
  NodeFS.closeSync(to);
  NodeFS.renameSync(whole, file);
}

/** The fixture in `directory`, written first if this version of it is not there yet. */
export const instantFeelFixture = Effect.fn("instantFeelFixture")(function* (
  directory: string,
  size: FixtureSize,
  seed: number,
) {
  const file = paths(directory, size, seed);
  const base = readFixtureManifest(file.database, size, seed);
  const known = readJson<InstantFeelManifest>(file.manifest);
  if (base !== null && known?.version === INSTANT_FEEL_VERSION) {
    return { ...file, manifest: known } satisfies InstantFeelFixture;
  }
  NodeFS.mkdirSync(directory, { recursive: true });
  NodeFS.rmSync(file.manifest, { force: true });
  const written = yield* generateFixture(file.database, size, seed);
  const random = makeRandom(seed ^ 0x2545f491);
  const db = new NodeSqlite.DatabaseSync(file.database);
  let projects: InstantFeelManifest["projects"];
  let openThreadIds: ReadonlyArray<string>;
  let agents: ReadonlyArray<RemoteAgentRecord>;
  let assignmentRows: InstantFeelManifest["assignmentRows"];
  let handoffs: number;
  let statusRows: number;
  let receipts: number;
  try {
    db.exec("PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF; BEGIN");
    const owned = writeOwnership(db, written, random);
    projects = owned.projects;
    writePullRequests(db, projects, owned.threads, random);
    const managerIds = new Set(written.managerIds);
    const managers = new Map(
      [
        ...Map.groupBy(
          owned.threads.filter((thread) => managerIds.has(thread.id)),
          (thread) => thread.projectId,
        ),
      ].map(([projectId, rows]) => [projectId, rows.map((row) => row.id)]),
    );
    agents = Array.from({ length: LINKED_AGENTS }, (_, index) =>
      linkedAgent(projects, managers, index, random),
    );
    writeLinkedReceipts(db, agents, random);
    assignmentRows = writeStatusBoards(
      db,
      projects,
      owned.threads,
      agents,
      new Set(written.unverifiedIds),
      random,
    );
    handoffs = writeHandoffs(db, written, projects, agents);
    statusRows = Number(
      db
        .prepare(`SELECT SUM(json_array_length(assistant_json, '$.statuses')) AS count
          FROM projection_projects`)
        .get()!.count,
    );
    receipts = Number(
      db
        .prepare(`SELECT COUNT(*) AS count FROM projection_thread_activities
          WHERE kind = 'agent.assignment.receipt'`)
        .get()!.count,
    );
    openThreadIds = db
      .prepare(`SELECT threads.thread_id AS id, COUNT(*) AS activities
        FROM projection_threads AS threads
        JOIN projection_thread_activities AS activities ON activities.thread_id = threads.thread_id
        WHERE threads.archived_at IS NULL AND threads.deleted_at IS NULL
        GROUP BY threads.thread_id HAVING activities >= 100
        ORDER BY activities, id`)
      .all()
      .map((row) => String(row.id))
      .filter((id) => id !== written.longThreadId);
    // No ANALYZE: the server never runs it, and its statistics would change the query plans.
    db.exec("COMMIT; PRAGMA journal_mode = WAL");
  } finally {
    db.close();
  }
  writeInOnePass(file.database);
  NodeFS.writeFileSync(file.registry, JSON.stringify({ version: 1, agents }));
  const manifest: InstantFeelManifest = {
    version: INSTANT_FEEL_VERSION,
    seed,
    size,
    nowMs: FIXTURE_NOW_MS,
    longThreadId: written.longThreadId,
    projects,
    openThreadIds,
    machines: MACHINES,
    assignmentRows,
    counts: {
      ...written.counts,
      projects: FIXTURE_SHAPES[size].projects,
      managers: written.managerIds.length,
      statusRows,
      assignmentReceipts: receipts,
      handoffs,
      pullRequests: OPEN_PULL_REQUESTS + MERGED_PULL_REQUESTS,
      linkedAgents: LINKED_AGENTS,
      registryBytes: NodeFS.statSync(file.registry).size,
    },
  };
  NodeFS.writeFileSync(file.manifest, `${JSON.stringify(manifest, null, 2)}\n`);
  return { ...file, manifest } satisfies InstantFeelFixture;
});
