import { AssignmentContext, ThreadId, TrimmedNonEmptyString } from "@cp/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ReachRequest } from "./reachProtocol.ts";
import {
  AgentCreateInput,
  AgentListInput,
  AgentReadInput,
  AgentSettleInput,
  AgentStopInput,
} from "../mcp/toolkits/agents/tools.ts";

export const PlacedManagerOperation = Schema.Union([
  Schema.Struct({ op: Schema.Literal("create"), input: AgentCreateInput }),
  Schema.Struct({ op: Schema.Literal("list"), input: AgentListInput }),
  Schema.Struct({ op: Schema.Literal("read"), input: AgentReadInput }),
  Schema.Struct({ op: Schema.Literal("stop"), input: AgentStopInput }),
  Schema.Struct({ op: Schema.Literal("settle"), input: AgentSettleInput }),
  Schema.Struct({
    op: Schema.Literal("send"),
    input: Schema.Struct({
      threadId: ThreadId,
      message: TrimmedNonEmptyString,
      assignmentContext: Schema.optionalKey(AssignmentContext),
      replyPath: Schema.Array(ThreadId),
      adoptedMessageId: Schema.optional(TrimmedNonEmptyString),
      /** A new attempt after a proven refusal, which needs a new delivery id. */
      retryId: Schema.optional(TrimmedNonEmptyString),
    }),
  }),
]);
export type PlacedManagerOperation = typeof PlacedManagerOperation.Type;

export const PlacedManagerRequest = Schema.Struct({
  action: Schema.Literal("manage"),
  projectId: Schema.String,
  threadId: ThreadId,
  createdAt: Schema.String,
  homeProjectId: Schema.String,
  creatorThreadId: ThreadId,
  operation: PlacedManagerOperation,
});
export type PlacedManagerRequest = typeof PlacedManagerRequest.Type;

// Keep the existing service identity independent of the module path.
const placedManagerRpcKey = "t3/reach/PlacedManagerRpc";

export class PlacedManagerRpc extends Context.Service<
  PlacedManagerRpc,
  (
    request: ReachRequest,
    input: PlacedManagerRequest,
    projectId: string,
  ) => Effect.Effect<unknown, Error>
>()(placedManagerRpcKey) {}
