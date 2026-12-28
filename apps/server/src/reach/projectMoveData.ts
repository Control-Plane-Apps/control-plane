// @effect-diagnostics nodeBuiltinImport:off - portable file snapshots require no-follow file descriptors and atomic renames.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  CommandId,
  ProjectId,
  ThreadId,
  ProjectMoveBundle,
  HistoricalOrchestrationEvent,
  type ChatAttachment,
  type ProjectAssistant,
} from "@cp/contracts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  hasUnresolvedCreate,
  moveRecord,
  isMoveWaitCandidate,
  verifyMoveWaits,
} from "./projectMoveAgentRoutes.ts";
import { exportAttachment, importAttachment } from "./projectMoveAttachments.ts";
import { visitMoveReceipts } from "./projectMoveReceipts.ts";
import { MoveReporter } from "./projectMoveProgress.ts";
import { pageBytes, projectionDigest, readMovePage, retiredThrough } from "./projectMoveRead.ts";
import {
  canonicalJson,
  historyReader,
  historyWriter,
  normalize,
  portableId,
  type EmitHistory,
  type MoveManifest,
  type ReadHistory,
} from "./projectMoveRecords.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ServerConfig } from "../config.ts";
import {
  hasCompactedLiveThreadHistory,
  readPrunedThroughSequence,
} from "../persistence/DatabaseRetentionState.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionProjectRepository } from "../persistence/Services/ProjectionProjects.ts";
import { HostTimeZoneSource } from "../schedules/hostZone.ts";
import { Reach } from "./Reach.ts";
import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import {
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import {
  reserveHistoryIdentities,
  releaseReturnIdentities,
} from "./projectMoveHistoryIdentities.ts";
import {
  assertNoManagerPhases,
  projectMoveFenceOwner,
  withProjectMovePermit,
} from "./projectMoveFence.ts";
import { sha256Hex } from "./assistantHistory.ts";

const encodeBundleJson = Schema.encodeEffect(Schema.fromJsonString(ProjectMoveBundle));
const decodeBundle = Schema.decodeEffect(ProjectMoveBundle);
const encodeHistoricalEvent = Schema.encodeSync(HistoricalOrchestrationEvent);

const LIMIT = 60 * 1024 * 1024;

class ProjectMoveDataError extends Data.TaggedError("ProjectMoveDataError")<{
  readonly message: string;
}> {}
const fail = (message: string) => new ProjectMoveDataError({ message });
type LinkedAgent = ProjectMoveBundle["agents"][number];
const heldChildCandidate = (record: LinkedAgent) =>
  !!record.firstMessageId && isMoveWaitCandidate(record);

// The worker must separately prove the original grant and confirm settlement.
export const checkManagerForwarding = (agents: readonly LinkedAgent[]) =>
  agents.some(
    (record) =>
      record.manager &&
      record.state === "settled" &&
      (!record.endedAt ||
        record.waitId != null ||
        record.archiveConfirmed ||
        !record.placementOrigin ||
        agents.some(
          (child) =>
            child.creatorThreadId === record.threadId &&
            child.state === "open" &&
            !heldChildCandidate(child),
        )),
  )
    ? Effect.fail(
        fail("Cannot move a settled linked manager with an unresolved route, hold or open child."),
      )
    : Effect.void;

const hasPendingAgentWork = (record: LinkedAgent) =>
  record.state === "pending" ||
  (record.unstartedMove && (record.state !== "lost" || hasUnresolvedCreate(record))) ||
  record.inFlight ||
  record.queuedSends.length ||
  record.handoff ||
  record.stoppingAt ||
  (record.waitId != null && !isMoveWaitCandidate(record)) ||
  record.abandonedHolds?.length ||
  record.resumeCheckpoint;

// Only the source registry records the role and creator. A linked manager
// cannot create another manager, and both placements must share one home.
function isManagedChild(
  record: LinkedAgent,
  manager: LinkedAgent | undefined,
  coordinator: string | null,
) {
  return (
    coordinator !== null &&
    !record.manager &&
    (record.state === "open" || record.unstartedMove === true) &&
    record.endedAt === null &&
    manager?.manager === true &&
    ((manager.state === "open" && manager.endedAt === null) ||
      (manager.state === "settled" &&
        (record.unstartedMove === true || heldChildCandidate(record)))) &&
    (!record.creatorPlacement ||
      (record.creatorPlacement.createdAt === manager.createdAt &&
        record.creatorPlacement.peerCreatedAt === (manager.peerCreatedAt ?? manager.createdAt) &&
        record.creatorPlacement.machineId === manager.machineId &&
        record.creatorPlacement.peerProjectId === manager.peerProjectId)) &&
    manager.creatorThreadId === coordinator &&
    manager.homeProjectId === record.homeProjectId &&
    manager.placementOrigin?.machineId === record.placementOrigin?.machineId &&
    manager.placementOrigin?.projectId === record.placementOrigin?.projectId
  );
}

const io = <A>(fn: () => Promise<A>) =>
  Effect.tryPromise({
    try: fn,
    catch: (cause) => fail(cause instanceof Error ? cause.message : String(cause)),
  });
const hash = (value: unknown) => sha256Hex(Buffer.from(canonicalJson(value)));

type LocalModes = Readonly<Record<string, number>>;
const evidence = (entry: { bytes: Buffer; mode: number }) =>
  entry.mode + ":" + sha256Hex(entry.bytes);
const modeOf = (value: string) => Number(value.slice(0, value.indexOf(":")));

async function readFileRecord(file: string, expectedSize?: number) {
  const handle = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  ).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return null;
    throw cause;
  });
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.size > LIMIT ||
      (expectedSize !== undefined && stat.size !== expectedSize)
    )
      throw fail("Unsupported, changed or oversized Project move file.");
    // A concurrent append must not grow this allocation past the inventory.
    const bytes = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw changedFiles();
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.ctimeMs !== stat.ctimeMs || after.size !== stat.size || after.mode !== stat.mode)
      throw changedFiles();
    if (expectedSize !== undefined && (stat.mode & 0o7000) !== 0)
      throw fail("Unsupported special permissions on a Project move file.");
    return { bytes, mode: stat.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

async function readFile(file: string): Promise<Buffer | null> {
  return (await readFileRecord(file))?.bytes ?? null;
}

// Keep replacement bytes outside the Git worktree, including during a crash.
// The private state directory is preferred. For another volume use a private
// directory beside the root so the final rename remains atomic.
async function stagingBase(root: string, stateDir: string) {
  const workspace = await NodeFSP.realpath(root);
  const state = await NodeFSP.realpath(stateDir);
  const device = (await NodeFSP.stat(workspace)).dev;
  if (
    state !== workspace &&
    !state.startsWith(workspace + NodePath.sep) &&
    (await NodeFSP.stat(state)).dev === device
  )
    return state;
  const parent = NodePath.dirname(workspace);
  if (parent === workspace || (await NodeFSP.stat(parent)).dev !== device)
    throw fail("No same-volume file staging location outside the Project.");
  return parent;
}
const tempProof = Schema.Struct({
  dir: Schema.String,
  device: Schema.String,
  inode: Schema.String,
});
type TempProof = typeof tempProof.Type;
const decodeTemp = Schema.decodeUnknownEffect(Schema.fromJsonString(tempProof));
async function createTemp(root: string, stateDir: string) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(await stagingBase(root, stateDir), ".cp-move-"));
  const stat = await NodeFSP.lstat(dir, { bigint: true });
  return { dir, device: String(stat.dev), inode: String(stat.ino) };
}
async function removeTemp(root: string, stateDir: string, proof: TempProof) {
  if (
    NodePath.dirname(proof.dir) !== (await stagingBase(root, stateDir)) ||
    !/^\.cp-move-[a-zA-Z0-9]{6}$/.test(NodePath.basename(proof.dir))
  )
    throw changedFiles();
  const stat = await NodeFSP.lstat(proof.dir, { bigint: true }).catch(
    (cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return null;
      throw cause;
    },
  );
  if (!stat) return;
  if (!stat.isDirectory() || String(stat.dev) !== proof.device || String(stat.ino) !== proof.inode)
    throw changedFiles();
  await NodeFSP.rm(NodePath.join(proof.dir, "replacement"), { force: true });
  await NodeFSP.rmdir(proof.dir);
}

async function replaceFile(
  temp: string,
  file: string,
  bytes: Buffer | null,
  expected: string | undefined,
  intended: string | undefined,
) {
  const before = await readFileRecord(file);
  if ((before ? evidence(before) : undefined) !== expected) throw changedFiles();
  if (expected === intended) return;
  if (bytes === null) {
    await NodeFSP.unlink(file);
    return;
  }
  if (!intended) throw changedFiles();
  const handle = await NodeFSP.open(temp, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.chmod(modeOf(intended));
    await handle.sync();
  } finally {
    await handle.close();
  }
  const latest = await readFileRecord(file);
  if ((latest ? evidence(latest) : undefined) !== expected) throw changedFiles();
  if (!latest) {
    await NodeFSP.link(temp, file);
    await NodeFSP.unlink(temp);
  } else await NodeFSP.rename(temp, file);
}

async function finishAttachments(directory: string, cleanup: boolean) {
  let entries;
  try {
    if (!(await NodeFSP.lstat(directory)).isDirectory())
      throw fail("Invalid move staging directory.");
    entries = await NodeFSP.opendir(directory);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
    throw cause;
  }
  for await (const entry of entries) {
    if (!entry.isFile()) throw fail("Unrecognized file in the move staging directory.");
    const staged = NodePath.join(directory, entry.name);
    if (cleanup && !entry.name.startsWith(".cp-move-")) {
      const target = NodePath.join(NodePath.dirname(directory), entry.name);
      const current = await NodeFSP.lstat(target).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code !== "ENOENT") throw cause;
        return null;
      });
      const proof = await NodeFSP.lstat(staged);
      if (current?.isFile() && current.ino === proof.ino && current.dev === proof.dev)
        await NodeFSP.unlink(target);
    }
    await NodeFSP.unlink(staged);
  }
  await NodeFSP.rmdir(directory);
}

export type ProjectMoveSnapshot = MoveManifest;

// A board's own events do not move, so their ids mean nothing on the other
// machine, and an older one that drops the field would compute another digest.
function withoutStatusEvents(assistant: ProjectAssistant): ProjectAssistant {
  const { statusEvents: _events, ...rest } = assistant;
  return rest;
}

// A machine from before finished lines were closed drops these two fields, so
// they travel but stay out of the digest. Moving there loses only them.
function withoutCloseRecords(assistant: ProjectAssistant | null | undefined) {
  return (
    assistant && {
      ...assistant,
      ...(assistant.statuses
        ? {
            statuses: assistant.statuses.map(
              ({ closed: _closed, removedDeploy: _removed, ...status }) => status,
            ),
          }
        : {}),
    }
  );
}

export const projectMoveDigest = (bundle: MoveManifest) =>
  hash({
    version: bundle.version,
    coordinator: bundle.coordinator,
    roles: bundle.roles,
    memory: bundle.memory,
    historyDigest: bundle.historyDigest,
    historyCount: bundle.historyCount,
    threads: bundle.threads,
    zone: bundle.project.assistant?.schedules?.length ? bundle.zone : null,
    project: {
      ...bundle.project,
      assistant: withoutCloseRecords(bundle.project.assistant),
      projectId: portableId,
    },
    agents: bundle.agents.map((record) => ({ ...record, homeProjectId: portableId })),
  });

function attachmentPath(root: string, id: string, file: ChatAttachment) {
  const segment = toSafeThreadAttachmentSegment(id);
  const target = resolveAttachmentPath({ attachmentsDir: root, attachment: file });
  if (!target || !segment || parseThreadSegmentFromAttachmentId(file.id) !== segment)
    throw fail("An attachment does not belong to the moving thread.");
  return target;
}

function eventAttachments(event: HistoricalOrchestrationEvent) {
  if (event.type === "thread.message-sent") return event.payload.attachments ?? [];
  if (event.type === "thread.user-input-response-requested")
    return Object.values(event.payload.attachmentsByQuestionId ?? {}).flat();
  return [];
}

function rolePath(root: string, key: string) {
  if (key !== "AGENTS.md" && !/^[a-z0-9-]+\/AGENTS\.md$/.test(key))
    throw fail("Invalid Project role file.");
  return NodePath.join(root, key);
}

// Inventory all supported files before collecting any contents. Include ignored
// roles and the base64 expansion in the same budget as the encoded manifest.
async function readProjectFiles(root: string, collect: boolean) {
  let remaining = LIMIT;
  const sizes = new Map<string, number>();
  const inspect = async (key: string) => {
    const stat = await NodeFSP.lstat(NodePath.join(root, key)).catch(
      (cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return null;
        throw cause;
      },
    );
    if (!stat) return;
    if (!stat.isFile()) throw fail("Unsupported Project move file.");
    remaining -= 4 * Math.ceil(stat.size / 3) + Buffer.byteLength(key) + 6;
    if (remaining < 0) throw fail("Project role and memory files exceed the transfer limit.");
    sizes.set(key, stat.size);
  };
  await inspect("MEMORY.md");
  await inspect("AGENTS.md");
  for await (const entry of await NodeFSP.opendir(root)) {
    if (/^[a-z0-9-]+$/.test(entry.name) && entry.isDirectory())
      await inspect(entry.name + "/AGENTS.md");
  }
  const roles: Record<string, string> = {};
  let memory: string | null = null;
  const hashes: Record<string, string> = {};
  for (const key of [...sizes.keys()].sort()) {
    const entry = await readFileRecord(NodePath.join(root, key), sizes.get(key));
    if (!entry) throw changedFiles();
    hashes[key] = evidence(entry);
    if (collect) {
      if (key === "MEMORY.md") memory = entry.bytes.toString("base64");
      else roles[key] = entry.bytes.toString("base64");
    }
  }
  return { roles, memory, hashes };
}

const fileHashes = Schema.Record(Schema.String, Schema.String);
const filePlan = Schema.Struct({
  before: fileHashes,
  after: fileHashes,
  authorization: Schema.String,
});
type FilePlan = typeof filePlan.Type;
type FileHashes = typeof fileHashes.Type;
const decodePlan = Schema.decodeUnknownEffect(Schema.fromJsonString(filePlan));
const decodeOriginal = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      roles: ProjectMoveBundle.fields.roles,
      memory: ProjectMoveBundle.fields.memory,
      localFileModes: Schema.Record(
        Schema.String,
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0o777 })),
      ),
    }),
  ),
);
const fingerprints = (
  files: Pick<ProjectMoveBundle, "roles" | "memory">,
  modes: LocalModes | undefined,
  before: FileHashes,
): FileHashes => {
  const result: Record<string, string> = {};
  const add = (key: string, text: string) => {
    const digest = sha256Hex(Buffer.from(text, "base64"));
    const previous = before[key];
    const mode = modes?.[key] ?? (previous?.endsWith(":" + digest) ? modeOf(previous) : 0o600);
    result[key] = mode + ":" + digest;
  };
  for (const [key, text] of Object.entries(files.roles)) add(key, text);
  if (files.memory !== null) add("MEMORY.md", files.memory);
  return result;
};
const currentFiles = (root: string) => io(async () => (await readProjectFiles(root, false)).hashes);
const changedFiles = () =>
  fail(
    "The Project role or memory files changed outside the move. Reconcile them before retrying.",
  );
// Absence is also evidence. This covers new roles, deleted files and crashes
// partway through a series of atomic file replacements.
function matchesPlan(current: FileHashes, plan: FilePlan) {
  const keys = new Set([
    ...Object.keys(current),
    ...Object.keys(plan.before),
    ...Object.keys(plan.after),
  ]);
  for (const key of keys)
    if (current[key] !== plan.before[key] && current[key] !== plan.after[key]) return false;
  return true;
}

export const makeProjectMoveData = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const snapshots = yield* ProjectionSnapshotQuery;
  const engine = yield* OrchestrationEngineService;
  const projects = yield* ProjectionProjectRepository;
  const config = yield* ServerConfig;
  const timeZone = yield* HostTimeZoneSource;
  const remoteStore = yield* RemoteAgentStore;
  const reach = yield* Reach;

  const projectOf = (id: string) =>
    Effect.gen(function* () {
      const project = Option.getOrNull(yield* projects.getById({ projectId: ProjectId.make(id) }));
      if (!project || project.deletedAt || project.assistant?.scope === "global")
        return yield* Effect.fail(fail("Select a registered workspace or an ordinary Project."));
      return project;
    });

  const capture = Effect.fn("projectMove.capture")(function* (
    id: string,
    emit?: EmitHistory,
    frozenMove?: string,
  ) {
    const report = yield* MoveReporter;
    report({ step: "Checking active work" });
    yield* assertNoManagerPhases(sql, id);
    // Reject a busy Project before exporting any history. Keep the per-thread
    // digest checks below as a second guard against changes during capture.
    const busy = yield* sql`SELECT 1 FROM projection_threads t
      LEFT JOIN projection_thread_sessions s ON s.thread_id=t.thread_id
      WHERE t.project_id=${id} AND t.deleted_at IS NULL AND
        (t.worktree_path IS NOT NULL OR s.active_turn_id IS NOT NULL OR s.status IN ('running','starting'))
      LIMIT 1`;
    if (busy.length)
      return yield* fail(
        "A Project thread requires its original worktree or still has an active turn.",
      );
    const project = yield* projectOf(id);
    const self = yield* reach.self;
    const agents = (yield* remoteStore.listForMove)
      .filter((record) => record.homeProjectId === id)
      .sort((a, b) => a.threadId.localeCompare(b.threadId))
      .map(moveRecord)
      .map((record) => ({
        ...record,
        ...(record.waitId != null ? { preservedMoveWaitId: record.waitId } : {}),
        placementOrigin: record.placementOrigin ?? { machineId: self.environmentId, projectId: id },
      }));
    for (const record of agents) {
      if (hasPendingAgentWork(record))
        return yield* fail(
          record.state === "pending"
            ? "Review pending linked agent work for " +
                record.threadId +
                ". A move needs its original first message ID and no sends, activity or holds."
            : "Wait for linked agent work, holds and handoffs to finish before moving.",
        );
      if (!record.placementOrigin.machineId)
        return yield* fail("The agent's original coordinator machine is unavailable.");
    }
    // A frozen source is historical evidence only. Its worker may have since
    // settled on the active owner. Recheck the current owner's waits separately.
    if (frozenMove !== undefined) {
      const [owner] = yield* sql`SELECT 1 FROM project_move_receipts WHERE project_id=${id}
        AND move_id=${frozenMove} AND role='source' AND phase IN ('staging','active')`;
      if (!owner || (yield* projectMoveFenceOwner(sql, id)) !== frozenMove)
        return yield* fail("The frozen source receipt is unavailable.");
    } else yield* verifyMoveWaits(reach, agents, self.environmentId, id);
    yield* checkManagerForwarding(agents);
    const head = yield* engine.latestSequence;
    const ids = yield* sql<{ thread_id: string; deleted_at: string | null }>`
      SELECT thread_id, deleted_at FROM projection_threads WHERE project_id = ${id} ORDER BY thread_id
    `;
    const threads: ProjectMoveBundle["threads"][number][] = [];
    const writer = historyWriter(emit);
    let completed = 0;
    for (const row of ids) {
      report({ step: "Reading thread history", completed: completed++, total: ids.length });
      yield* Effect.yieldNow;
      const threadId = ThreadId.make(row.thread_id);
      const retired = yield* retiredThrough(sql, threadId);
      let cursor = retired;
      let seen = false;
      const deleted = row.deleted_at !== null;
      if (!deleted) {
        const prunedBefore = yield* hasCompactedLiveThreadHistory(sql, threadId);
        if (prunedBefore !== null) {
          return yield* fail(
            `Cannot move Project because live thread ${threadId} has retention-compacted history (pruned before ${prunedBefore}).`,
          );
        }
        const prunedThroughSequence = yield* readPrunedThroughSequence(sql);
        if (prunedThroughSequence > 0) {
          const unloggedMessages = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM projection_thread_messages AS m
            WHERE m.thread_id = ${threadId}
              AND NOT EXISTS (
                SELECT 1
                FROM orchestration_events AS e
                WHERE e.aggregate_kind = 'thread'
                  AND e.stream_id = ${threadId}
                  AND e.sequence > ${retired}
                  AND e.sequence <= ${head}
                  AND (
                    (e.event_type = 'thread.message-sent' AND json_extract(e.payload_json, '$.messageId') = m.message_id)
                    OR (e.event_type = 'thread.history-restored' AND json_extract(e.payload_json, '$.event.type') = 'thread.message-sent' AND json_extract(e.payload_json, '$.event.payload.messageId') = m.message_id)
                  )
              )
          `;
          if ((unloggedMessages[0]?.count ?? 0) > 0) {
            return yield* fail(
              `Cannot move Project because live thread ${threadId} has retention-compacted event history.`,
            );
          }
        }
      }
      const shell = Option.getOrNull(yield* snapshots.getThreadShellById(threadId));
      if (shell?.backgroundLiveness || shell?.hasPendingUserInput || shell?.hasPendingApprovals)
        return yield* fail(
          "Wait for background work and resolve pending approvals or user input before moving.",
        );
      // Repack by portable bytes, independent of local history wrappers and SQL pages.
      let batch: HistoricalOrchestrationEvent[] = [];
      let size = 0;
      const flush = Effect.fnUntraced(function* () {
        if (!batch.length) return;
        yield* writer.page({ events: batch, deleted });
        if (!deleted)
          for (const event of batch) {
            for (const file of eventAttachments(event)) {
              const path = yield* io(async () =>
                attachmentPath(config.attachmentsDir, threadId, file),
              );
              yield* exportAttachment(path, file.sizeBytes, writer.append);
            }
          }
        batch = [];
        size = 0;
      });
      while (cursor < head) {
        const page = yield* readMovePage(sql, engine, threadId, cursor, head);
        if (!page.length) break;
        for (const persisted of page) {
          cursor = persisted.sequence;
          const event = normalize(
            persisted.type === "thread.history-restored" ? persisted.payload.event : persisted,
            portableId,
          );
          if (!seen && event.type !== "thread.created")
            return yield* fail("A thread creation event is missing.");
          seen = true;
          if (
            !deleted &&
            event.type === "thread.message-sent" &&
            ((event.payload.source?.kind === "agent" && event.payload.source.placementHome) ||
              (event.payload.role === "user" &&
                event.payload.text.startsWith("You are running on ") &&
                event.payload.text.includes(
                  "This machine has its own copy of the Project folder:",
                )))
          )
            return yield* fail("A local thread still belongs to a coordinator on another machine.");
          if (
            event.type === "thread.activity-appended" &&
            event.payload.activity.kind.startsWith("agent.handoff.")
          )
            return yield* fail(
              "An agent handoff requires verified routing on its original machine.",
            );
          const bytes = Buffer.byteLength(canonicalJson(event));
          if (batch.length >= 128 || size + bytes > pageBytes) yield* flush();
          batch.push(event);
          size += bytes;
        }
      }
      yield* flush();
      if (!seen && retired && deleted) continue;
      if (!seen) return yield* fail("A thread creation event is missing.");
      threads.push({
        id: threadId,
        events: [],
        projectionDigest: deleted
          ? hash({ id: threadId, deletedAt: row.deleted_at })
          : yield* projectionDigest(sql, threadId, canonicalJson),
      });
    }
    report({ step: "Finding Project receipts" });
    yield* visitMoveReceipts(
      sql,
      id,
      (receipts) =>
        writer.page({
          receipts: receipts.map((r) =>
            r.aggregateKind === "project" ? { ...r, aggregateId: portableId } : r,
          ),
        }),
      (done, total) => report({ step: "Verifying receipts", completed: done, total }),
    );
    report({ step: "Verifying Project files" });
    const changed = yield* sql`SELECT 1 FROM orchestration_events WHERE sequence>${head} AND
      ((aggregate_kind='project' AND stream_id=${id}) OR (aggregate_kind='thread' AND
      stream_id IN (SELECT thread_id FROM projection_threads WHERE project_id=${id}))) LIMIT 1`;
    if (changed.length) return yield* fail("Project history changed during capture.");
    const {
      projectId,
      title,
      defaultModelSelection,
      defaultThreadEnvMode,
      autoPull,
      faviconPath,
      projectIcon,
      mark,
      orderKey,
      scripts,
      updatedAt,
    } = project;
    const { roles, memory } = yield* io(() => readProjectFiles(project.workspaceRoot, true));
    const bundle: ProjectMoveBundle = {
      version: 1,
      coordinator: project.assistant?.coordinatorThreadId ?? null,
      project: {
        projectId,
        title,
        defaultModelSelection,
        defaultThreadEnvMode,
        autoPull,
        faviconPath,
        projectIcon,
        ...(mark != null ? { mark } : {}),
        orderKey,
        scripts,
        assistant: project.assistant
          ? {
              ...withoutStatusEvents(project.assistant),
              scheduleProjectId: project.assistant.scheduleProjectId ?? id,
            }
          : null,
        updatedAt,
      },
      threads,
      receipts: [],
      agents,
      attachments: [],
      memory,
      roles,
      zone: timeZone().zone,
    };
    if (Buffer.byteLength(yield* encodeBundleJson(bundle)) > LIMIT)
      return yield* Effect.fail(fail("Project snapshot exceeds the transfer limit."));
    return { ...bundle, ...writer.finish() };
  });

  // Permissions belong to the local recovery journal. Never apply modes
  // supplied by the peer when staging its coordinator files.
  const fileModes = (id: string, bundle: ProjectMoveBundle) =>
    Effect.gen(function* () {
      const project = yield* projectOf(id);
      return yield* io(async () => {
        const files = {
          ...bundle.roles,
          ...(bundle.memory === null ? {} : { "MEMORY.md": bundle.memory }),
        };
        const result: Record<string, number> = {};
        for (const [name, text] of Object.entries(files)) {
          const file =
            name === "MEMORY.md"
              ? NodePath.join(project.workspaceRoot, name)
              : rolePath(project.workspaceRoot, name);
          const entry = await readFileRecord(file);
          if (!entry || entry.bytes.toString("base64") !== text)
            throw fail("The Project files changed while saving their recovery modes.");
          result[name] = entry.mode;
        }
        return result;
      });
    });
  const inventory = (id: string) => sql<{ thread_id: string; seq: number }>`
    SELECT t.thread_id, e.sequence AS seq FROM projection_threads t
    LEFT JOIN orchestration_events e ON e.sequence=(
      SELECT MAX(sequence) FROM orchestration_events WHERE aggregate_kind='thread' AND stream_id=t.thread_id)
    WHERE t.project_id=${id} AND (e.sequence IS NULL OR NOT (e.event_type='thread.deleted'
      AND coalesce(substr(e.command_id,1,19),'')='cp-project-cleanup:')) ORDER BY t.thread_id`;

  const savedPlan = Effect.fnUntraced(function* (
    id: string,
    moveId: string,
    root: string,
    cleanup: boolean,
  ) {
    const [row] = yield* sql<{
      owner: string;
      proof: string;
    }>`SELECT owner,proof FROM project_move_history_claims
      WHERE kind='move-files' AND identity=${hash([id, moveId, cleanup])} AND project_id=${id} AND move_id=${moveId}`;
    if (!row) return undefined;
    if (row.owner !== root) return yield* changedFiles();
    return yield* decodePlan(row.proof);
  });
  const originalFiles = Effect.fnUntraced(function* (id: string, moveId: string) {
    const [receipt] = yield* sql<{ backup: string | null }>`SELECT backup FROM project_move_receipts
      WHERE project_id=${id} AND move_id=${moveId}`;
    if (!receipt) return undefined;
    if (!receipt.backup) return yield* fail("The original Project file evidence is missing.");
    const original = yield* decodeOriginal(receipt.backup);
    return fingerprints(original, original.localFileModes, {});
  });
  const verifyLocalFiles = Effect.fn("projectMove.verifyLocalFiles")(function* (
    id: string,
    moveId: string,
  ) {
    if ((yield* projectMoveFenceOwner(sql, id)) !== moveId)
      return yield* fail("The Project move fence is missing.");
    const root = (yield* projectOf(id)).workspaceRoot;
    const plan =
      (yield* savedPlan(id, moveId, root, true)) ?? (yield* savedPlan(id, moveId, root, false));
    const expected = plan?.after ?? (yield* originalFiles(id, moveId));
    if (!expected || hash(yield* currentFiles(root)) !== hash(expected))
      return yield* changedFiles();
  });
  const bindReturnFiles = Effect.fn("projectMove.bindReturnFiles")(function* (
    id: string,
    moveId: string,
    bundle: ProjectMoveBundle,
  ) {
    if ((yield* projectMoveFenceOwner(sql, id)) !== moveId)
      return yield* fail("The Project move fence is missing.");
    const root = (yield* projectOf(id)).workspaceRoot;
    const files = yield* currentFiles(root);
    if (hash(files) !== hash(fingerprints(bundle, undefined, files))) return yield* changedFiles();
    yield* sql`INSERT INTO project_move_history_claims(kind,identity,owner,proof,project_id,move_id)
      VALUES('return-files',${hash([id, moveId])},${root},${hash(files)},${id},${moveId})
      ON CONFLICT(kind,identity) DO NOTHING`;
    const [bound] = yield* sql`SELECT 1 FROM project_move_history_claims
      WHERE kind='return-files' AND identity=${hash([id, moveId])} AND project_id=${id} AND move_id=${moveId}
        AND owner=${root} AND proof=${hash(files)}`;
    if (!bound) return yield* changedFiles();
  });
  const recoverTemp = Effect.fnUntraced(function* (id: string, moveId: string, root: string) {
    const [record] = yield* sql<{
      owner: string;
      proof: string;
    }>`SELECT owner,proof FROM project_move_history_claims
      WHERE kind='move-temp' AND identity=${hash([id, moveId])} AND project_id=${id} AND move_id=${moveId}`;
    if (!record) return;
    if (record.owner !== root) return yield* changedFiles();
    const proof = yield* decodeTemp(record.proof);
    yield* io(() => removeTemp(root, config.stateDir, proof));
    yield* sql`DELETE FROM project_move_history_claims WHERE kind='move-temp' AND identity=${hash([id, moveId])}
      AND project_id=${id} AND move_id=${moveId} AND proof=${record.proof}`;
  });
  const checkPartialFiles = Effect.fnUntraced(function* (
    id: string,
    moveId: string,
    root: string,
    current: FileHashes,
    backup?: FileHashes,
  ) {
    const staged = yield* savedPlan(id, moveId, root, false);
    const original = (yield* originalFiles(id, moveId)) ?? backup;
    if (staged) {
      if ((original && hash(original) !== hash(staged.before)) || !matchesPlan(current, staged))
        return yield* changedFiles();
    } else if (!original || hash(current) !== hash(original)) return yield* changedFiles();
  });
  // Interrupted imports can end on an active session or a worktree change. They
  // must never pass ordinary capture. Bind abort only to this fenced prefix.
  const partialDigest = Effect.fn("projectMove.partialDigest")(function* (
    id: string,
    moveId: string,
  ) {
    if ((yield* projectMoveFenceOwner(sql, id)) !== moveId)
      return yield* fail("The Project move fence is missing.");
    const project = yield* projectOf(id);
    const current = yield* currentFiles(project.workspaceRoot);
    yield* checkPartialFiles(id, moveId, project.workspaceRoot, current);
    return hash([id, moveId, yield* inventory(id), project, current]);
  });

  const install = Effect.fn("projectMove.install")(function* (
    id: string,
    moveId: string,
    input: MoveManifest,
    cleanupDigest?: string,
    retainAttachmentProof = false,
    verifyOnly = false,
    restoreModes?: Readonly<Record<string, number>>,
    read?: ReadHistory,
  ) {
    if ((yield* projectMoveFenceOwner(sql, id)) !== moveId)
      return yield* fail("The Project move fence is missing.");
    yield* assertNoManagerPhases(sql, id);
    const bundle = {
      ...(yield* decodeBundle(input)),
      historyDigest: input.historyDigest,
      historyCount: input.historyCount,
    };
    yield* checkManagerForwarding(bundle.agents);
    if (
      !Number.isSafeInteger(bundle.historyCount) ||
      bundle.historyCount < 0 ||
      bundle.attachments.length ||
      bundle.receipts.length ||
      bundle.threads.some((t) => t.events.length)
    )
      return yield* fail("Expected a bounded history manifest.");
    // Reject a corrupt archive before recording any identity or cleanup claims.
    // Later passes recheck the digest and pin every block before applying it.
    const integrity = historyReader(bundle, read);
    while (integrity.more()) yield* integrity.next();
    yield* integrity.verify();
    const stagingDirectory = NodePath.join(
      config.attachmentsDir,
      ".cp-project-move-" + hash([id, moveId]),
    );
    const project = yield* projectOf(id);
    const projectId = project.projectId;
    if (
      bundle.project.assistant?.scope === "global" ||
      bundle.coordinator !== (bundle.project.assistant?.coordinatorThreadId ?? null) ||
      (bundle.coordinator !== null && !bundle.threads.some((t) => t.id === bundle.coordinator)) ||
      (bundle.project.assistant?.schedules?.length && bundle.zone !== timeZone().zone)
    )
      return yield* fail("Incompatible coordinator or schedule time zone.");
    const existing = yield* inventory(id);
    const byId = new Map(existing.map((row) => [row.thread_id, row.seq]));
    const targetIds = new Set(bundle.threads.map((t) => t.id));
    if (targetIds.size !== bundle.threads.length)
      return yield* fail("Duplicate Project thread id.");
    const linked = new Map(bundle.agents.map((record) => [record.threadId, record]));
    if (linked.size !== bundle.agents.length) return yield* fail("Duplicate linked agent id.");
    const agentRecords = bundle.agents.map((record) => ({ ...record, homeProjectId: id }));
    yield* verifyMoveWaits(reach, agentRecords, (yield* reach.self).environmentId, id);
    for (const record of bundle.agents) {
      if (record.waitId != null && record.preservedMoveWaitId !== record.waitId)
        return yield* fail("The transfer must preserve the linked agent hold.");
      if (
        record.homeProjectId !== bundle.project.projectId ||
        (record.manager && record.creatorThreadId !== bundle.coordinator) ||
        !record.placementOrigin?.machineId ||
        !record.placementOrigin.projectId ||
        hasPendingAgentWork(record) ||
        targetIds.has(ThreadId.make(record.threadId)) ||
        (!targetIds.has(ThreadId.make(record.creatorThreadId)) &&
          !isManagedChild(record, linked.get(record.creatorThreadId), bundle.coordinator))
      )
        return yield* fail("A linked agent has an invalid Project or creator association.");
      const collision =
        yield* sql`SELECT 1 FROM projection_threads WHERE thread_id=${record.threadId}`;
      if (collision.length)
        return yield* fail("A linked agent collides with a thread on this machine.");
    }
    const removeThreads = existing
      .map((row) => ThreadId.make(row.thread_id))
      .filter((t) => !targetIds.has(t));
    if (removeThreads.length && !cleanupDigest)
      return yield* fail("The two thread histories diverged.");
    const digest = projectMoveDigest(bundle);
    const key = `${cleanupDigest ? "cp-project-cleanup" : "cp-project-restore"}:${moveId}:${digest}`;
    if (cleanupDigest && (bundle.coordinator || targetIds.size || bundle.agents.length))
      return yield* fail("Cleanup requires the original empty destination.");
    const root = project.workspaceRoot;
    const current = yield* currentFiles(root);
    const prior = yield* savedPlan(id, moveId, root, !!cleanupDigest);
    const intended = fingerprints(bundle, restoreModes, prior?.before ?? current);
    const authorization = hash([digest, cleanupDigest ?? null]);
    if (prior) {
      if (
        prior.authorization !== authorization ||
        hash(prior.after) !== hash(intended) ||
        !matchesPlan(current, prior)
      )
        return yield* changedFiles();
    } else if (cleanupDigest) {
      // A partial stage may contain only the original or intended bytes. A
      // return after activation may include new work, verified by the source.
      const original = yield* originalFiles(id, moveId);
      if (original && hash(original) !== hash(intended)) return yield* changedFiles();
      const partial = hash([id, moveId, existing, project, current]);
      if (cleanupDigest === partial) {
        yield* checkPartialFiles(id, moveId, root, current, intended);
      } else {
        const [bound] = yield* sql<{
          owner: string;
          proof: string;
        }>`SELECT owner,proof FROM project_move_history_claims
          WHERE kind='return-files' AND identity=${hash([id, moveId])} AND project_id=${id} AND move_id=${moveId}`;
        if (
          (original && !bound) ||
          (bound && (bound.owner !== root || bound.proof !== hash(current)))
        )
          return yield* changedFiles();
        const returned = yield* capture(id);
        if (
          cleanupDigest !== projectMoveDigest(returned) ||
          hash(current) !== hash(fingerprints(returned, undefined, current))
        )
          return yield* fail(
            "The destination cleanup manifest differs from the reconciled snapshot.",
          );
      }
    } else {
      const original = yield* originalFiles(id, moveId);
      if (original && hash(current) !== hash(original)) return yield* changedFiles();
    }
    const plan = prior ?? { before: current, after: intended, authorization };
    const dispatch = (
      suffix: string,
      events: readonly HistoricalOrchestrationEvent[],
      remove: ThreadId[] = [],
    ) =>
      withProjectMovePermit(
        id,
        moveId,
        engine.dispatch({
          type: "project.coordinator.restore",
          commandId: CommandId.make(key + ":" + suffix),
          projectId,
          removeThreads: remove,
          events: events.map((e) => encodeHistoricalEvent(e)),
          meta: { ...bundle.project, mark: bundle.project.mark ?? null, projectId },
        }),
      );
    const head = yield* engine.latestSequence;
    const deletedIds = new Set<ThreadId>();
    const replay = Effect.fnUntraced(function* (apply: boolean) {
      // Check each block before applying it, even if a staged file was
      // replaced after the validation pass. Claims expire with the fence.
      const checkedRead =
        read &&
        Effect.fnUntraced(function* (index: number) {
          const text = yield* read(index);
          const identity = hash([id, moveId, digest, index]);
          const proof = sha256Hex(Buffer.from(text));
          if (!apply)
            yield* sql`INSERT INTO project_move_history_claims(kind,identity,owner,proof,project_id,move_id)
          VALUES('archive-block',${identity},${id},${proof},${id},${moveId})
          ON CONFLICT(kind,identity) DO UPDATE SET proof=excluded.proof
          WHERE project_id=excluded.project_id AND move_id=excluded.move_id`;
          else {
            const [verified] = yield* sql`SELECT 1 FROM project_move_history_claims
            WHERE kind='archive-block' AND identity=${identity} AND project_id=${id}
            AND move_id=${moveId} AND proof=${proof}`;
            if (!verified) return yield* fail("A staged history block changed after verification.");
          }
          return text;
        });
      const reader = historyReader(bundle, checkedRead);
      let threadIndex = -1;
      let current: ThreadId | undefined;
      let cursor = 0;
      let worktree: string | null = null;
      let lastDeleted = false;
      let after = "";
      let pageIndex = 0;
      const finish = () => {
        if (
          current &&
          (cursor < (byId.get(current) ?? 0) ||
            lastDeleted !== deletedIds.has(current) ||
            (!lastDeleted && worktree !== null))
        )
          return Effect.fail(fail("The thread history prefix or final state differs."));
        return Effect.void;
      };
      while (reader.more()) {
        const page = yield* reader.page();
        pageIndex++;
        if ("receipts" in page) {
          if (!page.receipts.length || page.receipts.length > 128)
            return yield* fail("Invalid receipt page.");
          const namespace = bundle.project.assistant?.scheduleProjectId ?? bundle.project.projectId;
          for (const r of page.receipts) {
            if (Buffer.compare(Buffer.from(r.commandId), Buffer.from(after)) <= 0)
              return yield* fail("An execution receipt appears twice or out of order.");
            after = r.commandId;
            if (
              r.aggregateKind === "thread"
                ? !targetIds.has(ThreadId.make(r.aggregateId))
                : r.aggregateId !== portableId ||
                  !["cp-schedule-run:", "cp-status:"].some((p) =>
                    r.commandId.startsWith(p + namespace + ":"),
                  )
            )
              return yield* fail("An execution receipt belongs to another Project.");
          }
          if (!apply)
            yield* reserveHistoryIdentities(sql, id, moveId, {
              ...bundle,
              agents: [],
              threads: [],
              receipts: page.receipts,
            });
          else
            yield* sql.withTransaction(
              Effect.gen(function* () {
                for (const r of page.receipts) {
                  const aggregate = r.aggregateKind === "project" ? id : r.aggregateId;
                  yield* sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status,error)
                VALUES(${r.commandId},${r.aggregateKind},${aggregate},${r.acceptedAt},${yield* engine.latestSequence},${r.status},${r.error})
                ON CONFLICT(command_id) DO NOTHING`;
                  const [row] =
                    yield* sql`SELECT 1 FROM orchestration_command_receipts WHERE command_id=${r.commandId}
                AND aggregate_kind=${r.aggregateKind} AND aggregate_id=${aggregate} AND accepted_at=${r.acceptedAt}
                AND status=${r.status} AND error IS ${r.error}`;
                  if (!row) return yield* fail("An execution receipt collides on this machine.");
                  if (cleanupDigest)
                    yield* sql`INSERT OR IGNORE INTO project_move_history_claims(kind,identity,owner,project_id,move_id)
                VALUES('retained-receipt',${r.commandId},${id},${id},${moveId})`;
                }
              }),
            );
          continue;
        }
        const first = page.events[0];
        if (after || !first || page.events.length > 128 || !("threadId" in first.payload))
          return yield* fail("Invalid Project event page.");
        const threadId = first.payload.threadId;
        if (current !== threadId) {
          yield* finish();
          current = threadId;
          if (bundle.threads[++threadIndex]?.id !== threadId || first.type !== "thread.created")
            return yield* fail("A thread creation event is missing.");
          cursor = yield* retiredThrough(sql, threadId);
          worktree = null;
          if (page.deleted) deletedIds.add(threadId);
        } else if (first.type === "thread.created" || page.deleted !== deletedIds.has(threadId))
          return yield* fail("Inconsistent thread history.");
        const pending: HistoricalOrchestrationEvent[] = [];
        let old: readonly HistoricalOrchestrationEvent[] = [];
        let at = 0;
        for (const [offset, event] of page.events.entries()) {
          if (
            event.aggregateKind !== "thread" ||
            event.aggregateId !== threadId ||
            !("threadId" in event.payload) ||
            event.payload.threadId !== threadId ||
            (event.type === "thread.created" &&
              (event !== first || event.payload.projectId !== portableId))
          )
            return yield* fail("Invalid Project thread history.");
          if ("worktreePath" in event.payload && event.payload.worktreePath !== undefined)
            worktree = event.payload.worktreePath;
          lastDeleted = event.type === "thread.deleted";
          if (at === old.length && cursor < (byId.get(threadId) ?? 0)) {
            const rows = yield* readMovePage(
              sql,
              engine,
              threadId,
              cursor,
              head,
              page.events.length - offset,
            );
            if (!rows.length) return yield* fail("The thread history prefix is missing.");
            cursor = rows.at(-1)!.sequence;
            old = rows.map((row) =>
              normalize(
                row.type === "thread.history-restored" ? row.payload.event : row,
                portableId,
              ),
            );
            at = 0;
          }
          if (at < old.length) {
            if (hash(event) !== hash(old[at++]))
              return yield* fail("The thread history prefix differs.");
          } else pending.push(normalize(event, projectId));
          if (!page.deleted)
            for (const file of eventAttachments(event)) {
              const path = yield* io(async () =>
                attachmentPath(config.attachmentsDir, threadId, file),
              );
              yield* importAttachment(stagingDirectory, path, file.sizeBytes, reader.next, !apply);
            }
        }
        if (at !== old.length) return yield* fail("The history page did not consume its prefix.");
        if (!apply)
          yield* reserveHistoryIdentities(sql, id, moveId, {
            ...bundle,
            agents: [],
            threads: [{ id: threadId, events: page.events, projectionDigest: "" }],
          });
        else if (pending.length) yield* dispatch(String(pageIndex), pending);
      }
      yield* finish();
      if (threadIndex + 1 !== bundle.threads.length)
        return yield* fail("Missing Project thread history.");
      yield* reader.verify();
    });
    if (verifyOnly) {
      for (const key of Object.keys(bundle.roles)) {
        const file = rolePath(project.workspaceRoot, key);
        if (key.includes("/")) {
          const parent = yield* io(() =>
            NodeFSP.lstat(NodePath.dirname(file)).catch((e: NodeJS.ErrnoException) => {
              if (e.code === "ENOENT") return null;
              throw e;
            }),
          );
          if (parent && !parent.isDirectory()) return yield* fail("Invalid role directory.");
        }
        yield* io(() => readFile(file));
      }
    }
    const validate = Effect.gen(function* () {
      yield* reserveHistoryIdentities(sql, id, moveId, bundle);
      yield* replay(false);
      yield* remoteStore.replaceForMove(id, moveId, agentRecords, true, [...targetIds]);
    });
    if (verifyOnly)
      return yield* validate.pipe(Effect.tapError(() => releaseReturnIdentities(sql, id, moveId)));
    yield* validate;
    yield* recoverTemp(id, moveId, root);
    // The fence owns this evidence through retries and drops it on release.
    if (!prior)
      yield* sql`INSERT INTO project_move_history_claims(kind,identity,owner,proof,project_id,move_id)
      VALUES('move-files',${hash([id, moveId, !!cleanupDigest])},${root},${canonicalJson(plan)},${id},${moveId})`;
    if (!matchesPlan(yield* currentFiles(root), plan)) return yield* changedFiles();
    yield* replay(true);
    for (let i = 0; i < removeThreads.length; i += 128) {
      const group = removeThreads.slice(i, i + 128);
      yield* dispatch(hash(group), [], group);
    }
    yield* dispatch("meta", []);
    if (cleanupDigest) {
      yield* sql`DELETE FROM project_move_provider_restarts WHERE move_id=${moveId}
        AND thread_id IN (SELECT thread_id FROM projection_threads WHERE project_id=${id})`;
      yield* visitMoveReceipts(sql, id, (rows) =>
        sql.withTransaction(
          Effect.gen(function* () {
            for (const r of rows)
              yield* sql`DELETE FROM orchestration_command_receipts
            WHERE command_id=${r.commandId} AND aggregate_kind=${r.aggregateKind} AND aggregate_id=${r.aggregateId}
            AND NOT EXISTS(SELECT 1 FROM project_move_history_claims WHERE kind='retained-receipt'
              AND identity=${r.commandId} AND project_id=${id} AND move_id=${moveId})`;
          }),
        ),
      );
    }
    for (const thread of bundle.threads) {
      // Never resume a native provider cursor from a prior owner.
      yield* sql`UPDATE provider_session_runtime SET status='stopped', resume_cursor_json=NULL,
        runtime_payload_json=CASE WHEN json_type(runtime_payload_json,'$.importedTranscripts')='array'
          THEN json_object('importedTranscripts',json_extract(runtime_payload_json,'$.importedTranscripts'))
          ELSE NULL END WHERE thread_id=${thread.id}`;
      if (!deletedIds.has(thread.id))
        yield* sql`INSERT INTO project_move_provider_restarts(thread_id,move_id)
          VALUES (${thread.id},${moveId}) ON CONFLICT(thread_id) DO UPDATE SET move_id=excluded.move_id`;
    }
    const expected = yield* currentFiles(root);
    if (!matchesPlan(expected, plan)) return yield* changedFiles();
    if (hash(expected) !== hash(intended)) {
      const proof = yield* io(() => createTemp(root, config.stateDir));
      yield* sql`INSERT INTO project_move_history_claims(kind,identity,owner,proof,project_id,move_id)
      VALUES('move-temp',${hash([id, moveId])},${root},${canonicalJson(proof)},${id},${moveId})`;
      const temp = NodePath.join(proof.dir, "replacement");
      yield* io(async () => {
        for (const key of new Set([...Object.keys(expected), ...Object.keys(bundle.roles)])) {
          if (key === "MEMORY.md") continue;
          const target = rolePath(project.workspaceRoot, key);
          if (key.includes("/")) {
            const dir = NodePath.dirname(target);
            await NodeFSP.mkdir(dir, { recursive: true });
            if (!(await NodeFSP.lstat(dir)).isDirectory())
              throw fail("The Project role directory is not a directory.");
          }
          await replaceFile(
            temp,
            target,
            bundle.roles[key] === undefined ? null : Buffer.from(bundle.roles[key], "base64"),
            expected[key],
            intended[key],
          );
        }
        await replaceFile(
          temp,
          NodePath.join(project.workspaceRoot, "MEMORY.md"),
          bundle.memory === null ? null : Buffer.from(bundle.memory, "base64"),
          expected["MEMORY.md"],
          intended["MEMORY.md"],
        );
      });
      yield* recoverTemp(id, moveId, root);
    }
    yield* verifyLocalFiles(id, moveId);
    yield* remoteStore.replaceForMove(id, moveId, agentRecords, false);
    const actual = yield* capture(id);
    if (projectMoveDigest(actual) !== projectMoveDigest(bundle))
      return yield* Effect.fail(fail("The restored Project failed readback verification."));
    if (restoreModes) {
      const actualModes = yield* fileModes(id, bundle);
      for (const [name, mode] of Object.entries(actualModes)) {
        if (restoreModes[name] !== undefined && restoreModes[name] !== mode)
          return yield* fail("The restored Project file permissions failed verification.");
      }
    }
    if (!retainAttachmentProof) {
      yield* io(() => finishAttachments(stagingDirectory, cleanupDigest !== undefined));
    }
  });
  const verifyReturn = (id: string, moveId: string, bundle: MoveManifest, read?: ReadHistory) =>
    install(id, moveId, bundle, undefined, false, true, undefined, read);
  return {
    capture: (id: string, emit?: EmitHistory) => capture(id, emit),
    captureFrozenSource: (id: string, moveId: string) => capture(id, undefined, moveId),
    partialDigest,
    verifyLocalFiles,
    bindReturnFiles,
    install,
    verifyReturn,
    fileModes,
    recover: (
      id: string,
      moveId: string,
      bundle: MoveManifest,
      restoreModes: Readonly<Record<string, number>> | undefined,
      cleanupDigest?: string,
      read?: ReadHistory,
    ) => install(id, moveId, bundle, cleanupDigest, false, false, restoreModes, read),
    releaseReturnIdentities: (id: string, moveId: string) =>
      releaseReturnIdentities(sql, id, moveId),
    digest: projectMoveDigest,
  };
});
