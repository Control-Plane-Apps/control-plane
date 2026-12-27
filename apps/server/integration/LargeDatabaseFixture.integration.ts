// @effect-diagnostics nodeBuiltinImport:off - writes fixture databases directly, outside any server.
// @effect-diagnostics preferSchemaOverJson:off - encodes synthetic payloads in bulk.
/**
 * Deterministic synthetic databases as large as a long-lived install.
 *
 * The schema comes from the real migrations. Rows are written directly, because replaying
 * hundreds of thousands of events through the engine would take hours. All text is made of
 * random syllables. Threads are merged in time order, so one thread's rows are spread across
 * the file the way a busy server spreads them.
 *
 * Bump FIXTURE_VERSION whenever the rows change, so stale files are generated again.
 */
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";

import {
  AGENT_FIRST_MESSAGE_PREFIX,
  AGENT_SEND_MESSAGE_PREFIX,
  agentDeliveryRetryId,
  agentDeliveryStartId,
  agentPushId,
  agentSendId,
  agentStopId,
} from "../src/orchestration/agentProtocol.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "../src/orchestration/Layers/ProjectionPipeline.ts";
import { ATTACHMENT_CLEANUP_PROJECTOR_NAME } from "../src/persistence/DatabaseRetentionState.ts";
import { runMigrations } from "../src/persistence/Migrations.ts";

const FIXTURE_VERSION = 5;

/** The fixture's present. Every row is older, and the check runs its clock from here. */
export const FIXTURE_NOW_MS = Date.parse("2026-12-20T12:00:00.000Z");

const SECOND = 1_000;
const HOUR = 3_600 * SECOND;
const DAY = 24 * HOUR;
const HISTORY_DAYS = 9;

export interface FixtureShape {
  /** Events in the one very long coordinator thread. */
  readonly longThreadEvents: number;
  /** Average bytes of event JSON in that thread. */
  readonly longThreadEventBytes: number;
  readonly otherThreads: number;
  readonly otherEvents: number;
  readonly otherEventBytes: number;
  readonly projects: number;
  /** Days of history, 9 unless given. Retention keeps five. */
  readonly historyDays?: number;
  /** Gives the first Projects most of the coordinator events, so several threads are long. */
  readonly unevenCoordinators?: boolean;
  /**
   * Adds standing managers. Most workers belong to one, and every request to a worker is an
   * assignment with its receipts in the thread that made it.
   */
  readonly managedWork?: boolean;
}

export const FIXTURE_SHAPES = {
  small: {
    longThreadEvents: 2_000,
    longThreadEventBytes: 700,
    otherThreads: 60,
    otherEvents: 4_000,
    otherEventBytes: 500,
    projects: 4,
    managedWork: true,
  },
  // Nick's Mac Mini: 1.7 GB, one thread with 197,000 events and 468 MB of event JSON.
  mini: {
    longThreadEvents: 197_000,
    longThreadEventBytes: 2_376,
    otherThreads: 420,
    otherEvents: 96_000,
    otherEventBytes: 1_300,
    projects: 6,
  },
  // Office-1: 3.6 GB. Only its size is known, so it is the same long thread with more around it.
  "office-1": {
    longThreadEvents: 197_000,
    longThreadEventBytes: 2_376,
    otherThreads: 1_000,
    otherEvents: 555_000,
    otherEventBytes: 1_300,
    projects: 8,
  },
  // The coordinator machine the speed targets are set for: many Projects and threads, and little
  // that retention still has to delete. instant-feel-bench.ts runs a real server on it.
  coordinator: {
    longThreadEvents: 210_000,
    longThreadEventBytes: 850,
    otherThreads: 800,
    otherEvents: 430_000,
    otherEventBytes: 460,
    projects: 40,
    historyDays: 5,
    unevenCoordinators: true,
    managedWork: true,
  },
} as const satisfies Record<string, FixtureShape>;

export type FixtureSize = keyof typeof FIXTURE_SHAPES;

export const FAILED_DELIVERIES = 41;
export const RETRIED_DELIVERIES = 18;

/** One delivery state per thread, each with the answer the delivery queries owe it. */
export const DELIVERY_CASES = {
  held: "listed",
  handled: "listed",
  "failed-once": "listed",
  "registry-deferred": "listed",
  "managed-v2": "listed",
  "stop-after-failure": "listed",
  healthy: "not-listed",
  retried: "not-listed",
  uncertain: "not-listed",
  "stop-before-failure": "not-listed",
  "registry-deferred-stopped": "not-listed",
  "managed-v2-settled": "not-listed",
  "settled-after-append": "not-listed",
  "request-stopped": "not-listed",
} as const;
export type DeliveryCase = keyof typeof DELIVERY_CASES;

export interface FixtureManifest {
  readonly version: number;
  readonly size: string;
  readonly shape: FixtureShape;
  readonly seed: number;
  readonly longThreadId: string;
  readonly longProjectId: string;
  readonly caseProjectId: string;
  readonly projectIds: ReadonlyArray<string>;
  /** Standing managers. Empty unless the shape has managed work. */
  readonly managerIds: ReadonlyArray<string>;
  /** Workers settled before their last assignment was verified, one in most Projects. */
  readonly unverifiedIds: ReadonlyArray<string>;
  readonly cases: ReadonlyArray<{
    readonly name: DeliveryCase;
    readonly threadId: string;
    readonly messageId: string;
  }>;
  /** The one request whose finished result was never appended. */
  readonly owed: { readonly threadId: string; readonly requestId: string };
  readonly counts: Readonly<Record<string, number>>;
}

export interface Random {
  readonly next: () => number;
  readonly int: (min: number, max: number) => number;
  readonly uuid: () => string;
  /** Heavy-tailed, with the given mean. */
  readonly size: (mean: number) => number;
}

const SIZE_SPREAD = 1.1;

export function makeRandom(seed: number): Random {
  let state = seed >>> 0;
  // mulberry32
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const hex = () =>
    Math.floor(next() * 0x1_0000_0000)
      .toString(16)
      .padStart(8, "0");
  return {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    uuid: () => {
      const s = hex() + hex() + hex() + hex();
      return `${s.slice(0, 8)}-${s.slice(8, 12)}-4${s.slice(13, 16)}-a${s.slice(17, 20)}-${s.slice(20)}`;
    },
    size: (mean) => {
      const normal =
        Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next()) * SIZE_SPREAD;
      const value = mean * Math.exp(normal - SIZE_SPREAD ** 2 / 2);
      return Math.min(120_000, Math.max(16, Math.round(value)));
    },
  };
}

/** Text of random syllables with a line break about every 80 characters, like tool output. */
function makeText(random: Random) {
  const syllables = ["ba", "do", "ki", "lu", "me", "no", "pra", "ri", "sta", "ve", "xo", "zu"];
  let pool = "";
  let line = 0;
  while (pool.length < 1_000_000) {
    let word = "";
    for (let i = random.int(1, 4); i > 0; i -= 1) word += syllables[random.int(0, 11)];
    line += word.length + 1;
    pool += word + (line > 80 ? "\n" : " ");
    if (line > 80) line = 0;
  }
  return (source: Random, length: number) => {
    const start = source.int(0, pool.length - length - 1);
    return pool.slice(start, start + length);
  };
}

type TurnFate =
  | { readonly kind: "completed" }
  /** One of the long thread's failed starts. */
  | { readonly kind: "failed"; readonly retried: boolean }
  | { readonly kind: "case"; readonly name: DeliveryCase }
  | { readonly kind: "receipt"; readonly receipt: AssignmentReceipt }
  | { readonly kind: "boundary"; readonly type: string; readonly commandId: string };

/** One line of an assignment's history, kept in the thread that assigned it. */
export interface AssignmentReceipt {
  readonly managerId: string;
  readonly target: string;
  readonly assignmentId: string;
  readonly requestId: string;
  readonly scopeVersion: number;
  readonly revision: number;
  readonly state: "accepted" | "working" | "verified";
  readonly evidence: string;
}

/** Receipts say what was done and checked, so most are a paragraph long. */
export const receiptEvidence = (random: Random) =>
  "Synthetic evidence of where this request stands. "
    .repeat(21)
    .slice(0, random.int(100, 1_000))
    .trim();

/** The activity of a receipt, under the ID the server looks it up by. */
export const receiptActivity = (receipt: AssignmentReceipt) => {
  const { managerId, target, requestId, scopeVersion, revision, state } = receipt;
  const key = [managerId, target, requestId, scopeVersion, revision];
  return {
    id: `cp-assignment-receipt:${JSON.stringify(key)}`,
    kind: "agent.assignment.receipt",
    tone: "info",
    turnId: null,
    payload: {
      ...receipt,
      reporter: state === "verified" ? managerId : target,
    },
  };
};

interface PlannedTurn {
  readonly at: number;
  readonly messageId: string;
  readonly source: Record<string, unknown> | null;
  readonly fate: TurnFate;
}

interface PlannedThread {
  readonly id: string;
  readonly projectId: string;
  readonly start: number;
  readonly end: number;
  readonly events: number;
  readonly eventBytes: number;
  readonly turns: Array<PlannedTurn>;
  readonly state: "live" | "settled" | "archived" | "deleted";
  readonly random: Random;
}

interface Plan {
  readonly threads: ReadonlyArray<PlannedThread>;
  readonly manifest: Omit<FixtureManifest, "counts">;
}

const agentSource = (threadId: string, replyTo?: string) => ({
  kind: "agent",
  threadId,
  threadTitle: "Synthetic agent",
  ...(replyTo === undefined ? {} : { replyTo }),
});

const ASSIGNMENT_CONTEXT = {
  criteria: ["The synthetic change works on every surface", "Its focused tests pass"],
  dependencies: [],
  approvalRefs: [],
  nextAction: "Make the synthetic change and report the result",
};

const projectShares = (count: number) =>
  Array.from({ length: count }, (_, index) => 1 / (index + 1)).reduce(
    (sum, share) => sum + share,
    0,
  );

function planFixture(size: string, shape: FixtureShape, seed: number): Plan {
  const random = makeRandom(seed);
  const historyDays = shape.historyDays ?? HISTORY_DAYS;
  const historyStart = FIXTURE_NOW_MS - historyDays * DAY;
  // The second Project gets a share of 1, the third a half, the fourth a third.
  const shareTotal = projectShares(shape.projects - 1);
  const projectIds = Array.from({ length: shape.projects }, () => random.uuid());
  const longProjectId = projectIds[0]!;
  const caseProjectId = projectIds[1]!;
  let threadSeed = seed;
  const nextRandom = () => makeRandom((threadSeed = Math.imul(threadSeed + 1, 0x9e3779b1)));

  const coordinators = projectIds.map((projectId, index): PlannedThread => {
    const own = nextRandom();
    const isLong = index === 0;
    return {
      id: own.uuid(),
      projectId,
      // Retention keeps five days, so part of every coordinator is due for deletion.
      start: FIXTURE_NOW_MS - Math.min(historyDays, isLong ? 6.5 : 8) * DAY,
      end: FIXTURE_NOW_MS - 10 * 60 * SECOND,
      events: isLong
        ? shape.longThreadEvents
        : Math.round(
            shape.unevenCoordinators === true
              ? (shape.otherEvents * 0.25) / index / shareTotal
              : (shape.otherEvents * 0.25) / Math.max(1, shape.projects - 1),
          ),
      eventBytes: isLong ? shape.longThreadEventBytes : shape.otherEventBytes,
      turns: [],
      state: "live",
      random: own,
    };
  });

  const caseNames = Object.keys(DELIVERY_CASES) as Array<DeliveryCase>;
  const cases: Array<FixtureManifest["cases"][number]> = [];
  const weights = Array.from({ length: shape.otherThreads }, () => random.size(100));
  const weightTotal = weights.reduce((sum, weight) => sum + weight, 0);
  const workerEvents = shape.otherEvents * 0.75;
  let owed: FixtureManifest["owed"] | null = null;

  const managers: Array<PlannedThread> = [];
  const unverified = new Map<string, string>();
  const managerCount = shape.managedWork === true ? Math.round(shape.otherThreads * 0.06) : 0;

  const workers = weights.map((weight, index): PlannedThread => {
    const own = nextRandom();
    const caseName = caseNames[index];
    const isOwed = index === caseNames.length;
    const isFixed = caseName !== undefined || isOwed;
    const isManager = !isFixed && index <= caseNames.length + managerCount;
    const isManaged = !isFixed && shape.managedWork === true;
    // Cases sit in a thread of ordinary length. The rest follow the long tail.
    const events = Math.max(
      24,
      Math.round(
        isFixed ? workerEvents / shape.otherThreads : (workerEvents * weight) / weightTotal,
      ),
      // Every result of its workers lands in a manager's thread, so none of them is short.
      isManager ? Math.round((workerEvents / shape.otherThreads) * 2) : 0,
    );
    // Half of the workers belong to the long thread's Project.
    const projectIndex = isFixed ? 1 : own.next() < 0.5 ? 0 : own.int(1, shape.projects - 1);
    const coordinator = coordinators[projectIndex]!;
    const start = isFixed
      ? FIXTURE_NOW_MS - 3 * DAY
      : isManager
        ? historyStart
        : historyStart + own.next() * (historyDays * DAY - 6 * HOUR);
    const end = isManager
      ? coordinator.end
      : Math.min(
          FIXTURE_NOW_MS - HOUR,
          start + (isFixed ? 2.5 * DAY : (1 + own.next() * 30) * HOUR),
        );
    const id = own.uuid();
    const roll = own.next();
    const state =
      isFixed || isManager
        ? "live"
        : roll < 0.15
          ? "deleted"
          : roll < 0.35
            ? "archived"
            : roll < 0.8
              ? "settled"
              : "live";

    // Three workers in four have a manager. The coordinator runs the rest, and the managers.
    const ownManagers =
      isManaged && !isManager
        ? managers.filter((manager) => manager.projectId === coordinator.projectId)
        : [];
    const owner =
      ownManagers.length > 0 && own.next() < 0.75
        ? ownManagers[own.int(0, ownManagers.length - 1)]!
        : coordinator;
    const requests: Array<{ readonly id: string; readonly at: number; readonly doneAt: number }> =
      [];

    const turnCount = Math.max(2, Math.round(events / 60));
    const span = (end - start) / turnCount;
    const turns: Array<PlannedTurn> = [];
    for (let i = 0; i < turnCount; i += 1) {
      const at = start + i * span;
      const uuid = own.uuid();
      const isRequest = own.next() < 0.5 || ((isOwed || isManaged) && i === 0);
      const isFollowUp = requests.length > 0;
      const messageId =
        !isManaged || !isRequest
          ? uuid
          : isFollowUp
            ? agentSendId(id, uuid)
            : `${AGENT_FIRST_MESSAGE_PREFIX}${owner.id}:${uuid}`;
      turns.push({
        at,
        messageId,
        source: isRequest
          ? {
              ...agentSource(owner.id, owner.id),
              ...(isManaged ? { assignmentVersion: 1 } : {}),
              ...(isManaged && isFollowUp ? { assignmentFollowUp: true } : {}),
              ...(isManaged && !isFollowUp ? { assignmentContext: ASSIGNMENT_CONTEXT } : {}),
            }
          : null,
        fate: { kind: "completed" },
      });
      if (!isRequest) continue;
      if (isOwed && owed === null) {
        owed = { threadId: id, requestId: messageId };
        continue;
      }
      const deliveredAt = at + span + own.int(2, 60) * SECOND;
      if (isManaged) requests.push({ id: messageId, at, doneAt: deliveredAt });
      if (deliveredAt < owner.end - HOUR && deliveredAt > owner.start) {
        owner.turns.push({
          at: deliveredAt,
          messageId: agentPushId(id, messageId),
          source: agentSource(id),
          fate: { kind: "completed" },
        });
      } else {
        // Delivered outside its owner's kept history. Only the receipt is left.
        owner.turns.push({
          at: Math.max(owner.start, Math.min(deliveredAt, owner.end)),
          messageId: agentPushId(id, messageId),
          source: null,
          fate: { kind: "boundary", type: "receipt-only", commandId: agentPushId(id, messageId) },
        });
      }
    }
    const isUnverified = state === "settled" && isManaged && !unverified.has(coordinator.projectId);
    if (isUnverified) unverified.set(coordinator.projectId, id);
    for (const [index, request] of requests.entries()) {
      const isOpen = (state === "live" || isUnverified) && index === requests.length - 1;
      const report = (at: number, revision: number, state: AssignmentReceipt["state"]) =>
        owner.turns.push({
          at: Math.max(owner.start, at),
          messageId: "",
          source: null,
          fate: {
            kind: "receipt",
            receipt: {
              managerId: owner.id,
              target: id,
              assignmentId: requests[0]!.id,
              requestId: request.id,
              scopeVersion: index + 1,
              revision,
              state,
              evidence: receiptEvidence(own),
            },
          },
        });
      report(request.at + 5 * SECOND, 0, "accepted");
      // Open work reported minutes ago, so a server that starts now has nobody to chase.
      if (isOpen) {
        report(FIXTURE_NOW_MS - own.int(60, 540) * SECOND, 1, "working");
        continue;
      }
      const updates = own.int(0, 5);
      for (let update = 1; update <= updates; update += 1) {
        const share = update / (updates + 1);
        report(request.at + share * (request.doneAt - request.at), update, "working");
      }
      report(request.doneAt + 30 * SECOND, updates + 1, "verified");
    }
    if (caseName !== undefined) {
      const worker = own.uuid();
      const messageId = caseName.startsWith("managed-v2")
        ? `${AGENT_SEND_MESSAGE_PREFIX}${id}:managed-v2:cp-managed-send:${own.uuid()}`
        : agentPushId(worker, own.uuid());
      // Between two turns, with 30% of the thread still to come.
      turns.push({
        at: start + (Math.floor(turnCount * 0.7) + 0.95) * span,
        messageId,
        source: agentSource(worker),
        fate: { kind: "case", name: caseName },
      });
      cases.push({ name: caseName, threadId: id, messageId });
    }
    const thread: PlannedThread = {
      id,
      projectId: projectIds[projectIndex]!,
      start,
      end,
      events,
      eventBytes: shape.otherEventBytes,
      turns,
      state,
      random: own,
    };
    if (isManager) managers.push(thread);
    return thread;
  });

  for (const [index, coordinator] of coordinators.entries()) {
    // The user's own prompts, among the results that wake a coordinator.
    const prompts = Math.max(6, Math.round(coordinator.events / 600));
    for (let i = 0; i < prompts; i += 1) {
      coordinator.turns.push({
        at: coordinator.start + ((i + 0.5) / prompts) * (coordinator.end - coordinator.start),
        messageId: coordinator.random.uuid(),
        source: null,
        fate: { kind: "completed" },
      });
    }
    if (index === 0) planLongThreadFailures(coordinator);
  }

  const threads = [...coordinators, ...workers];
  for (const thread of threads) thread.turns.sort((a, b) => a.at - b.at);
  if (owed === null) throw new Error("The owed thread planned no request");
  return {
    threads,
    manifest: {
      version: FIXTURE_VERSION,
      size,
      shape,
      seed,
      longThreadId: coordinators[0]!.id,
      longProjectId,
      caseProjectId,
      projectIds,
      managerIds: managers.map((manager) => manager.id),
      unverifiedIds: [...unverified.values()],
      cases,
      owed,
    },
  };
}

/**
 * 41 failed starts across the second half of the thread, 18 of them already retried. A
 * settle near the end is why nobody retries the other 23: it ends the queue before it.
 */
function planLongThreadFailures(thread: PlannedThread) {
  const life = thread.end - thread.start;
  const at = (fraction: number) => thread.start + fraction * life;
  for (let i = 0; i < FAILED_DELIVERIES; i += 1) {
    const worker = thread.random.uuid();
    thread.turns.push({
      at: at(0.5 + (0.4 * (i + thread.random.next())) / FAILED_DELIVERIES),
      messageId: agentPushId(worker, thread.random.uuid()),
      source: agentSource(worker),
      fate: {
        kind: "failed",
        retried:
          Math.floor(((i + 1) * RETRIED_DELIVERIES) / FAILED_DELIVERIES) >
          Math.floor((i * RETRIED_DELIVERIES) / FAILED_DELIVERIES),
      },
    });
  }
  const boundary = (fraction: number, type: string) =>
    thread.turns.push({
      at: at(fraction),
      messageId: "",
      source: null,
      fate: { kind: "boundary", type, commandId: thread.random.uuid() },
    });
  boundary(0.2, "thread.session-stop-requested");
  boundary(0.93, "thread.session-stop-requested");
  boundary(0.95, "thread.settled");
}

interface Step {
  readonly at: number;
  readonly write: (writer: Writer) => void;
}

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

type Writer = ReturnType<typeof makeWriter>;

function makeWriter(db: NodeSqlite.DatabaseSync, random: Random) {
  const insertEvent = db.prepare(`INSERT INTO orchestration_events
    (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, command_id,
     causation_event_id, correlation_id, actor_kind, payload_json, metadata_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 'server', ?, '{}')`);
  const insertReceipt = db.prepare(`INSERT INTO orchestration_command_receipts
    (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error)
    VALUES (?, 'thread', ?, ?, ?, 'accepted', NULL)`);
  const insertMessage = db.prepare(`INSERT INTO projection_thread_messages
    (message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at, source_json)
    VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`);
  const insertActivity = db.prepare(`INSERT INTO projection_thread_activities
    (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at, sequence)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertTurn = db.prepare(`INSERT INTO projection_turns
    (thread_id, turn_id, pending_message_id, state, requested_at, started_at, completed_at,
     checkpoint_files_json)
    VALUES (?, ?, ?, 'completed', ?, ?, ?, '[]')`);
  const versions = new Map<string, number>();

  /** Appends one event and its command's receipt, and returns the sequence. */
  const event = (
    threadId: string,
    at: number,
    type: string,
    payload: Record<string, unknown>,
    commandId = `server:${random.uuid()}`,
    withReceipt = true,
  ) => {
    const version = (versions.get(threadId) ?? 0) + 1;
    versions.set(threadId, version);
    const sequence = Number(
      insertEvent.run(
        random.uuid(),
        "thread",
        threadId,
        version,
        type,
        iso(at),
        commandId,
        commandId,
        JSON.stringify({ threadId, ...payload }),
      ).lastInsertRowid,
    );
    if (withReceipt) insertReceipt.run(commandId, threadId, iso(at), sequence);
    return sequence;
  };
  const receipt = (commandId: string, threadId: string, at: number, sequence: number) =>
    insertReceipt.run(commandId, threadId, iso(at), sequence);

  return {
    event,
    receipt,
    activity: (
      threadId: string,
      at: number,
      input: { id?: string; kind: string; tone: string; turnId: string | null; payload: unknown },
    ) => {
      const id = input.id ?? random.uuid();
      const summary = "Synthetic activity";
      const sequence = event(
        threadId,
        at,
        "thread.activity-appended",
        { activity: { ...input, id, summary, createdAt: iso(at) } },
        input.id,
      );
      insertActivity.run(
        id,
        threadId,
        input.turnId,
        input.tone,
        input.kind,
        summary,
        JSON.stringify(input.payload),
        iso(at),
        sequence,
      );
      return sequence;
    },
    message: (
      threadId: string,
      at: number,
      input: {
        readonly id: string;
        readonly role: "user" | "assistant";
        readonly turnId: string | null;
        readonly text: string;
        readonly source: Record<string, unknown> | null;
        readonly commandId?: string;
      },
    ) => {
      const { id, role, turnId, text, source } = input;
      insertMessage.run(
        id,
        threadId,
        turnId,
        role,
        text,
        iso(at),
        iso(at),
        source === null ? null : JSON.stringify(source),
      );
      return event(
        threadId,
        at,
        "thread.message-sent",
        {
          messageId: id,
          role,
          text,
          ...(source === null ? {} : { source }),
          turnId,
          streaming: false,
          createdAt: iso(at),
          updatedAt: iso(at),
        },
        input.commandId,
      );
    },
    turn: (threadId: string, turnId: string, messageId: string, at: number, end: number) =>
      insertTurn.run(threadId, turnId, messageId, iso(at), iso(at), iso(end)),
  };
}

const turnStart = (messageId: string, at: number) => ({
  messageId,
  runtimeMode: "full-access",
  interactionMode: "default",
  createdAt: iso(at),
});

const sessionState = (
  threadId: string,
  status: "running" | "ready",
  activeTurnId: string | null,
  at: number,
) => ({
  threadId,
  status,
  providerName: "synthetic",
  activeTurnId,
  lastError: null,
  updatedAt: iso(at),
});

/** Everything one thread writes, in time order. */
function* threadSteps(
  thread: PlannedThread,
  text: (random: Random, length: number) => string,
): Generator<Step> {
  const { id } = thread;
  yield {
    at: thread.start,
    write: (w) =>
      w.event(id, thread.start, "thread.created", {
        projectId: thread.projectId,
        title: "Synthetic thread",
        modelSelection: { instanceId: "synthetic", model: "synthetic" },
        branch: null,
        worktreePath: null,
        createdAt: iso(thread.start),
        updatedAt: iso(thread.start),
      }),
  };
  const working = thread.turns.filter((turn) => turn.fate.kind === "completed").length;
  // Five events frame each turn. The rest of the budget is agent work.
  const workEvents = Math.max(1, Math.round(thread.events / Math.max(1, working)) - 5);
  for (const [index, turn] of thread.turns.entries()) {
    const nextAt = thread.turns[index + 1]?.at ?? thread.end;
    if (turn.fate.kind === "completed") {
      yield* completedTurn(thread, turn, Math.max(turn.at + 1, nextAt), workEvents, text);
    } else {
      yield { at: turn.at, write: (w) => writeSpecialTurn(w, thread, turn) };
    }
  }
  const { end } = thread;
  if (thread.state !== "live") {
    const field = `${thread.state}At`;
    yield {
      at: end,
      write: (w) =>
        w.event(id, end, `thread.${thread.state}`, { [field]: iso(end), updatedAt: iso(end) }),
    };
  }
}

function* completedTurn(
  thread: PlannedThread,
  turn: PlannedTurn,
  nextAt: number,
  workEvents: number,
  text: (random: Random, length: number) => string,
): Generator<Step> {
  const { id, random } = thread;
  const isDelivery = turn.messageId.startsWith("cp-");
  const turnId = random.uuid();
  const gap = ((nextAt - turn.at) * 0.9) / (workEvents + 2);
  yield {
    at: turn.at,
    write: (w) => {
      w.message(id, turn.at, {
        id: turn.messageId,
        role: "user",
        turnId: null,
        text: text(random, random.size(900)),
        source: turn.source,
        commandId: isDelivery ? turn.messageId : `client:${random.uuid()}`,
      });
      w.event(
        id,
        turn.at,
        "thread.turn-start-requested",
        turnStart(turn.messageId, turn.at),
        isDelivery ? agentDeliveryStartId(turn.messageId) : `server:${random.uuid()}`,
      );
      w.event(id, turn.at, "thread.session-set", {
        session: sessionState(id, "running", turnId, turn.at),
      });
    },
  };
  for (let i = 1; i <= workEvents; i += 1) {
    const at = turn.at + i * gap;
    yield {
      at,
      write: (w) => {
        // Streamed replies are many small events. Tool activity carries the bytes.
        if (random.next() < 0.2) {
          w.event(id, at, "thread.message-sent", {
            messageId: `assistant:${turnId}`,
            role: "assistant",
            text: text(random, random.size(120)),
            turnId,
            streaming: true,
            createdAt: iso(at),
            updatedAt: iso(at),
          });
          return;
        }
        w.activity(id, at, {
          kind: random.next() < 0.6 ? "tool.updated" : "tool.completed",
          tone: "tool",
          turnId,
          payload: {
            itemType: "command_execution",
            title: "Synthetic tool",
            data: {
              command: text(random, 60),
              output: text(random, random.size(Math.max(32, thread.eventBytes * 1.25 - 560))),
            },
          },
        });
      },
    };
  }
  const end = turn.at + (workEvents + 1) * gap;
  yield {
    at: end,
    write: (w) => {
      w.message(id, end, {
        id: `assistant:${turnId}`,
        role: "assistant",
        turnId,
        text: text(random, random.size(1_200)),
        source: null,
      });
      w.event(id, end, "thread.session-set", {
        session: sessionState(id, "ready", null, end),
      });
      w.turn(id, turnId, turn.messageId, turn.at, end);
    },
  };
}

function writeSpecialTurn(w: Writer, thread: PlannedThread, turn: PlannedTurn) {
  const { id, random } = thread;
  const { fate, messageId } = turn;
  let at = turn.at;
  const tick = () => (at += random.int(1, 20) * 100);
  const boundary = (type: string, commandId = `client:${random.uuid()}`) =>
    w.event(
      id,
      tick(),
      type,
      type === "thread.settled"
        ? { settledAt: iso(at), updatedAt: iso(at) }
        : { createdAt: iso(at) },
      commandId,
    );
  if (fate.kind === "boundary") {
    if (fate.type === "receipt-only") w.receipt(fate.commandId, id, at, 0);
    else boundary(fate.type, `client:${fate.commandId}`);
    return;
  }

  if (fate.kind === "receipt") {
    w.activity(id, at, receiptActivity(fate.receipt));
    return;
  }

  const append = (commandId = messageId) =>
    w.message(id, tick(), {
      id: messageId,
      role: "user",
      turnId: null,
      text: "Synthetic result",
      source: turn.source,
      commandId,
    });
  const start = (commandId = agentDeliveryStartId(messageId)) =>
    w.event(id, tick(), "thread.turn-start-requested", turnStart(messageId, at), commandId);
  const fail = (resultDelivery?: "uncertain" | "registry-deferred") =>
    w.activity(id, tick(), {
      kind: "provider.turn.start.failed",
      tone: "error",
      turnId: null,
      payload: {
        detail: "Synthetic start failure",
        ...(resultDelivery ? { resultDelivery } : {}),
        requestId: messageId,
      },
    });
  const retry = () => start(agentDeliveryRetryId(messageId));
  const complete = () => w.turn(id, random.uuid(), messageId, at, tick());

  if (fate.kind === "failed") {
    append();
    start();
    fail();
    if (fate.retried) {
      retry();
      fail();
    }
    return;
  }
  if (fate.kind !== "case") return;
  switch (fate.name) {
    case "held":
      append();
      break;
    case "handled":
      append();
      complete();
      break;
    case "healthy":
      append();
      start();
      complete();
      break;
    case "failed-once":
      append();
      start();
      fail();
      break;
    case "retried":
      append();
      start();
      fail();
      retry();
      fail();
      break;
    case "uncertain":
      append();
      start();
      fail("uncertain");
      break;
    case "registry-deferred":
    case "registry-deferred-stopped":
      append();
      start();
      fail();
      retry();
      fail("registry-deferred");
      if (fate.name === "registry-deferred-stopped") boundary("thread.session-stop-requested");
      break;
    case "stop-before-failure":
      append();
      start();
      boundary("thread.session-stop-requested");
      fail();
      break;
    case "stop-after-failure":
      append();
      start();
      fail();
      boundary("thread.session-stop-requested");
      break;
    case "settled-after-append":
      append();
      boundary("thread.settled");
      break;
    case "request-stopped": {
      const [worker, request] = messageId.slice("cp-push:".length).split(":");
      const sequence = append();
      w.receipt(agentStopId(id, worker!, request!), id, tick(), sequence);
      break;
    }
    case "managed-v2":
    case "managed-v2-settled":
      append(messageId.slice(messageId.indexOf("cp-managed-send:")));
      if (fate.name === "managed-v2-settled") boundary("thread.settled");
      break;
  }
}

/** Merges the threads in time order with a binary heap of their next steps. */
function* mergeSteps(sources: ReadonlyArray<Generator<Step>>): Generator<Step> {
  const heap: Array<{ step: Step; order: number; source: Generator<Step> }> = [];
  const before = (a: (typeof heap)[number], b: (typeof heap)[number]) =>
    a.step.at < b.step.at || (a.step.at === b.step.at && a.order < b.order);
  const swap = (a: number, b: number) => {
    const held = heap[a]!;
    heap[a] = heap[b]!;
    heap[b] = held;
  };
  const sinkRoot = () => {
    for (let i = 0; ;) {
      let least = i;
      for (const child of [2 * i + 1, 2 * i + 2]) {
        if (child < heap.length && before(heap[child]!, heap[least]!)) least = child;
      }
      if (least === i) return;
      swap(i, least);
      i = least;
    }
  };
  for (const [order, source] of sources.entries()) {
    const first = source.next();
    if (first.done) continue;
    heap.push({ step: first.value, order, source });
    for (let i = heap.length - 1; i > 0;) {
      const parent = (i - 1) >> 1;
      if (!before(heap[i]!, heap[parent]!)) break;
      swap(i, parent);
      i = parent;
    }
  }
  while (heap.length > 0) {
    const root = heap[0]!;
    yield root.step;
    const following = root.source.next();
    if (following.done) {
      const last = heap.pop()!;
      if (heap.length === 0) return;
      heap[0] = last;
    } else {
      root.step = following.value;
    }
    sinkRoot();
  }
}

function writeShells(db: NodeSqlite.DatabaseSync, plan: Plan, random: Random) {
  const { manifest, threads } = plan;
  const insertProject = db.prepare(`INSERT INTO projection_projects
    (project_id, title, workspace_root, scripts_json, assistant_json, created_at, updated_at)
    VALUES (?, 'Synthetic project', ?, '[]', ?, ?, ?)`);
  const createdAt = iso(FIXTURE_NOW_MS - HISTORY_DAYS * DAY);
  for (const [index, projectId] of manifest.projectIds.entries()) {
    insertProject.run(
      projectId,
      `/nonexistent/synthetic-${index}`,
      JSON.stringify({ coordinatorThreadId: threads[index]!.id }),
      createdAt,
      createdAt,
    );
  }
  const insertThread = db.prepare(`INSERT INTO projection_threads
    (thread_id, project_id, title, model_selection_json, created_at, updated_at,
     settled_at, archived_at, deleted_at, latest_turn_id)
    VALUES (?1, ?2, 'Synthetic thread', '{"instanceId":"synthetic","model":"synthetic"}', ?3, ?4,
     ?5, ?6, ?7,
     (SELECT turn_id FROM projection_turns WHERE thread_id = ?1 ORDER BY row_id DESC LIMIT 1))`);
  const insertSession = db.prepare(`INSERT INTO projection_thread_sessions
    (thread_id, status, provider_name, provider_session_id, updated_at)
    VALUES (?, 'ready', 'synthetic', ?, ?)`);
  const insertRuntime = db.prepare(`INSERT INTO provider_session_runtime
    (thread_id, provider_name, adapter_key, status, last_seen_at, resume_cursor_json,
     runtime_payload_json)
    VALUES (?, 'synthetic', 'synthetic', 'stopped', ?, ?, ?)`);
  for (const thread of threads) {
    const end = iso(thread.end);
    const at = (state: PlannedThread["state"]) => (thread.state === state ? end : null);
    insertThread.run(
      thread.id,
      thread.projectId,
      iso(thread.start),
      end,
      at("settled"),
      at("archived"),
      at("deleted"),
    );
    const sessionId = random.uuid();
    insertSession.run(thread.id, sessionId, end);
    insertRuntime.run(
      thread.id,
      end,
      JSON.stringify({ sessionId }),
      random.next() < 0.1 ? JSON.stringify({ importedTranscripts: ["x".repeat(20_000)] }) : "{}",
    );
  }
  const last = Number(
    db.prepare("SELECT MAX(sequence) AS last FROM orchestration_events").get()!.last,
  );
  const setProjector = db.prepare(`INSERT INTO projection_state
    (projector, last_applied_sequence, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(projector) DO UPDATE SET last_applied_sequence = excluded.last_applied_sequence`);
  for (const projector of Object.values(ORCHESTRATION_PROJECTOR_NAMES)) {
    setProjector.run(projector, last, iso(FIXTURE_NOW_MS));
  }
  setProjector.run(
    ATTACHMENT_CLEANUP_PROJECTOR_NAME,
    Math.max(0, last - 2_000),
    iso(FIXTURE_NOW_MS),
  );
  // An established install made its one full VACUUM long ago.
  db.prepare(`UPDATE orchestration_retention_state
    SET last_vacuum_at = ?, auto_vacuum_migrated_at = ?`).run(createdAt, createdAt);
}

const COUNTED_TABLES = [
  "orchestration_events",
  "orchestration_command_receipts",
  "projection_thread_messages",
  "projection_thread_activities",
  "projection_turns",
  "projection_threads",
] as const;

const manifestPath = (file: string) => `${file}.manifest.json`;

/** The manifest of an existing file, if this version of the generator wrote it. */
export function readFixtureManifest(
  file: string,
  size: FixtureSize,
  seed: number,
): FixtureManifest | null {
  if (!NodeFS.existsSync(file) || !NodeFS.existsSync(manifestPath(file))) return null;
  const manifest = JSON.parse(NodeFS.readFileSync(manifestPath(file), "utf8")) as FixtureManifest;
  const isCurrent =
    manifest.version === FIXTURE_VERSION &&
    manifest.seed === seed &&
    JSON.stringify(manifest.shape) === JSON.stringify(FIXTURE_SHAPES[size]);
  return isCurrent ? manifest : null;
}

/** Writes a new fixture database and its manifest, replacing only its own earlier files. */
export const generateFixture = Effect.fn("generateFixture")(function* (
  file: string,
  size: FixtureSize,
  seed: number,
) {
  for (const path of [manifestPath(file), file, `${file}-wal`, `${file}-shm`]) {
    NodeFS.rmSync(path, { force: true });
  }
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Only takes effect before the first table exists.
    yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
    yield* runMigrations();
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: file })), Effect.scoped);

  const plan = planFixture(size, FIXTURE_SHAPES[size], seed);
  const random = makeRandom(seed ^ 0x5bd1e995);
  const text = makeText(random);
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    // Nothing reads the file until it is complete, so a crash only costs a new run.
    db.exec("PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF; PRAGMA cache_size = -524288");
    db.exec("BEGIN");
    const writer = makeWriter(db, random);
    for (const step of mergeSteps(plan.threads.map((thread) => threadSteps(thread, text)))) {
      step.write(writer);
    }
    writeShells(db, plan, random);
    db.exec("COMMIT");
    const counts: Record<string, number> = {};
    for (const table of COUNTED_TABLES) {
      counts[table] = Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()!.count);
    }
    const long = db
      .prepare(`SELECT COUNT(*) AS events, SUM(LENGTH(payload_json)) AS bytes
        FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ?`)
      .get(plan.manifest.longThreadId)!;
    counts.longThreadEvents = Number(long.events);
    counts.longThreadEventBytes = Number(long.bytes);
    counts.fileBytes = NodeFS.statSync(file).size;
    const manifest: FixtureManifest = { ...plan.manifest, counts };
    NodeFS.writeFileSync(manifestPath(file), `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
  } finally {
    db.close();
  }
});
