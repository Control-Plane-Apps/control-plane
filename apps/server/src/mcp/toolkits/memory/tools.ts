import { McpCapabilityUnavailableError, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Tool from "effect/unstable/ai/Tool";
import * as Toolkit from "effect/unstable/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ProjectionSnapshotQuery from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as MemoryLedger from "../../../memory/MemoryLedger.ts";
import { MEMORY_TYPES } from "../../../memory/schema.ts";

// Fork-owned. The Memory Ledger tools every agent gets, on every model:
// recall to search Nick's memories, record and supersede to save them.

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

export const MemoryToolkit = Toolkit.make(MemoryRecallTool, MemoryRecordTool, MemorySupersedeTool);
