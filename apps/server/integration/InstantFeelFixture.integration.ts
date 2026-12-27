// @effect-diagnostics nodeBuiltinImport:off - writes fixture files directly, outside any server.
// @effect-diagnostics preferSchemaOverJson:off - encodes synthetic rows in bulk.
/**
 * The made-up state directory of a busy coordinator machine: the `coordinator` database shape
 * plus what a running server needs around it. Agents belong to their coordinators, some threads
 * have pull requests, and `remote-agents.json` lists agents on linked machines.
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
  FIXTURE_NOW_MS,
  FIXTURE_SHAPES,
  generateFixture,
  makeRandom,
  readFixtureManifest,
  type FixtureManifest,
  type FixtureSize,
  type Random,
} from "./LargeDatabaseFixture.integration.ts";

const INSTANT_FEEL_VERSION = 2;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Pull requests read from the host every minute, and those that no longer change. */
const OPEN_PULL_REQUESTS = 40;
const MERGED_PULL_REQUESTS = 160;
/** About 10 MB of linked agents. The running ones are what each poll reads and saves. */
const LINKED_AGENTS = 290;
const RUNNING_LINKED_AGENTS = 12;
const LINKED_AGENT_BYTES = 34_000;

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
    // About one live agent in five is a standing manager.
    const isManager = !thread.isSettled && !thread.isArchived && random.next() < 0.2;
    own.run(
      coordinator,
      `Synthetic ${words(random, 30)}`,
      isManager ? iso(FIXTURE_NOW_MS - DAY) : null,
      thread.id,
    );
  }
  return { projects, threads };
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
    creatorThreadId: project.coordinatorThreadId,
    runtimeMode: "full-access",
    createdAt,
    state: isRunning ? "open" : "settled",
    endedAt,
    inFlight: isRunning
      ? {
          messageId: `cp-remote:${random.uuid()}`,
          replyTo: project.coordinatorThreadId,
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
  try {
    db.exec("PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF; BEGIN");
    const owned = writeOwnership(db, written, random);
    projects = owned.projects;
    writePullRequests(db, projects, owned.threads, random);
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
  const agents = Array.from({ length: LINKED_AGENTS }, (_, index) =>
    linkedAgent(projects, index, random),
  );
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
    counts: {
      ...written.counts,
      projects: FIXTURE_SHAPES[size].projects,
      pullRequests: OPEN_PULL_REQUESTS + MERGED_PULL_REQUESTS,
      linkedAgents: LINKED_AGENTS,
      registryBytes: NodeFS.statSync(file.registry).size,
    },
  };
  NodeFS.writeFileSync(file.manifest, `${JSON.stringify(manifest, null, 2)}\n`);
  return { ...file, manifest } satisfies InstantFeelFixture;
});
