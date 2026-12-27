/**
 * The wire format of `POST /api/reach`, the one route servers call on each
 * other for the user's Assistant. Both ends run this build. Fork-owned; see
 * docs/internals/assistant-cross-server-reach.md.
 *
 * @module reachProtocol
 */
import { AssistantNeedsYouReplyInput, ProjectStatus, StatusAgentTitles } from "@cp/contracts";
import * as Schema from "effect/Schema";
import { NonNegativeInt, ProjectId, ThreadId } from "@cp/contracts";

export { REACH_ROUTE_PATH } from "../agentMachines/AgentMachineClient.ts";

class ReachOpError extends Schema.TaggedError<ReachOpError>()("ReachOpError", {
  detail: Schema.String,
  unsent: Schema.optionalKey(Schema.Literal(true)),
  retry: Schema.optionalKey(Schema.Literal(true)),
  uncertain: Schema.optionalKey(Schema.Literal(true)),
}) {
  override get message(): string {
    return this.detail;
  }
}

/** `unsent`: the operation was refused before anything was delivered, so it may be repeated. */
export const opFailed = (detail: string, unsent = false) =>
  new ReachOpError({ detail, ...(unsent ? { unsent: true } : {}) });

/** The operation never began, for a reason that can pass: the same request may be tried again. */
export const opNotStarted = (detail: string) =>
  new ReachOpError({ detail, unsent: true, retry: true });

/** Who on the calling server makes the call. A claim made by a holder of an operate token. */
export const ReachCaller = Schema.Struct({
  environmentId: Schema.String,
  label: Schema.String,
  threadId: Schema.String,
  threadTitle: Schema.String,
});
export type ReachCaller = typeof ReachCaller.Type;

export const ReachOp = Schema.Literals([
  "describe",
  "confirm",
  "outcome",
  "agent.peers",
  "agent.peerRelay",
  "agent.routeCheck",
  "agent.bindReturn",
  "agent.movedPeers",
  "overview",
  "ask",
  "results",
  "status.list",
  "status.reply",
  "status.hold",
  "status.action",
  "status.history",
  "status.move",
  "status.submit",
  "status.set",
  "status.setNonDecision",
  "thread.find",
  "thread.send",
  "assistant.note",
  "task.deliver",
  "schedule.list",
  "schedule.create",
  "schedule.update",
  "schedule.delete",
  "project.moveStep",
  "assistant.adopt",
  "assistant.commit",
  "assistant.abort",
  "assistant.moveStatus",
  "assistant.handoff",
  "assistant.yield",
  "link.back",
  "authority.poke",
  "assistant.history",
  "assistant.attachment",
  "assistant.verify",
  "assistant.legacy.list",
  "assistant.legacy.page",
  "assistant.legacy.attachment",
  "assistant.legacy.remove",
  "memory.sync",
]);
export type ReachOp = typeof ReachOp.Type;

/** Largest Memory Ledger bundle exchanged in one sync, before base64. */
export const MEMORY_SYNC_MAX_BYTES = 24 * 1024 * 1024;

/** Largest body the route reads at all. */
export const REACH_MAX_BODY_BYTES = 64 * 1024 * 1024;
/** Most ops carry a message or a status row. */
const DEFAULT_BODY_LIMIT = 256 * 1024;
/** Ops that carry more, by op. */
const BODY_LIMITS: Partial<Record<string, number>> = {
  // Up to 200 messages and the memory file.
  "project.moveStep": REACH_MAX_BODY_BYTES,
  "assistant.adopt": REACH_MAX_BODY_BYTES,
  // A page of the Assistant's conversation, and one attachment chunk (base64).
  "assistant.history": 16 * 1024 * 1024,
  "assistant.attachment": 12 * 1024 * 1024,
  // The caller's Memory Ledger as a git bundle (base64).
  "memory.sync": Math.ceil((MEMORY_SYNC_MAX_BYTES * 4) / 3) + 64 * 1024,
};

/** The largest body accepted for one op. */
export function reachBodyLimit(op: string): number {
  return BODY_LIMITS[op] ?? DEFAULT_BODY_LIMIT;
}

export const ReachRequest = Schema.Struct({
  op: ReachOp,
  /** One per logical send, kept across retries; the callee runs it once and builds its command ids from it. */
  requestId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{6,64}$/)),
  caller: ReachCaller,
  input: Schema.Unknown,
});
export type ReachRequest = typeof ReachRequest.Type;

export const ReachResponse = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), result: Schema.Unknown }),
  Schema.Struct({
    ok: Schema.Literal(false),
    error: Schema.String,
    /** Nothing was delivered. Absent from servers before 0.0.142: treat as uncertain. */
    unsent: Schema.optionalKey(Schema.Literal(true)),
    /** It never began and the id is not spent, so the same request may be tried again. */
    retry: Schema.optionalKey(Schema.Literal(true)),
    /** It may have been delivered all the same, so this is no refusal. */
    uncertain: Schema.optionalKey(Schema.Literal(true)),
    /** This machine passed it on and still finds out what became of it: ask `outcome` later. */
    open: Schema.optionalKey(Schema.Literal(true)),
  }),
]);
export type ReachResponse = typeof ReachResponse.Type;

// ── Op inputs and results ─────────────────────────────────────────

/**
 * Memory Ledger sync: the caller sends its ledger as a git bundle, the callee
 * merges it with its own writer and answers with its own bundle, which the
 * caller merges with its writer. Each machine's folder keeps one writer.
 */
export const MemorySyncInput = Schema.Struct({ bundle: Schema.String });
export const MemorySyncResult = Schema.Struct({
  bundle: Schema.String,
  /** The merge commit made here, or null when the caller sent nothing new. */
  commit: Schema.NullOr(Schema.String),
});
export type MemorySyncResult = typeof MemorySyncResult.Type;

export const DescribeResult = Schema.Struct({
  environmentId: Schema.String,
  label: Schema.String,
  /** The live global Assistant here, or null. */
  assistant: Schema.NullOr(
    Schema.Struct({
      threadId: Schema.String,
      projectId: Schema.String,
      /** When that Assistant's Project was created; absent from older builds. */
      createdAt: Schema.optional(Schema.String),
    }),
  ),
  /** Environment ids of the machines it has linked; absent from older builds. */
  linked: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Its tasks, for task authority: its Task Sync account key when synced
   * (a hash, never the address) else null, whether it rolls commitments now,
   * and its rollover setting with when it was chosen. Absent from older builds.
   */
  tasks: Schema.optional(
    Schema.Struct({
      account: Schema.NullOr(Schema.String),
      rolls: Schema.Boolean,
      rollover: Schema.Struct({ enabled: Schema.Boolean, setAt: Schema.NullOr(Schema.String) }),
    }),
  ),
});
export type DescribeResult = typeof DescribeResult.Type;

export const AskInput = Schema.Struct({
  askId: Schema.String,
  projectId: Schema.String,
  question: Schema.String,
});
export const AskResult = Schema.Struct({
  projectId: Schema.String,
  title: Schema.String,
  coordinatorThreadId: Schema.String,
  /** The request's message id there; with the coordinator id it names the answer. */
  messageId: Schema.String,
  startedNow: Schema.Boolean,
});
export type AskResult = typeof AskResult.Type;

export const ResultsInput = Schema.Struct({
  requests: Schema.Array(Schema.Struct({ threadId: Schema.String, messageId: Schema.String })),
});
export const ResultsResult = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      threadId: Schema.String,
      messageId: Schema.String,
      threadTitle: Schema.String,
      text: Schema.String,
    }),
  ),
  /** Requests whose thread is gone there: no answer will come. */
  lost: Schema.Array(Schema.Struct({ threadId: Schema.String, messageId: Schema.String })),
});
export type ResultsResult = typeof ResultsResult.Type;

export const StatusReplyInput = AssistantNeedsYouReplyInput;
export const StatusHoldInput = Schema.Struct({
  environmentId: Schema.String,
  projectId: ProjectId,
  coordinatorThreadId: ThreadId,
  statusId: Schema.String,
  openedAt: Schema.String,
});
export type StatusHoldInput = typeof StatusHoldInput.Type;
export const StatusHoldResult = Schema.Struct({ recorded: Schema.Boolean });

export const ProjectInput = Schema.Struct({ projectId: Schema.String });

export const ProjectToolInput = Schema.Struct({
  projectId: Schema.String,
  input: Schema.Unknown,
  /** Schedules: the Assistant's turn was started by the user's own message. */
  userTurn: Schema.optional(Schema.Boolean),
});

export const ThreadFindInput = Schema.Struct({ ref: Schema.String });
export const ThreadFindResult = Schema.Struct({
  matches: Schema.Array(Schema.Struct({ threadId: Schema.String, title: Schema.String })),
});

export const ThreadSendInput = Schema.Struct({
  replyPath: Schema.optionalKey(Schema.Array(ThreadId)),
  threadId: Schema.String,
  message: Schema.String,
});
export const ThreadSendResult = Schema.Struct({
  threadId: Schema.String,
  threadTitle: Schema.String,
  queued: Schema.Boolean,
});
export type ThreadSendResult = typeof ThreadSendResult.Type;

export const AssistantNoteInput = Schema.Struct({
  kind: Schema.Literals(["message", "ping"]),
  text: Schema.String,
  projectTitle: Schema.NullOr(Schema.String),
});

export const TaskDeliverInput = Schema.Struct({
  threadId: Schema.String,
  text: Schema.String,
});

/** One Project the callee's coordinators run, as the Assistant's overview lists it. */
export const OverviewProject = Schema.Struct({
  mark: Schema.optional(Schema.String),
  projectId: Schema.String,
  title: Schema.String,
  coordinatorThreadId: Schema.String,
  coordinatorPhase: Schema.String,
  statuses: Schema.optional(Schema.Array(ProjectStatus)),
  failedAnswerIds: Schema.optionalKey(Schema.Array(Schema.String)),
  agentTitles: Schema.optional(StatusAgentTitles),
  needsYou: Schema.Array(
    Schema.Struct({
      status: Schema.optional(ProjectStatus),
      statusId: Schema.String,
      title: Schema.String,
      question: Schema.String,
      recommendation: Schema.String,
      answer: Schema.optional(Schema.String),
      deadline: Schema.optional(Schema.String),
    }),
  ),
  moving: Schema.Array(
    Schema.Struct({
      statusId: Schema.String,
      title: Schema.String,
      state: Schema.String,
      summary: Schema.String,
      updatedAt: Schema.String,
    }),
  ),
});
export type OverviewProject = typeof OverviewProject.Type;

export const OverviewWorkspaceThread = Schema.Struct({
  threadId: Schema.String,
  title: Schema.String,
  workspace: Schema.String,
  phase: Schema.String,
  updatedAt: Schema.String,
});

/** Every live, marked, non-global Project there, and recent workspace threads. Unfiltered: the Assistant's server applies its reach. */
export const OverviewResult = Schema.Struct({
  /** Optional for older peers and persisted caches. Versions belong to this source machine. */
  snapshotSequence: Schema.optional(NonNegativeInt),
  projects: Schema.Array(OverviewProject),
  workspaces: Schema.Array(OverviewWorkspaceThread),
});
export type OverviewResult = typeof OverviewResult.Type;

/** The callee asks the claimed caller whether it really sent a request. */
export const ConfirmInput = Schema.Struct({
  requestId: Schema.String,
  op: Schema.String,
  inputHash: Schema.String,
  /** The machine asking, which must be the one the request was sent to. */
  receiver: Schema.String,
});
export const ConfirmResult = Schema.Struct({ sent: Schema.Boolean });

/** What became of an earlier request. Servers up to 0.0.146 do not know this op and answer 400. */
export const OutcomeInput = Schema.Struct({
  requestId: Schema.String,
  op: Schema.String,
  inputHash: Schema.String,
  /** If the request never arrived, refuse it from now on, so "not delivered" stays true. */
  close: Schema.optionalKey(Schema.Boolean),
});
export type OutcomeInput = typeof OutcomeInput.Type;
export const OutcomeResult = Schema.Union([
  Schema.Struct({ state: Schema.Literal("done"), response: ReachResponse }),
  Schema.Struct({
    /**
     * `open`: passed on, and its outcome is not known yet. `interrupted`: the server
     * restarted while it ran. `mismatch`: the id belongs to another request.
     */
    state: Schema.Literals(["running", "open", "unknown", "interrupted", "mismatch"]),
  }),
]);
export type OutcomeResult = typeof OutcomeResult.Type;

const fieldOf = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null
    ? (value as Readonly<Record<string, unknown>>)[key]
    : undefined;

/** What repeating a request means. */
export type ReachRepeat =
  /** Safe to ask again under a new id. */
  | "read"
  /** Its message ids come from the request id, so running it again delivers nothing twice. */
  | "message"
  /** Must run once. */
  | "once"
  /** Neither recorded nor repeated. */
  | null;

export function reachRepeat(op: ReachOp, input: unknown): ReachRepeat {
  switch (op) {
    case "thread.find":
      return "read";
    case "thread.send":
    case "assistant.note":
    case "task.deliver":
    case "ask":
      return "message";
    case "agent.peerRelay":
      return reachRepeat("agent.peers", fieldOf(fieldOf(input, "original"), "input"));
    case "agent.peers":
    case "agent.movedPeers":
      switch (fieldOf(input, "action")) {
        case "list":
        case "read":
        // Bound to its revision: the same receipt again answers the same.
        case "receipt":
          return "read";
        case "message":
          return "message";
        // Its id comes from the question, so running it again delivers nothing twice.
        case "answer":
          return fieldOf(input, "check") === true ? "read" : "message";
        case "manage": {
          const operation = fieldOf(fieldOf(input, "operation"), "op");
          return operation === "list" || operation === "read" ? "read" : "once";
        }
        default:
          return null;
      }
    default:
      return null;
  }
}

/**
 * Ops that act for the caller. The callee runs them only after the caller,
 * reached over the callee's own pinned link, confirms it sent the request.
 */
export const REACH_VERIFIED_OPS: ReadonlySet<string> = new Set([
  "outcome",
  "agent.peers",
  "agent.peerRelay",
  "agent.routeCheck",
  "agent.bindReturn",
  "agent.movedPeers",
  "ask",
  "status.set",
  "status.setNonDecision",
  "status.reply",
  "status.hold",
  "status.action",
  "status.history",
  "status.move",
  "status.submit",
  "thread.send",
  "assistant.note",
  "task.deliver",
  "schedule.create",
  "schedule.update",
  "schedule.delete",
  "project.moveStep",
  "assistant.adopt",
  "assistant.commit",
  "assistant.abort",
  "assistant.handoff",
  "assistant.yield",
  "assistant.history",
  "assistant.attachment",
  "assistant.verify",
  // An older copy's conversation and files: only for the Assistant's machine, confirmed.
  "assistant.legacy.list",
  "assistant.legacy.page",
  "assistant.legacy.attachment",
  "assistant.legacy.remove",
]);

/** Everything that moves with the Assistant. */
export const AssistantBundle = Schema.Struct({
  moveId: Schema.String,
  /** `ServerSettings.assistant` on the old home, encoded. */
  settings: Schema.Unknown,
  schedules: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      cron: Schema.String,
      enabled: Schema.Boolean,
      prompt: Schema.String,
    }),
  ),
  memory: Schema.NullOr(Schema.String),
  /** The first page of the conversation; the rest follows as `assistant.history` pages. */
  messages: Schema.Array(
    Schema.Struct({
      /** Kept on the new machine, so a resent page never duplicates. Absent from older builds. */
      messageId: Schema.optional(Schema.String),
      role: Schema.Literals(["user", "assistant"]),
      text: Schema.String,
      createdAt: Schema.String,
      attachments: Schema.optional(Schema.Array(Schema.Unknown)),
    }),
  ),
  /**
   * The whole conversation the target must hold before the move may commit.
   * Absent from older builds (they moved only the last 200 messages).
   */
  history: Schema.optional(
    Schema.Struct({ count: Schema.Number, digest: Schema.String, attachments: Schema.Number }),
  ),
  /** Open asks of coordinators, which the new home keeps polling for. */
  asks: Schema.Array(
    Schema.Struct({
      machineId: Schema.String,
      machineLabel: Schema.String,
      coordinatorThreadId: Schema.String,
      coordinatorTitle: Schema.String,
      messageId: Schema.String,
      askedAt: Schema.String,
    }),
  ),
  modelSelection: Schema.Unknown,
  runtimeMode: Schema.String,
});
export type AssistantBundle = typeof AssistantBundle.Type;

export const AdoptResult = Schema.Struct({ projectId: Schema.String, threadId: Schema.String });
export type AdoptResult = typeof AdoptResult.Type;

export const HandoffInput = Schema.Struct({ to: Schema.String });

export const LinkBackInput = Schema.Struct({ pairingUrl: Schema.String });
export const LinkBackResult = Schema.Struct({ id: Schema.String, label: Schema.String });

export const MoveIdInput = Schema.Struct({ moveId: Schema.String });

/** One message of the Assistant's conversation as it moves. Attachments are encoded `ChatAttachment`s. */
export const HistoryMessage = Schema.Struct({
  messageId: Schema.String,
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  createdAt: Schema.String,
  attachments: Schema.optional(Schema.Array(Schema.Unknown)),
});
export type HistoryMessage = typeof HistoryMessage.Type;

/** A page of the conversation after the adopt (the adopt carries the first). */
export const HistoryPageInput = Schema.Struct({
  moveId: Schema.String,
  page: Schema.Number,
  messages: Schema.Array(HistoryMessage),
});

/** One chunk of one attachment file, in order. The last chunk carries the whole file's hash. */
export const AttachmentChunkInput = Schema.Struct({
  moveId: Schema.String,
  /** The attachment as the source stores it (encoded `ChatAttachment`). */
  attachment: Schema.Unknown,
  offset: Schema.Number,
  totalBytes: Schema.Number,
  sha256: Schema.String,
  data: Schema.String,
});
export const AttachmentChunkResult = Schema.Struct({ received: Schema.Number });

/** Older Assistant copies an earlier build left here (archived, not retired). */
export const LegacyListResult = Schema.Struct({
  copies: Schema.Array(
    Schema.Struct({
      projectId: Schema.String,
      count: Schema.Number,
      digest: Schema.String,
      pages: Schema.Number,
    }),
  ),
});
export const LegacyPageInput = Schema.Struct({ projectId: Schema.String, page: Schema.Number });
export const LegacyPageResult = Schema.Struct({ messages: Schema.Array(HistoryMessage) });
export const LegacyAttachmentInput = Schema.Struct({
  projectId: Schema.String,
  attachment: Schema.Unknown,
  offset: Schema.Number,
});
export const LegacyAttachmentResult = Schema.Struct({
  data: Schema.String,
  totalBytes: Schema.Number,
  sha256: Schema.String,
});
/** Removes an older copy; refused unless its conversation still has this digest. */
export const LegacyRemoveInput = Schema.Struct({
  projectId: Schema.String,
  count: Schema.Number,
  digest: Schema.String,
});
export const LegacyRemoveResult = Schema.Struct({ removed: Schema.Boolean });

/** What the target must hold before commit: message count and a digest of the conversation. */
export const HistoryVerifyInput = Schema.Struct({
  moveId: Schema.String,
  count: Schema.Number,
  digest: Schema.String,
  attachments: Schema.Number,
});
export const HistoryVerifyResult = Schema.Struct({
  ok: Schema.Boolean,
  count: Schema.Number,
  digest: Schema.String,
  attachments: Schema.Number,
});
export const YieldResult = Schema.Struct({ paused: Schema.Boolean });
export const MoveStatusResult = Schema.Struct({
  phase: Schema.Literals(["adopted", "committed", "aborted", "unknown"]),
});

/** An answer between agents that its home machine took in, but cannot say arrived. */
export const isUnconfirmedAnswer = Schema.is(Schema.Struct({ unconfirmed: Schema.Literal(true) }));
