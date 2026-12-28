// @effect-diagnostics nodeBuiltinImport:off
// The standalone launcher must still work when the server cannot load.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { digest, trustedServiceReader } from "./serviceReader.ts";
import { isWaitingResult } from "./waitingResult.ts";
import type { PendingServiceUpdate } from "./cloud/serviceProtocol.ts";

const blocked = (reason: string) =>
  new Error(`Service rollback blocked: ${reason}. Retain both copies for reconciliation.`);

export const registryPath = (dbPath: string) =>
  NodePath.join(NodePath.dirname(dbPath), "remote-agents.json");

async function registry(file: string) {
  try {
    return await NodeFSP.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// Keep the seal outside the replaceable pair and bind it to this update and home.
export async function pairSeal(
  directory: string,
  update: PendingServiceUpdate,
  database = NodePath.join(directory, "database"),
) {
  const agents = await registry(NodePath.join(directory, "remote-agents.json"));
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        update.id,
        update.dbPath,
        update.fromVersion,
        update.targetVersion,
        await digest(database),
        agents,
      ]),
    )
    .digest("hex");
}

const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const nullableText = (v: unknown) => v === null || text(v);
const optionalBool = (v: unknown) => v === undefined || typeof v === "boolean";

// The standalone launcher cannot import the server's Effect schema.
function hasTextFields(value: unknown, ...fields: string[]): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    fields.every((key) => key in value && text(Reflect.get(value, key)))
  );
}

function validPlacement(agent: Record<string, unknown>) {
  const { estimate, placementOrigin, creatorPlacement, abandonedHolds } = agent;
  if (placementOrigin !== undefined && !hasTextFields(placementOrigin, "machineId", "projectId"))
    return false;
  if (
    creatorPlacement !== undefined &&
    !hasTextFields(creatorPlacement, "machineId", "peerProjectId", "peerCreatedAt", "createdAt")
  )
    return false;
  if (
    estimate !== undefined &&
    (!hasTextFields(estimate, "workload") ||
      !text(estimate.workload) ||
      estimate.workload.length > 256 ||
      ![estimate.bytes, estimate.millicores].every(
        (v) => typeof v === "number" && Number.isSafeInteger(v) && v > 0,
      ))
  )
    return false;
  if (
    abandonedHolds !== undefined &&
    (!Array.isArray(abandonedHolds) ||
      !abandonedHolds.every((v) => hasTextFields(v, "destinationId", "projectId", "waitId", "key")))
  )
    return false;
  if (agent.workspaceRoot !== undefined && !nullableText(agent.workspaceRoot)) return false;
  if (
    ![agent.workspacePosition, agent.workspaceCheckpoint, agent.resumeCheckpoint].every(
      (v) =>
        v == null ||
        (hasTextFields(v, "root", "branch", "commit") &&
          (v.digest === undefined || text(v.digest))),
    )
  )
    return false;
  return [
    agent.peerCreatedAt,
    agent.workspaceObservedFor,
    agent.handoffHomeMachine,
    agent.notifiedCoordinatorId,
    agent.notifiedWaitId,
    agent.lastRecoveredWaitId,
    agent.lastResumedWaitId,
  ].every((v) => v === undefined || text(v));
}

function checkRegistry(raw: string | null) {
  if (raw === null) return false;
  let protectedResults = false;
  const value: unknown = JSON.parse(raw);
  if (
    !value ||
    typeof value !== "object" ||
    !("version" in value) ||
    value.version !== 1 ||
    !("agents" in value) ||
    !Array.isArray(value.agents)
  )
    throw blocked("invalid placement registry");
  const seen = new Set<string>();
  for (const agent of value.agents) {
    if (
      !agent ||
      !text(agent.threadId) ||
      !validPlacement(agent) ||
      ![
        agent.machineId,
        agent.machineLabel,
        agent.peerProjectId,
        agent.homeProjectId,
        agent.title,
        agent.creatorThreadId,
        agent.createdAt,
      ].every(text) ||
      !["approval-required", "auto-accept-edits", "auto", "full-access"].includes(
        agent.runtimeMode,
      ) ||
      !["idle", "completed", "failed"].includes(agent.lastPhase) ||
      !nullableText(agent.lastActivityAt) ||
      !nullableText(agent.endedAt) ||
      ![agent.manager, agent.createAttempted, agent.firstMessageAccepted].every(optionalBool) ||
      agent.waitId != null ||
      agent.preservedMoveWaitId !== undefined ||
      agent.unreachableSince !== undefined ||
      agent.handoffContext != null ||
      (agent.peerReceipts !== undefined &&
        (!Array.isArray(agent.peerReceipts) ||
          agent.peerReceipts.some(
            (r: Record<string, unknown>) =>
              !r ||
              !text(r.messageId) ||
              !text(r.senderThreadId) ||
              typeof r.text !== "string" ||
              (r.refusal !== undefined && typeof r.refusal !== "string") ||
              (r.refusalWindowClosed !== undefined && r.refusalWindowClosed !== true),
          ))) ||
      seen.has(agent.threadId) ||
      !["open", "settled", "lost"].includes(agent.state) ||
      agent.inFlight !== null ||
      agent.handoff != null ||
      agent.stoppingAt != null ||
      !Array.isArray(agent.queuedSends) ||
      !agent.queuedSends.every(
        (send: Record<string, unknown> | null) =>
          send &&
          isWaitingResult(agent.threadId, send, agent.state) &&
          hasTextFields(send, "text", "replyTo", "queuedAt"),
      ) ||
      (agent.resultReceipts !== undefined &&
        (!Array.isArray(agent.resultReceipts) ||
          agent.resultReceipts.some((id: unknown) => !text(id)) ||
          new Set(agent.resultReceipts).size !== agent.resultReceipts.length))
    ) {
      throw blocked("unresolved or invalid placement");
    }
    const placements: unknown = agent.resultPlacements;
    if (
      (agent.archiveConfirmed !== undefined && agent.archiveConfirmed !== true) ||
      (placements !== undefined &&
        (!placements ||
          typeof placements !== "object" ||
          Array.isArray(placements) ||
          !Object.entries(placements).every(
            ([key, source]) =>
              text(key) &&
              hasTextFields(
                source,
                "threadId",
                "machineId",
                "peerProjectId",
                "createdAt",
                "peerCreatedAt",
              ),
          )))
    )
      throw blocked("invalid result placement");
    // Settling does not retire deduplication or archive evidence.
    protectedResults ||=
      agent.queuedSends.some((send: { handover?: unknown }) => send.handover !== undefined) ||
      agent.resultReceipts !== undefined ||
      placements !== undefined ||
      agent.archiveConfirmed !== undefined;
    seen.add(agent.threadId);
  }
  return protectedResults;
}

/**
 * The linked agents in the database, as the text of a registry file, or null while the file is in
 * charge. A trial that only imported this very file changed nothing, so the file still counts.
 */
function agentRows(db: NodeSqlite.DatabaseSync, file: string | null) {
  if (
    !db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='linked_agent_store'")
      .get()
  )
    return null;
  const store = db.prepare("SELECT * FROM linked_agent_store WHERE id=1").get();
  if (store?.active !== 1) return null;
  if (
    store.copy_kind === "complete" &&
    store.copy_revision === store.revision &&
    store.copy_hash === store.imported_hash &&
    store.imported_hash ===
      (file === null ? null : NodeCrypto.createHash("sha256").update(file).digest("hex"))
  )
    return null;
  if (store.unreadable !== "[]") throw blocked("unreadable linked agents");
  const results = db.prepare(
    "SELECT result_id,assignment,placement FROM linked_agent_results WHERE thread_id=? ORDER BY position",
  );
  const agents = db
    .prepare(
      "SELECT thread_id,record FROM linked_agents WHERE removed_at IS NULL ORDER BY position",
    )
    .all()
    .map((row) => {
      const agent = JSON.parse(String(row.record)) as Record<string, unknown>;
      const received = results.all(row.thread_id!);
      if (received.length === 0) return agent;
      const column = (name: "assignment" | "placement") => {
        const entries = received.flatMap((result) =>
          result[name] === null
            ? []
            : [[String(result.result_id), JSON.parse(String(result[name])) as unknown] as const],
        );
        return entries.length === 0 ? undefined : Object.fromEntries(entries);
      };
      const [assignments, placements] = [column("assignment"), column("placement")];
      return {
        ...agent,
        resultReceipts: received.map((result) => result.result_id),
        ...(assignments ? { resultAssignments: assignments } : {}),
        ...(placements ? { resultPlacements: placements } : {}),
      };
    });
  return JSON.stringify({ version: 1, agents });
}

// Compare all receipts, including changed payloads under an existing command ID.
// Iterate instead of loading the command history into launcher memory.
function evidence(file: string, registryText: string | null, locked?: NodeSqlite.DatabaseSync) {
  const db = locked ?? new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    const has = (table: string) =>
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
    if (!has("orchestration_command_receipts")) throw blocked("missing command ledger");
    if (
      has("manager_phase_claims") &&
      // Successful claims stay open in the delivery ledger. Only a native
      // adoption of this exact ordinal and route resolves one for rollback.
      db
        .prepare(`SELECT 1 FROM manager_phase_claims c
        WHERE c.not_delivered IS NULL AND NOT EXISTS (
          SELECT 1 FROM manager_phases p
          JOIN orchestration_command_receipts r ON r.command_id=p.request_id
            AND r.status='accepted' AND r.aggregate_kind='thread' AND r.aggregate_id=c.target_id
            AND r.result_sequence=p.attempt_sequence
          JOIN orchestration_events a ON a.sequence=p.attempt_sequence
            AND a.aggregate_kind='thread' AND a.stream_id=c.target_id
            AND a.event_type='thread.turn-start-requested' AND a.command_id=p.request_id
            AND json_extract(a.payload_json,'$.threadId')=c.target_id
            AND json_extract(a.payload_json,'$.messageId')=p.request_id
            AND json_extract(a.metadata_json,'$.historyImport') IS NULL
          LEFT JOIN orchestration_events e ON e.sequence=p.adopted_sequence
            AND e.aggregate_kind='thread' AND e.stream_id=c.target_id AND e.event_type='thread.session-set'
            AND json_extract(e.payload_json,'$.threadId')=c.target_id
            AND json_extract(e.payload_json,'$.session.status')='running'
            AND json_extract(e.payload_json,'$.session.activeTurnId')=p.adopted_turn_id
            AND json_extract(e.payload_json,'$.session.updatedAt')=p.adopted_at
            AND json_extract(e.metadata_json,'$.delivery')=p.adopted_delivery
            AND json_extract(e.metadata_json,'$.historyImport') IS NULL
          WHERE p.request_id=c.request_id AND p.attempt=c.attempt AND p.accepted=1
            AND p.project_id=c.project_id AND p.assignment_id=c.assignment_id AND p.phase_id=c.phase_id
            AND p.request_id='cp-manager-phase:' || json_array(p.project_id,p.assignment_id,p.phase_id)
            AND c.attempt=(SELECT count(*) FROM manager_phase_claims h WHERE h.request_id=c.request_id)
            AND NOT EXISTS (SELECT 1 FROM manager_phase_claims h WHERE h.request_id=c.request_id
              AND (h.attempt>c.attempt OR h.project_id<>c.project_id OR h.assignment_id<>c.assignment_id
                OR h.phase_id<>c.phase_id OR h.manager_id<>c.manager_id OR h.decision_id<>c.decision_id
                OR h.destination_id<>c.destination_id OR h.target_id<>c.target_id))
            AND p.manager_id=c.manager_id AND p.destination_id=c.destination_id
            AND p.decision_id=c.decision_id AND COALESCE(p.next_worker_id,p.manager_id)=c.target_id
            AND p.hold IS NULL AND p.stopped IS NULL AND p.source_json IS NOT NULL
            AND p.attempt_sequence>p.approved_sequence
            AND (SELECT count(*) FROM projection_turns t WHERE t.thread_id=c.target_id
              AND t.pending_message_id=c.request_id)=1
            AND (
              (p.next_worker_id IS NOT NULL AND e.sequence>p.attempt_sequence
                AND length(trim(p.adopted_turn_id))>0 AND length(trim(p.adopted_at))>0
                AND p.adopted_delivery IN ('original','delayed','stale','replay')
                AND EXISTS (SELECT 1 FROM projection_turns t WHERE t.thread_id=c.target_id
                  AND t.pending_message_id=c.request_id AND t.turn_id=p.adopted_turn_id))
              OR
              -- Only worker requests populate adopted_*. Manager adoption is
              -- projected against the coordinator's request, with failure taking precedence.
              (p.next_worker_id IS NULL AND p.adopted_sequence IS NULL AND p.adopted_turn_id IS NULL
                AND p.adopted_at IS NULL AND p.adopted_delivery IS NULL
                AND p.manager_id<>p.coordinator_id AND json_array_length(p.results_json)>0
                AND json_extract(p.source_json,'$.kind')='agent'
                AND json_extract(p.source_json,'$.replyPath[#-1]')=p.coordinator_id
                AND json_extract(p.source_json,'$.threadId')=p.coordinator_id
                AND json_extract(p.source_json,'$.replyTo')=p.coordinator_id
                AND NOT EXISTS (SELECT 1 FROM projection_thread_activities f
                  WHERE f.thread_id=c.target_id AND f.kind='provider.turn.start.failed'
                    AND json_extract(f.payload_json,'$.requestId')=c.request_id)
                AND EXISTS (SELECT 1 FROM projection_turns t
                  WHERE t.thread_id=c.target_id AND t.pending_message_id=c.request_id
                    AND t.state='completed' AND length(trim(t.turn_id))>0
                    AND EXISTS (SELECT 1 FROM orchestration_events s
                      WHERE s.sequence>p.attempt_sequence AND s.aggregate_kind='thread'
                        AND s.stream_id=t.thread_id AND s.event_type='thread.session-set'
                        AND json_extract(s.payload_json,'$.threadId')=t.thread_id
                        AND json_extract(s.payload_json,'$.session.status')='running'
                        AND json_extract(s.payload_json,'$.session.activeTurnId')=t.turn_id
                        AND json_extract(s.metadata_json,'$.historyImport') IS NULL
                        AND NOT EXISTS (SELECT 1 FROM orchestration_events other
                          WHERE other.aggregate_kind='thread' AND other.stream_id=t.thread_id
                            AND other.event_type='thread.turn-start-requested'
                            AND other.sequence>p.attempt_sequence AND other.sequence<s.sequence))))
            )
        ) LIMIT 1`)
        .get()
    )
      throw blocked("unresolved phase claim");
    if (
      has("manager_phases") &&
      db
        .prepare(
          has("manager_phase_claims")
            ? `SELECT 1 FROM manager_phases p WHERE accepted=1 AND (
                (next_worker_id IS NOT NULL AND adopted_at IS NULL)
                OR (next_worker_id IS NULL AND NOT EXISTS (
                SELECT 1 FROM manager_phase_claims c WHERE c.request_id=p.request_id AND c.not_delivered IS NULL
              ))) LIMIT 1`
            : "SELECT 1 FROM manager_phases WHERE accepted=1 AND adopted_at IS NULL LIMIT 1",
        )
        .get()
    )
      throw blocked("unresolved phase acceptance");
    const hash = NodeCrypto.createHash("sha256");
    let protectedState = false;
    const include = (table: string, query: string, sensitive = false) => {
      if (!has(table)) return;
      const statement = db.prepare(query);
      statement.setReadBigInts(true);
      for (const row of statement.iterate()) {
        if (sensitive || ("deliveryType" in row && row.deliveryType !== null)) {
          protectedState = true;
          if (
            "delivery" in row &&
            row.delivery !== "uncertain" &&
            row.delivery !== "registry-deferred"
          )
            throw blocked("unknown resultDelivery");
        }
        hash
          .update(table)
          .update(
            JSON.stringify(row, (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
          );
      }
    };
    include(
      "orchestration_command_receipts",
      "SELECT command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status,error FROM orchestration_command_receipts ORDER BY command_id",
    );
    include("manager_phases", "SELECT * FROM manager_phases ORDER BY request_id");
    if (has("manager_phase_claims"))
      include(
        "projection_turns",
        `SELECT p.request_id,t.thread_id,t.turn_id FROM manager_phases p
        JOIN projection_turns t ON t.thread_id=p.manager_id AND t.pending_message_id=p.request_id
        WHERE p.next_worker_id IS NULL AND p.accepted=1 ORDER BY p.request_id`,
      );
    include(
      "manager_phase_claims",
      "SELECT * FROM manager_phase_claims ORDER BY request_id, attempt",
    );

    include(
      "orchestration_events",
      "SELECT sequence FROM orchestration_events ORDER BY sequence DESC LIMIT 1",
    );
    if (has("agent_phase_admission")) {
      // Even an empty ledger differs from a missing one. A null inspection
      // invalidates the previous observation and must survive recovery.
      hash.update("agent_phase_admission:present");
      include(
        "agent_phase_admission",
        `SELECT request_id,scope_json,attempt,sequence,observation_id,inspection_json
         FROM agent_phase_admission ORDER BY request_id COLLATE BINARY`,
        true,
      );
    }
    include(
      "projection_thread_activities",
      `SELECT thread_id,payload_json,json_type(payload_json,'$.resultDelivery') AS deliveryType,
         json_extract(payload_json,'$.resultDelivery') AS delivery
       FROM projection_thread_activities
       WHERE kind='provider.turn.start.failed'
       ORDER BY thread_id,payload_json`,
    );
    // Match agentPushes retry boundaries even when the sequence watermark is unchanged.
    // Older snapshots may omit routing columns. Only marked failures require a trusted reader.
    const columns = (table: string) =>
      new Set(
        db
          .prepare(`PRAGMA table_xinfo(${table})`)
          .all()
          .map((column) => String(column.name)),
      );
    const eventColumns = columns("orchestration_events");
    const route = ["aggregate_kind", "stream_id", "command_id"]
      .filter((name) => eventColumns.has(name))
      .map((name) => `${name},`)
      .join("");
    include(
      "orchestration_events",
      `SELECT sequence,${route}event_type,payload_json,
         CASE WHEN event_type='thread.activity-appended'
           THEN json_type(payload_json,'$.activity.payload.resultDelivery') END AS deliveryType,
         json_extract(payload_json,'$.activity.payload.resultDelivery') AS delivery
       FROM orchestration_events
       WHERE event_type IN ('thread.session-stop-requested','thread.turn-interrupt-requested','thread.settled')
          OR (event_type='thread.activity-appended'
              AND json_extract(payload_json,'$.activity.kind')='provider.turn.start.failed')
       ORDER BY sequence`,
    );
    // The launcher cannot import the server. Keep this aligned with isDelivery,
    // resultMayWake and startNextDelivery, including FIFO order and recipient idleness.
    const messages = columns("projection_thread_messages");
    const turns = columns("projection_turns");
    const threads = columns("projection_threads");
    const fields = (available: ReadonlySet<string>, names: string[]) =>
      names
        .filter((name) => available.has(name))
        .map((name) => `,${name}`)
        .join("");
    const delivery = `(message_id GLOB 'cp-push:*' OR message_id GLOB 'cp-send:*'
      OR message_id GLOB 'cp-schedule:*' OR message_id GLOB 'cp-status:*')`;
    const recipients = `SELECT thread_id FROM projection_thread_messages WHERE ${delivery}`;
    const routed = messages.has("message_id") && messages.has("thread_id");
    const linkedTurns = turns.has("thread_id") && turns.has("pending_message_id");
    const pending =
      linkedTurns && turns.has("state") && turns.has("turn_id") && routed
        ? `(state='pending' AND turn_id IS NULL AND pending_message_id IS NOT NULL
          AND thread_id IN (${recipients}))`
        : "";
    if (linkedTurns) {
      include(
        "projection_turns",
        `SELECT thread_id,pending_message_id${fields(turns, ["turn_id", "state", "requested_at", "checkpoint_turn_count"])}
         FROM projection_turns WHERE pending_message_id GLOB 'cp-push:*' ${pending ? `OR ${pending}` : ""}
         ORDER BY thread_id,pending_message_id,rowid`,
      );
    }
    if (routed) {
      include(
        "projection_thread_messages",
        `SELECT rowid,thread_id,message_id${fields(messages, ["role", "source_json", "text"])}
         FROM projection_thread_messages WHERE ${delivery} ORDER BY rowid`,
      );
      // The original request can have an arbitrary id and a different owner
      // from the recipient. Never split the worker or request id on colons.
      if (messages.has("source_json")) {
        include(
          "projection_thread_messages",
          `SELECT m.message_id,r.thread_id,r.message_id AS request_id,json_extract(r.source_json,'$.replyTo') AS owner
           FROM projection_thread_messages m JOIN projection_thread_messages r
             ON r.thread_id=json_extract(m.source_json,'$.threadId')
            AND r.message_id=substr(m.message_id,length('cp-push:')+length(json_extract(m.source_json,'$.threadId'))+2)
            AND m.message_id='cp-push:' || r.thread_id || ':' || r.message_id
           WHERE m.message_id GLOB 'cp-push:*' ORDER BY m.message_id`,
        );
        if (pending)
          include(
            "projection_thread_messages",
            `SELECT thread_id,message_id,source_json${fields(messages, ["role"])}
           FROM projection_thread_messages WHERE (thread_id,message_id) IN
             (SELECT thread_id,pending_message_id FROM projection_turns WHERE ${pending})
           ORDER BY thread_id,message_id`,
          );
      }
      if (threads.has("thread_id")) {
        include(
          "projection_threads",
          `SELECT thread_id${fields(threads, ["project_id", "deleted_at", "archived_at", "runtime_mode", "interaction_mode"])}
           FROM projection_threads WHERE thread_id IN (${recipients}) ORDER BY thread_id`,
        );
      }
      // obsoleteRequest can discard a send ahead of a result in the same FIFO.
      // Its authority depends on the sender, recipient and any handed-off worker.
      const sendRoutes = `WITH sends AS (
          SELECT thread_id,${messages.has("source_json") ? "source_json" : "NULL AS source_json"}
          FROM projection_thread_messages m WHERE message_id GLOB 'cp-send:*'
            AND EXISTS (SELECT 1 FROM orchestration_command_receipts
              WHERE command_id=m.message_id AND status='accepted')
            AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts
              WHERE command_id='cp-start:' || m.message_id)
        )
        SELECT thread_id FROM sends
        UNION SELECT json_extract(source_json,'$.threadId') FROM sends
        UNION SELECT json_extract(source_json,'$.handoffWorkerId') FROM sends`;
      if (threads.has("thread_id"))
        include(
          "projection_threads",
          `SELECT thread_id${fields(threads, ["project_id", "deleted_at", "archived_at", "pinned_at", "settled_at"])}
           FROM projection_threads WHERE thread_id IN (${sendRoutes}) ORDER BY thread_id`,
        );
      // Match agentLineage.creatorOf, including the latest restored creation.
      if (eventColumns.has("aggregate_kind") && eventColumns.has("stream_id"))
        include(
          "orchestration_events",
          `SELECT route.thread_id, (
             SELECT CASE WHEN event_type='thread.history-restored'
               THEN json_extract(payload_json,'$.event.payload.createdByThreadId')
               ELSE json_extract(payload_json,'$.createdByThreadId') END
             FROM orchestration_events
             WHERE aggregate_kind='thread' AND stream_id=route.thread_id
               AND (event_type='thread.created' OR (event_type='thread.history-restored'
                 AND json_extract(payload_json,'$.event.type')='thread.created'))
             ORDER BY sequence DESC LIMIT 1
           ) AS creator FROM (${sendRoutes}) route
           WHERE route.thread_id IS NOT NULL ORDER BY route.thread_id`,
        );
      const sessions = columns("projection_thread_sessions");
      if (sessions.has("thread_id"))
        include(
          "projection_thread_sessions",
          `SELECT thread_id${fields(sessions, ["status", "active_turn_id"])}
         FROM projection_thread_sessions WHERE thread_id IN (${recipients}) ORDER BY thread_id`,
        );
      const projects = columns("projection_projects");
      if (projects.has("project_id") && threads.has("thread_id") && threads.has("project_id"))
        include(
          "projection_projects",
          `SELECT project_id${fields(projects, ["deleted_at"])}
           ${
             projects.has("assistant_json")
               ? `,json_extract(assistant_json,'$.archivedAt') AS archived_at,
             json_extract(assistant_json,'$.coordinatorThreadId') AS coordinator,
             json_extract(assistant_json,'$.scope') AS scope`
               : ""
           }
         FROM projection_projects WHERE project_id IN
           (SELECT project_id FROM projection_threads WHERE thread_id IN (${recipients}))
         ORDER BY project_id`,
        );
    }
    return {
      digest: hash.digest("hex"),
      protectedState,
      agents: agentRows(db, registryText),
    };
  } finally {
    if (!locked) db.close();
  }
}

// Pin the stopped trial's independent evidence before the first replacement.
// A later retry cannot authorize rollback by losing both newer acknowledgments.
function fingerprint(
  id: string,
  file: string,
  agents: string | null,
  locked?: NodeSqlite.DatabaseSync,
) {
  const state = evidence(file, agents, locked);
  const protectedResults = checkRegistry(state.agents ?? agents);
  return {
    protectedState: protectedResults || state.protectedState,
    digest: NodeCrypto.createHash("sha256")
      .update(JSON.stringify([id, state.digest, agents, ...(state.agents ? [state.agents] : [])]))
      .digest("hex"),
  };
}

export async function retainedEvidence(update: PendingServiceUpdate) {
  return fingerprint(update.id, update.dbPath, await registry(registryPath(update.dbPath))).digest;
}

export async function verifyRollback(
  directory: string,
  update: PendingServiceUpdate,
  snapshot = NodePath.join(directory, "database"),
  witness?: string,
  locked?: NodeSqlite.DatabaseSync,
  reader: "trial" | "previous" = "previous",
) {
  for (const suffix of ["-wal", "-journal"]) {
    const sidecar = NodeFS.statSync(snapshot + suffix, { throwIfNoEntry: false });
    if (sidecar?.size) throw blocked("unexpected snapshot sidecar");
  }
  const seal = await NodeFSP.readFile(directory + ".seal", "utf8");
  if (seal !== (await pairSeal(directory, update, snapshot)))
    throw blocked("snapshot pair changed");
  const retained = await registry(registryPath(update.dbPath));
  if (retained !== (await registry(NodePath.join(directory, "remote-agents.json"))))
    throw blocked("placement registry changed");
  const current = fingerprint(update.id, update.dbPath, retained, locked);
  if (witness !== undefined && current.digest !== witness)
    throw blocked("retained evidence changed or missing");
  const original = fingerprint(update.id, snapshot, retained);
  if (current.digest !== original.digest) throw blocked("dispatch evidence changed");
  if (current.protectedState) {
    const version = reader === "trial" ? update.targetVersion : update.fromVersion;
    if (!(await trustedServiceReader(NodePath.resolve(directory, "../../.."), version)))
      throw blocked("unverified result delivery, registry or phase admission reader");
  }
}
