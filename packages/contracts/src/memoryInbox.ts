import * as Schema from "effect/Schema";

// Fork-owned. The Memory Ledger inbox as the apps see it: memories a model
// proposed, waiting for Nick to Keep (it becomes current) or Drop (it moves
// to dropped/ for history). Imports only effect so rpc.ts can import it.

export const MemoryInboxInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({ action: Schema.Literal("keep"), id: Schema.String }),
  Schema.Struct({
    action: Schema.Literal("drop"),
    id: Schema.String,
    /** Why, for the history. Defaults to "Dropped by Nick in Control Plane". */
    reason: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
  }),
]);
export type MemoryInboxInput = typeof MemoryInboxInput.Type;

export const MemoryProposalView = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  scope: Schema.String,
  title: Schema.String,
  body: Schema.String,
  /** YYYY-MM-DD the proposal was made. */
  proposedOn: Schema.String,
  /** "<thread title> (<model>)" of the agent that proposed it. */
  proposedBy: Schema.optional(Schema.String),
  /** A current memory with the same scope, type, title and body, when there is one. */
  duplicateOf: Schema.optional(Schema.String),
});
export type MemoryProposalView = typeof MemoryProposalView.Type;

export const MemoryInboxResult = Schema.Struct({
  /** Every proposal still waiting, newest first, after the action. */
  proposals: Schema.Array(MemoryProposalView),
});
export type MemoryInboxResult = typeof MemoryInboxResult.Type;

export class MemoryInboxError extends Schema.TaggedError<MemoryInboxError>()("MemoryInboxError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
