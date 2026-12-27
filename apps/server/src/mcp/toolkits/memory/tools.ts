import { McpCapabilityUnavailableError, TrimmedNonEmptyString } from "@cp/contracts";
import * as Schema from "effect/Schema";
import * as Tool from "effect/unstable/ai/Tool";
import * as Toolkit from "effect/unstable/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ProjectionSnapshotQuery from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as MemoryLedger from "../../../memory/MemoryLedger.ts";
import { MEMORY_TYPES } from "../../../memory/schema.ts";

// Fork-owned. The Memory Ledger tools every agent gets, on every model:
// recall to search Nick's memories, record and supersede to save them, and
// inbox, accept and drop for proposals waiting on Nick.

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ProjectionSnapshotQuery.ProjectionSnapshotQuery,
  MemoryLedger.MemoryLedger,
];

export class MemoryThreadNotFoundError extends Schema.TaggedError<MemoryThreadNotFoundError>()(
  "MemoryThreadNotFoundError",
  { threadId: Schema.String },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found.`;
  }
}

export class MemoryInvalidInputError extends Schema.TaggedError<MemoryInvalidInputError>()(
  "MemoryInvalidInputError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export class MemoryLedgerFailedError extends Schema.TaggedError<MemoryLedgerFailedError>()(
  "MemoryLedgerFailedError",
  { detail: Schema.String },
) {
  override get message(): string {
    return `Memory Ledger: ${this.detail}`;
  }
}

export const MemoryToolError = Schema.Union([
  McpCapabilityUnavailableError,
  MemoryThreadNotFoundError,
  MemoryInvalidInputError,
  MemoryLedgerFailedError,
]);
export type MemoryToolError = typeof MemoryToolError.Type;

const MemoryTypeSchema = Schema.Literals(MEMORY_TYPES).annotate({
  description:
    "decision: something Nick decided or approved. preference: how Nick likes things done. correction: Nick said an agent got it wrong. fact: something true about the world. design: an approved design, with its link.",
});

const ScopeField = Schema.optional(
  TrimmedNonEmptyString.annotate({
    description:
      "Where it applies: global (everywhere), global/<area>, projects/<project> or projects/<project>/<area>. Defaults to this thread's Project. Use global only when Nick says it applies everywhere.",
  }),
);

const AreaField = Schema.optional(
  TrimmedNonEmptyString.annotate({
    description:
      "Area inside this thread's Project, such as design, engineering, email or reports. Ignored when scope is given.",
  }),
);

const OriginField = Schema.Literals(["user", "agent"]).annotate({
  description:
    "user: the user said it in their own words: an explicit remember, from now on, always, never or don't ever, or a correction of an agent. It saves as current at once, so pass their words in quote. agent: your own inference or summary. It goes to the inbox for the user to keep or drop.",
});

const QuoteField = Schema.optional(
  TrimmedNonEmptyString.annotate({
    description:
      "Required with origin user: the user's words, copied exactly from a message in this thread. If they cannot be found in this thread the memory goes to the inbox instead.",
  }),
);

const MemoryWriteFields = {
  type: MemoryTypeSchema,
  title: TrimmedNonEmptyString.annotate({
    description: "One line that states the rule itself, as it will appear in the index.",
  }),
  body: TrimmedNonEmptyString.annotate({
    description:
      "The memory in full: the rule, why, and where it applies. Never include secrets, tokens or passwords; they are removed.",
  }),
  scope: ScopeField,
  area: AreaField,
  origin: OriginField,
  quote: QuoteField,
  design: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Link to the approved design, for type design.",
    }),
  ),
};

export const MemoryRecallInput = Schema.Struct({
  query: TrimmedNonEmptyString.annotate({
    description: "Keywords for what you need, for example 'email sign off' or 'worktree location'.",
  }),
  scope: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        "Limit to one scope (and its areas). Defaults to global plus this thread's Project.",
    }),
  ),
  types: Schema.optional(Schema.Array(MemoryTypeSchema)),
  limit: Schema.optional(
    Schema.Int.annotate({ description: "Most results to return, 1 to 50. Defaults to 10." }),
  ),
});
export type MemoryRecallInput = typeof MemoryRecallInput.Type;

export const MemoryHit = Schema.Struct({
  notes: Schema.Array(Schema.String).annotate({
    description: "Exact copies and possible conflicts to compare, each with its ID and date.",
  }),
  id: Schema.String,
  title: Schema.String,
  type: Schema.String,
  scope: Schema.String,
  validFrom: Schema.String,
  path: Schema.String,
  body: Schema.String,
});

export const MemoryRecallResult = Schema.Struct({
  hits: Schema.Array(MemoryHit),
  scopes: Schema.Array(Schema.String),
});
export type MemoryRecallResult = typeof MemoryRecallResult.Type;

export const MemoryRecordInput = Schema.Struct({
  ...MemoryWriteFields,
  supersedes: Schema.optional(
    Schema.Array(TrimmedNonEmptyString).annotate({
      description: "Ids of current memories this replaces. Prefer memory_supersede for that.",
    }),
  ),
});
export type MemoryRecordInput = typeof MemoryRecordInput.Type;

export const MemorySupersedeInput = Schema.Struct({
  ...MemoryWriteFields,
  supersedes: Schema.Array(TrimmedNonEmptyString).annotate({
    description:
      "Ids of the current memories the new one replaces (from memory_recall or the index).",
  }),
});
export type MemorySupersedeInput = typeof MemorySupersedeInput.Type;

export const MemoryWriteResult = Schema.Struct({
  id: Schema.String,
  status: Schema.Literals(["current", "proposed"]),
  scope: Schema.String,
  path: Schema.String,
  superseded: Schema.Array(Schema.String),
  redacted: Schema.Array(Schema.String),
  note: Schema.String,
});
export type MemoryWriteResult = typeof MemoryWriteResult.Type;

export const MemoryInboxInput = Schema.Struct({
  scope: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Limit to one scope (and its areas). Defaults to every scope.",
    }),
  ),
});
export type MemoryInboxInput = typeof MemoryInboxInput.Type;

export const MemoryProposal = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  type: Schema.String,
  scope: Schema.String,
  validFrom: Schema.String,
  source: Schema.optional(Schema.String),
  recordedBy: Schema.optional(Schema.String),
  body: Schema.String,
});

export const MemoryInboxResult = Schema.Struct({
  proposals: Schema.Array(MemoryProposal),
});
export type MemoryInboxResult = typeof MemoryInboxResult.Type;

const ProposalIdField = TrimmedNonEmptyString.annotate({
  description: "Id of the proposal in the inbox (from memory_inbox or memory_record's result).",
});

export const MemoryAcceptInput = Schema.Struct({
  id: ProposalIdField,
  quote: TrimmedNonEmptyString.annotate({
    description:
      "The user's words telling you to keep it, copied exactly from a message in this thread. Without them nothing is kept.",
  }),
});
export type MemoryAcceptInput = typeof MemoryAcceptInput.Type;

export const MemoryDropInput = Schema.Struct({
  id: ProposalIdField,
  reason: TrimmedNonEmptyString.annotate({
    description: "Why it is dropped, in one line, for the history.",
  }),
  quote: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        "The user's words telling you to drop it, copied exactly from a message in this thread.",
    }),
  ),
  duplicate_of: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        "Id of the current memory that already says the same thing. Without the user's words, only the thread that proposed it may drop it, and only as an exact duplicate (same scope, type, title and body).",
    }),
  ),
});
export type MemoryDropInput = typeof MemoryDropInput.Type;

export const MemoryDecisionResult = Schema.Struct({
  id: Schema.String,
  status: Schema.Literals(["current", "dropped"]),
  path: Schema.String,
  superseded: Schema.Array(Schema.String),
  note: Schema.String,
});
export type MemoryDecisionResult = typeof MemoryDecisionResult.Type;

const MemoryRecallTool = Tool.make("memory_recall", {
  description:
    "Search the user's Memory Ledger: their decisions, preferences, corrections, facts and approved designs. Returns current memories only, never superseded ones, with the full text and file path. Check it before work where the user may already have said how they want it done.",
  parameters: MemoryRecallInput,
  success: MemoryRecallResult,
  failure: MemoryToolError,
  dependencies,
})
  .annotate(Tool.Title, "Recall memories")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const MemoryRecordTool = Tool.make("memory_record", {
  description:
    "Save a memory to the user's Memory Ledger. When the user says remember, from now on, always, never or don't ever, or corrects you, save it at once with origin user and their exact words in quote: no confirmation needed. Your own inferences go in with origin agent and wait in the inbox for the user. If it replaces an existing memory, use memory_supersede instead.",
  parameters: MemoryRecordInput,
  success: MemoryWriteResult,
  failure: MemoryToolError,
  dependencies,
})
  .annotate(Tool.Title, "Record memory")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const MemorySupersedeTool = Tool.make("memory_supersede", {
  description:
    "Replace current memories with a new one when the user changes their mind or corrects a remembered rule. The old memories move to the archive and leave the index and recall in the same change, so no agent sees them again. Same origin and quote rules as memory_record.",
  parameters: MemorySupersedeInput,
  success: MemoryWriteResult,
  failure: MemoryToolError,
  dependencies,
})
  .annotate(Tool.Title, "Supersede memory")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const MemoryInboxTool = Tool.make("memory_inbox", {
  description:
    "List the proposals waiting in the user's Memory Ledger inbox for Keep or Drop, newest first, with their ids. Proposals are never shown to agents as rules.",
  parameters: MemoryInboxInput,
  success: MemoryInboxResult,
  failure: MemoryToolError,
  dependencies,
})
  .annotate(Tool.Title, "List memory proposals")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const MemoryAcceptTool = Tool.make("memory_accept", {
  description:
    "Keep a proposal from the inbox: it becomes current with its id, source and recorded_by, plus who accepted it and the user's words. Only when the user told you to keep it: pass their exact words in quote.",
  parameters: MemoryAcceptInput,
  success: MemoryDecisionResult,
  failure: MemoryToolError,
  dependencies,
})
  .annotate(Tool.Title, "Keep memory proposal")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const MemoryDropTool = Tool.make("memory_drop", {
  description:
    "Drop a proposal from the inbox. It moves to dropped/ with the reason, in history but never shown to agents. Needs the user's exact words in quote, unless this thread proposed it and duplicate_of names a current memory it exactly duplicates.",
  parameters: MemoryDropInput,
  success: MemoryDecisionResult,
  failure: MemoryToolError,
  dependencies,
})
  .annotate(Tool.Title, "Drop memory proposal")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const MemoryToolkit = Toolkit.make(
  MemoryRecallTool,
  MemoryRecordTool,
  MemorySupersedeTool,
  MemoryInboxTool,
  MemoryAcceptTool,
  MemoryDropTool,
);
